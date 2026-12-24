'use strict';

const UgcCreator = require('../../../models/UgcCreator');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcSyncPolicy = require('../../../models/UgcSyncPolicy');
const UgcSynchronization = require('../../../models/UgcSynchronization');
const UgcClassificationAttempt = require('../../../models/UgcClassificationAttempt');
const UgcHistoricalCollection = require('../../../models/UgcHistoricalCollection');
const UgcDispatchStatus = require('../../../models/UgcDispatchStatus');
const { ACTIVE_STATUSES } = require('../historical/constants');
const { WINDOWS, activeWindow, nextWindowOpen } = require('../sync/cadence');
const settings = require('./settings');
const { readSyncHealth } = require('./syncHealth');
const { ACTIVE_SYNC_STATUSES } = require('../../../models/UgcSynchronization');
const { readDeletionBlockedContentIds } = require('../eligibility/deletionScope');
const { readClassificationStatus } = require('../operations/classificationStatus');
const { describeBinaries } = require('../media/binaries');

/**
 * Everything the "Automation Settings" page shows, in one read. Nothing here starts work or changes a setting.
 * Dollar amounts are not part of this response; they live in the financial summary behind its own grant.
 */

const QUEUED_FAILURE_REASON = 'historical_video_queue';
const FAILURE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const ACCOUNT_LIMIT = 200;

function countMap(rows) {
  const out = {};
  for (const row of rows) out[row._id == null || row._id === '' ? 'none' : String(row._id)] = row.count;
  return out;
}

async function syncSection(now) {
  const [policies, lastSync, failures] = await Promise.all([
    UgcSyncPolicy.find({ platform: 'instagram' })
      .select('accountId enabled paused pauseReason cadence maxContentItems lastSucceededAt lastAttemptedAt nextEligibleAt consecutiveFailures')
      .limit(ACCOUNT_LIMIT * 5)
      .lean(),
    UgcSynchronization.findOne({ intent: 'scheduled', platform: 'instagram' }).sort({ createdAt: -1 })
      .select('status completedAt startedAt createdAt occurrenceWindow error.code').lean(),
    UgcSynchronization.aggregate([
      { $match: { platform: 'instagram', status: 'failed', createdAt: { $gte: new Date(now.getTime() - FAILURE_WINDOW_MS) } } },
      { $group: { _id: '$error.code', count: { $sum: 1 } } },
    ]),
  ]);
  const open = activeWindow(now);
  const next = nextWindowOpen(now);
  const attempted = policies.map((p) => p.lastAttemptedAt).filter(Boolean).map((d) => new Date(d).getTime());
  const succeeded = policies.map((p) => p.lastSucceededAt).filter(Boolean).map((d) => new Date(d).getTime());
  return {
    schedule: {
      timezone: 'Asia/Kolkata',
      windows: WINDOWS.map((w) => ({ name: w.name, hour: w.hour, minute: w.minute || 0 })),
      windowOpen: open ? { name: open.name, closesAt: open.close } : null,
      nextWindowAt: next ? next.open : null,
      nextWindowName: next ? next.name : null,
    },
    lastRunAt: attempted.length ? new Date(Math.max(...attempted)) : null,
    lastSuccessAt: succeeded.length ? new Date(Math.max(...succeeded)) : null,
    lastOccurrence: lastSync ? {
      status: lastSync.status,
      window: lastSync.occurrenceWindow || null,
      at: lastSync.completedAt || lastSync.startedAt || lastSync.createdAt,
      errorCode: lastSync.error ? lastSync.error.code || null : null,
    } : null,
    failureReasons7d: countMap(failures),
    policies,
  };
}

async function accountsSection(policies) {
  const accounts = await UgcCreatorAccount.find({ platform: 'instagram', status: 'active', deletionStatus: null })
    .select('creatorId handle identityStatus platformAccountId')
    .sort({ createdAt: -1 })
    .limit(ACCOUNT_LIMIT)
    .lean();
  const creators = await UgcCreator.find({ _id: { $in: accounts.map((a) => a.creatorId) } }).select('displayName').lean();
  const names = new Map(creators.map((c) => [String(c._id), c.displayName]));
  const policyByAccount = new Map(policies.map((p) => [String(p.accountId), p]));
  const rows = accounts.map((account) => {
    const policy = policyByAccount.get(String(account._id)) || null;
    const verified = account.identityStatus === 'verified' && Boolean(account.platformAccountId);
    return {
      accountId: String(account._id),
      creatorId: String(account.creatorId),
      creatorName: names.get(String(account.creatorId)) || null,
      handle: account.handle || null,
      verified,
      automaticSync: {
        enabled: verified && Boolean(policy && policy.enabled === true),
        paused: Boolean(policy && policy.paused === true),
        pauseReason: policy ? policy.pauseReason || null : null,
        cadence: policy ? policy.cadence || null : null,
        maxContentItems: policy ? policy.maxContentItems || 5 : 5,
        lastAttemptedAt: policy ? policy.lastAttemptedAt || null : null,
        lastSucceededAt: policy ? policy.lastSucceededAt || null : null,
        nextEligibleAt: policy ? policy.nextEligibleAt || null : null,
        consecutiveFailures: policy ? policy.consecutiveFailures || 0 : 0,
      },
    };
  });
  return {
    total: rows.length,
    verified: rows.filter((r) => r.verified).length,
    syncing: rows.filter((r) => r.automaticSync.enabled && !r.automaticSync.paused).length,
    paused: rows.filter((r) => r.automaticSync.paused).length,
    rows,
  };
}

async function queueSection(now) {
  const blocked = await readDeletionBlockedContentIds();
  const queuedMatch = {
    status: { $in: ['awaiting_evidence', 'budget_blocked'] },
    failureReason: QUEUED_FAILURE_REASON,
    ...(blocked.length ? { contentId: { $nin: blocked } } : {}),
  };
  const [byStatus, bySource, next, rateLimited, failureCodes, dispatchRows] = await Promise.all([
    UgcClassificationAttempt.aggregate([{ $match: queuedMatch }, { $group: { _id: null, count: { $sum: 1 } } }]),
    UgcClassificationAttempt.aggregate([{ $match: queuedMatch }, { $group: { _id: '$queueSource', count: { $sum: 1 } } }]),
    UgcClassificationAttempt.findOne({ ...queuedMatch, queueNextAt: { $gt: now } }).sort({ queueNextAt: 1 }).select('queueNextAt').lean(),
    UgcClassificationAttempt.countDocuments({ ...queuedMatch, rateLimitedCount: { $gt: 0 } }),
    UgcClassificationAttempt.aggregate([
      { $match: { updatedAt: { $gte: new Date(now.getTime() - FAILURE_WINDOW_MS) }, status: { $nin: ['classified', 'pending', 'processing', 'awaiting_evidence'] }, 'error.code': { $ne: null } } },
      { $group: { _id: '$error.code', count: { $sum: 1 } } },
    ]),
    UgcDispatchStatus.find({}).select('key lastRunAt lastCode lastSuccess queueCode queueProcessed queueQueued lastProcessedAt').lean(),
  ]);
  return {
    queued: byStatus[0] ? byStatus[0].count : 0,
    bySource: countMap(bySource),
    nextRetryAt: next ? next.queueNextAt : null,
    waitingForProviderRateLimit: rateLimited,
    failureReasons7d: countMap(failureCodes),
    dispatchers: dispatchRows.map((row) => ({
      key: row.key,
      lastRunAt: row.lastRunAt || null,
      lastCode: row.lastCode || null,
      lastSuccess: row.lastSuccess,
      queueCode: row.queueCode || null,
      queueProcessed: row.queueProcessed || 0,
      queueQueued: row.queueQueued || 0,
      lastProcessedAt: row.lastProcessedAt || null,
    })),
  };
}

async function historicalSection() {
  const [active, recent] = await Promise.all([
    UgcHistoricalCollection.find({ status: { $in: ACTIVE_STATUSES } })
      .select('accountId status classifyAfterCollection progress checkpoint stopReason error startedAt nextRunAt cancelRequestedAt')
      .limit(50).lean(),
    UgcHistoricalCollection.find({ status: { $nin: ACTIVE_STATUSES } }).sort({ updatedAt: -1 }).limit(10)
      .select('accountId status classifyAfterCollection progress stopReason error completedAt').lean(),
  ]);
  const shape = (row) => ({
    id: String(row._id),
    accountId: String(row.accountId),
    status: row.status,
    classifyAfterCollection: row.classifyAfterCollection === true,
    retrieved: row.progress ? row.progress.retrievedUnique || 0 : 0,
    newlyStored: row.progress ? row.progress.newlyStored || 0 : 0,
    batchesCompleted: row.progress ? row.progress.batchesCompleted || 0 : 0,
    batchesFailed: row.progress ? row.progress.batchesFailed || 0 : 0,
    stopReason: row.stopReason || null,
    errorCode: row.error ? row.error.code || null : null,
    cancelRequested: Boolean(row.cancelRequestedAt),
    nextRunAt: row.nextRunAt || null,
    completedAt: row.completedAt || null,
  });
  return { active: active.map(shape), recent: recent.map(shape) };
}

function providers(env) {
  return {
    apify: { configured: Boolean(String(env.APIFY_API_TOKEN || '').trim()) },
    openai: { configured: Boolean(String(env.UGC_OPENAI_API_KEY || '').trim()) },
    media: (() => {
      const binaries = describeBinaries();
      return { ffmpegAvailable: Boolean(binaries.ffmpeg), ffprobeAvailable: Boolean(binaries.ffprobe) };
    })(),
    // A provider that is rate limiting is shown from the queue (waitingForProviderRateLimit), not guessed here.
  };
}

async function readAutomationOverview(options = {}) {
  const env = options.env || process.env;
  const now = options.now || new Date();
  const [state, audit, sync, queue, historical, classification, oldestActive] = await Promise.all([
    settings.readSettings(),
    settings.readAudit(20),
    syncSection(now),
    queueSection(now),
    historicalSection(),
    readClassificationStatus({ env, now, includeFinancials: false }),
    UgcSynchronization.findOne({ platform: 'instagram', status: { $in: ACTIVE_SYNC_STATUSES } })
      .sort({ createdAt: 1 }).select('startedAt createdAt').lean(),
  ]);
  const accounts = await accountsSection(sync.policies);
  delete sync.policies;
  const environment = {
    emergencyPause: env.UGC_EMERGENCY_PAUSE === 'true',
    schedulerEnabled: env.UGC_SCHEDULER_ENABLED === 'true',
    dispatcherEnabled: env.UGC_DISPATCHER_ENABLED === 'true',
  };
  sync.health = readSyncHealth({
    now,
    decision: settings.decide(state, 'sync', env),
    environment,
    accounts: accounts.rows.map((row) => row.automaticSync),
    activeSince: oldestActive ? oldestActive.startedAt || oldestActive.createdAt : null,
  });
  return {
    ok: true,
    asOf: now.toISOString(),
    settings: state,
    effective: {
      sync: settings.decide(state, 'sync', env),
      classification: settings.decide(state, 'classification', env),
    },
    environment,
    sync,
    accounts,
    classification: {
      queue,
      pipeline: classification.pipeline,
      audioEvidence: classification.audioEvidence,
    },
    historical,
    providers: providers(env),
    audit,
    providerRequests: 0,
  };
}

module.exports = { readAutomationOverview };
