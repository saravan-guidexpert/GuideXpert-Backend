'use strict';

const { randomUUID } = require('node:crypto');
const { Types } = require('mongoose');
const Account = require('../../../models/UgcCreatorAccount');
const AccountSnapshot = require('../../../models/UgcAccountMetricSnapshot');
const Content = require('../../../models/UgcContent');
const Link = require('../../../models/UgcContentAssociation');
const ContentSnapshot = require('../../../models/UgcContentMetricSnapshot');
const Classification = require('../../../models/UgcContentClassification');
const Attempt = require('../../../models/UgcClassificationAttempt');
const Execution = require('../../../models/UgcProviderExecution');
const Ingestion = require('../../../models/UgcIngestion');
const Run = require('../../../models/UgcRetentionRun');
const Settings = require('../../../models/UgcAutomationSettings');
const SyncPolicy = require('../../../models/UgcSyncPolicy');
const { readRecordedYouTubeApproval } = require('./capabilities');
const { addCalendarDays, addCalendarMonths, STANDARD_RETENTION_DAYS, EXTENDED_RETENTION_MONTHS, isExpired } = require('./retention');
const { fingerprintYouTubeId, retiredVideoId } = require('./youtubeRetainedIdentity');
const { hostedSideEffectsBlocked, isProductionVercel } = require('../../../config/deploymentRuntime');
const { disposableDatabase, connectionIdentity, evaluateScheduledProductionGate } = require('../sync/productionScheduleGate');

const LEASE_MS = 120000;
let indexedConnection = null;
const MAX_BATCH = 8;
const MAX_ASSOCIATIONS = 25;
const TERMINAL = ['succeeded', 'failed', 'cancelled'];
const missing = { value: null, availability: 'missing' };
const metadataCutoff = (now) => addCalendarDays(now, -STANDARD_RETENTION_DAYS);
const due = (time, now) => !time || new Date(time) <= now;
const action = (kind) => ({ kind });

function before(cutoff, field) {
  return { $or: [{ [field]: { $lte: cutoff } }, { [field]: null }] };
}

async function lockAccount(id, session, now) {
  return Account.findOneAndUpdate({
    _id: id, platform: 'youtube', deletionStatus: null,
    ...before(now, 'youtubeCollection.leaseUntil'),
  }, { $inc: { workRevision: 1 } }, { new: true, session, timestamps: false })
    .select('+youtubeChannelFingerprint').lean();
}

async function lockVideo(id, session, now) {
  const links = await Link.find({ contentId: id }).sort({ accountId: 1 })
    .limit(MAX_ASSOCIATIONS + 1).select('accountId platform').session(session).lean();
  if (links.length > MAX_ASSOCIATIONS || links.some((link) => link.platform !== 'youtube')) return null;
  for (const link of links) {
    if (!(await lockAccount(link.accountId, session, now))) return null;
  }
  return Content.findOneAndUpdate({ _id: id, platform: 'youtube', deletionLockRef: null },
    { $inc: { associationRevision: 1 } }, { new: true, session, timestamps: false }).lean();
}

async function accountMetadata(id, { session, now }) {
  const account = await lockAccount(id, session, now);
  if (!account || account.youtubeMetadataRedactedAt || account.identityStatus !== 'verified') return action('protected');
  const latest = await AccountSnapshot.findOne({ accountId: id, platform: 'youtube' })
    .sort({ observedAt: -1 }).select('observedAt').session(session).lean();
  const observed = [latest?.observedAt, account.youtubeProfileObservedAt].filter(Boolean).sort((a, b) => b - a)[0];
  if (observed ? !isExpired(observed, now, 'metadata') : account.createdAt > metadataCutoff(now)) return action('fresh');
  const state = account.youtubeCollection || {};
  const set = {
    platformAccountId: null,
    identityStatus: 'pending_verification',
    youtubeMetadataRedactedAt: now,
    // Keep the operator-provided profile URL, account linkage and preferences for a future verification.
    youtubeCollection: {
      ...(state.autoSyncEnabled !== undefined ? { autoSyncEnabled: state.autoSyncEnabled } : {}),
      ...(state.completedAt ? { completedAt: state.completedAt } : {}),
      ...(state.nextAt ? { nextAt: state.nextAt } : {}),
      ...(state.blocked ? { blocked: true, code: state.code || null } : {}),
    },
  };
  if (account.platformAccountId) set.youtubeChannelFingerprint = fingerprintYouTubeId(account.platformAccountId);
  await Account.updateOne({ _id: id }, { $set: set, $unset: { verification: 1 } }, { session });
  await SyncPolicy.updateOne({ accountId: id, platform: 'youtube' }, { $unset: { uploadsPlaylistId: 1 } }, { session });
  return action('redacted');
}

async function accountObservation(id, { session, now, capabilities }) {
  const row = await AccountSnapshot.findOne({ _id: id, platform: 'youtube' }).session(session).lean();
  if (!row || !(await lockAccount(row.accountId, session, now))) return action('protected');
  if (!isExpired(row.observedAt, now, 'metadata')) return action('fresh');
  if (isExpired(row.observedAt, now, 'statistic', capabilities)) {
    // The oldest observations may be removed only after recording the latest provider retrieval clock.
    const latest = await AccountSnapshot.findOne({ accountId: row.accountId, platform: 'youtube' })
      .sort({ observedAt: -1 }).select('observedAt').session(session).lean();
    if (latest?.observedAt) {
      await Account.updateOne({ _id: row.accountId }, { $max: { youtubeProfileObservedAt: latest.observedAt } }, { session, timestamps: false });
    }
    await AccountSnapshot.deleteOne({ _id: id, platform: 'youtube' }, { session });
    return action('deleted');
  }
  if (row.youtubeMetadataRedactedAt) return action('fresh');
  await AccountSnapshot.updateOne({ _id: id, platform: 'youtube' }, { $set: {
    youtubeMetadataRedactedAt: now, platformAccountId: 'internal:retained',
    displayName: missing, handle: missing, biography: missing, description: missing,
    accountVisibility: missing, badgeVerified: missing,
  } }, { session });
  return action('redacted');
}

async function videoMetadata(id, { session, now }) {
  const row = await lockVideo(id, session, now);
  if (!row) return action('protected');
  if (row.youtubeMetadataRedactedAt || !isExpired(row.lastObservedAt, now, 'metadata')) return action('fresh');
  if (await Attempt.exists({
    contentId: id,
    $or: [{ status: 'processing' }, { status: 'submission_unknown' }, { ambiguous: true }],
  }).session(session)) return action('protected');
  const retired = retiredVideoId(row.platformContentId);
  await Classification.deleteMany({ contentId: id, platform: 'youtube' }, { session });
  // Keep attempt history, submission state and spend attribution. Remove only provider identifiers and copied evidence.
  await Attempt.updateMany({ contentId: id, platform: 'youtube' }, {
    $set: { platformContentId: retired },
    $unset: { evidenceSupplied: 1, providerResponse: 1, invalidResponseSummary: 1, 'error.message': 1 },
  }, { session });
  await Link.updateMany({ contentId: id, platform: 'youtube' }, {
    $set: { trackedPlatformAccountId: 'internal:retained', publishedAt: null },
  }, { session });
  await Content.updateOne({ _id: id, platform: 'youtube' }, {
    $set: {
      youtubeMetadataRedactedAt: now, platformContentId: retired, ownerPlatformAccountId: null,
      title: missing, caption: missing, description: missing, permalink: missing, permalinkSource: null,
      durationSeconds: missing, publishedAt: null, publishedAtAvailability: 'missing',
      contentType: null, contentTypeAvailability: 'missing', shortsClassification: { value: null, availability: 'unsupported' }, fieldAvailability: {},
    },
    $unset: { officialCategory: 1, nativeMetadata: 1 },
  }, { session });
  return action('redacted');
}

async function categoryMetadata(id, { session, now }) {
  const row = await lockVideo(id, session, now);
  if (!row) return action('protected');
  if (!row.officialCategory || !isExpired(row.officialCategory.retrievedAt, now, 'metadata')) return action('fresh');
  await Content.updateOne({ _id: id, platform: 'youtube' }, { $unset: { officialCategory: 1, nativeMetadata: 1 } }, { session });
  return action('redacted');
}

async function videoObservation(id, { session, now, capabilities }) {
  const row = await ContentSnapshot.findById(id).session(session).lean();
  if (!row || !isExpired(row.observedAt, now, 'statistic', capabilities)) return action('fresh');
  if (!(await lockVideo(row.contentId, session, now))) return action('protected');
  await ContentSnapshot.deleteOne({ _id: id }, { session });
  return action('deleted');
}

async function payload(id, { session, now }) {
  const row = await Execution.findOne({ _id: id, platform: 'youtube', status: { $in: TERMINAL },
    settlementPending: { $ne: true }, youtubePayloadRedactedAt: null }).session(session).lean();
  if (!row || !isExpired(row.completedAt || row.createdAt, now, 'metadata')) return action('fresh');
  const account = await lockAccount(row.accountId, session, now);
  if (!account || !due(row.leaseExpiresAt, now)) return action('protected');
  if (account.youtubeCollection?.cycle && account.youtubeCollection.phase !== 'complete'
    && row.idempotencyKey.startsWith(`youtube:${account._id}:${account.youtubeCollection.cycle}:`)) return action('protected');
  if (await Ingestion.exists({ executionId: id, status: 'processing', claimExpiresAt: { $gt: now } }).session(session)) return action('protected');
  await Execution.updateOne({ _id: id, platform: 'youtube' }, {
    $set: { youtubePayloadRedactedAt: now, result: null, 'request.profileUrl': 'internal:retained' },
    $unset: { 'request.uploadsPlaylistId': 1, 'request.pageToken': 1, 'request.trackedAccountId': 1, 'error.message': 1 },
  }, { session });
  await Ingestion.updateOne({ executionId: id, platform: 'youtube' }, {
    $set: { 'progress.completedKeys': [], 'progress.failed': [] },
    $unset: { 'error.message': 1 },
  }, { session });
  return action('redacted');
}

const phases = [
  { name: 'accountMetadata', model: Account, query: (cutoff) => ({ platform: 'youtube', identityStatus: 'verified',
    deletionStatus: null, youtubeMetadataRedactedAt: null, ...before(cutoff, 'youtubeProfileObservedAt') }), work: accountMetadata },
  { name: 'videoMetadata', model: Content, query: (cutoff) => ({ platform: 'youtube', deletionLockRef: null,
    youtubeMetadataRedactedAt: null, ...before(cutoff, 'lastObservedAt') }), work: videoMetadata },
  { name: 'accountObservation', model: AccountSnapshot, query: (cutoff, extended) => ({ platform: 'youtube',
    ...(extended ? { youtubeMetadataRedactedAt: null } : {}), ...before(cutoff, 'observedAt') }), work: accountObservation },
  { name: 'videoObservation', model: ContentSnapshot, query: (cutoff) => before(cutoff, 'observedAt'), work: videoObservation },
  { name: 'categoryMetadata', model: Content, query: (cutoff) => ({ platform: 'youtube', deletionLockRef: null,
    'officialCategory.retrievedAt': { $lte: cutoff } }), work: categoryMetadata },
  { name: 'payload', model: Execution, query: (cutoff) => ({ platform: 'youtube', status: { $in: TERMINAL },
    youtubePayloadRedactedAt: null, settlementPending: { $ne: true }, ...before(cutoff, 'completedAt') }), work: payload },
];

function statCutoff(now, caps) {
  if (!caps.extendedRetention) return metadataCutoff(now);
  // Calendar-month boundaries are not symmetric because months have different lengths.
  // Overselect the boundary days and let isExpired decide inside the transaction.
  return addCalendarDays(addCalendarMonths(now, -EXTENDED_RETENTION_MONTHS), 3);
}

async function candidates(phase, now, caps, cursor, limit, maxTimeMS = 800) {
  const cutoff = phase.name === 'videoObservation' ? statCutoff(now, caps) : metadataCutoff(now);
  const query = phase.query(cutoff, caps.extendedRetention);
  if (phase.name === 'accountObservation' && caps.extendedRetention) {
    delete query.youtubeMetadataRedactedAt;
    query.$and = [{ $or: [{ youtubeMetadataRedactedAt: null }, { observedAt: { $lte: statCutoff(now, caps) } }] }];
  }
  const cast = cursor ? new Types.ObjectId(cursor) : null;
  if (cast) query._id = { $gt: cast };
  if (phase.name === 'videoObservation') {
    return phase.model.aggregate([
      { $match: query },
      { $sort: { _id: 1 } },
      { $lookup: { from: 'ugc_content', localField: 'contentId', foreignField: '_id', as: 'video',
        pipeline: [{ $match: { platform: 'youtube' } }, { $project: { _id: 1 } }] } },
      { $match: { 'video.0': { $exists: true } } },
      { $limit: limit }, { $project: { _id: 1 } },
    ]).option({ maxTimeMS });
  }
  return phase.model.find(query).sort({ _id: 1 }).select('_id').limit(limit).maxTimeMS(maxTimeMS).lean();
}

async function readRetentionImpact({ now = new Date() } = {}) {
  const cap = 25;
  const caps = await readRecordedYouTubeApproval(now);
  const entries = await Promise.all(phases.map(async (phase) => {
    const sample = await candidates(phase, now, caps, null, cap + 1, 2000);
    return [phase.name, { candidates: Math.min(sample.length, cap), more: sample.length > cap }];
  }));
  return {
    mode: 'dry-run', writes: false, evaluatedAt: now, sampleLimitPerPhase: cap,
    statisticRetention: caps.extendedRetention ? 'approved_extension' : 'standard',
    candidateCounts: Object.fromEntries(entries),
    revalidationRequired: true,
  };
}

async function processRun({ now, timeLimitMs, maxItems = MAX_BATCH, beforeItem, beforeCommit }) {
  const db = Account.db;
  const topology = db.getClient()?.topology?.description;
  if (!['ReplicaSetWithPrimary', 'Sharded'].includes(topology?.type)) {
    return { ok: false, executed: false, code: 'retention_transactions_required' };
  }
  if (indexedConnection !== db) {
    const indexes = await Run.collection.indexes({ maxTimeMS: 800 }).catch((err) => {
      if (err?.code === 26) return [];
      throw err;
    });
    if (!indexes.some((index) => index.unique === true && index.key?.status === 1 && index.partialFilterExpression?.status === 'running')) {
      return { ok: false, executed: false, code: 'retention_lease_index_required' };
    }
    indexedConnection = db;
  }
  const deadline = Date.now() + Math.min(5000, Math.max(0, timeLimitMs));
  const key = randomUUID();
  const clock = new Date();
  await Run.updateMany({ status: 'running', $or: [
    { leaseUntil: { $lte: clock } },
    { leaseUntil: null, startedAt: { $lte: new Date(clock.getTime() - LEASE_MS) } },
  ] }, { $set: { status: 'failed', finishedAt: clock, errorCode: 'cleanup_lease_expired' } }).maxTimeMS(800);
  const prior = await Run.findOne({ 'checkpoint.phase': { $exists: true } }).sort({ _id: -1 }).select('checkpoint').maxTimeMS(800).lean();
  const checkpoint = { phase: prior?.checkpoint?.phase || 0, cursors: { ...prior?.checkpoint?.cursors } };
  let run;
  try {
    run = await Run.create({ runKey: key, status: 'running', startedAt: clock,
      leaseUntil: new Date(clock.getTime() + LEASE_MS), checkpoint });
  } catch (err) {
    if (err?.code === 11000) return { ok: false, executed: false, code: 'cleanup_in_progress' };
    throw err;
  }
  const lease = { _id: run._id, runKey: key, status: 'running' };
  const summary = { deleted: 0, redacted: 0, protected: 0, fresh: 0 };
  let examined = 0;
  try {
    const caps = await readRecordedYouTubeApproval(now);
    for (; examined < Math.min(MAX_BATCH, maxItems) && Date.now() + 600 < deadline; examined += 1) {
      const index = checkpoint.phase;
      const phase = phases[index];
      const [row] = await candidates(phase, now, caps, checkpoint.cursors[phase.name], 1);
      if (row && beforeItem) await beforeItem({ id: row._id, phase: phase.name });
      const next = { phase: (index + 1) % phases.length, cursors: { ...checkpoint.cursors, [phase.name]: row ? String(row._id) : null } };
      const session = await db.startSession();
      try {
        const result = await session.withTransaction(async () => {
          const own = await Run.updateOne({ ...lease, leaseUntil: { $gt: new Date() } },
            { $set: { checkpoint: next } }, { session });
          if (!own.matchedCount) throw Object.assign(new Error('Retention lease expired.'), { code: 'cleanup_lease_expired' });
          if (!row) return null;
          // Serialize against approval edits, including revocation, before using the effective deadline.
          const settings = await Settings.updateOne({ key: 'global', 'emergencyStop.active': { $ne: true } }, { $inc: { youtubeRetentionRevision: 1 } }, { session, timestamps: false });
          if (!settings.matchedCount) throw Object.assign(new Error('UGC settings are missing or emergency stop is active.'), { code: 'retention_settings_blocked' });
          const current = await readRecordedYouTubeApproval(now, session);
          const outcome = await phase.work(row._id, { session, now, capabilities: current });
          if (beforeCommit) await beforeCommit({ phase: phase.name, outcome, session });
          await Run.updateOne(lease, { $push: { events: { phase: phase.name, recordId: row._id, ...outcome, at: new Date() } } }, { session });
          return outcome;
        }, { timeoutMS: Math.max(1, deadline - Date.now()), readPreference: 'primary' });
        if (result) summary[result.kind] += 1;
        Object.assign(checkpoint, next);
      } finally {
        await session.endSession();
      }
    }
    const partial = Date.now() + 600 >= deadline;
    await Run.updateOne(lease, { $set: { status: partial ? 'partial' : 'completed', finishedAt: new Date(), summary } }).maxTimeMS(800);
    return { ok: true, executed: true, examined, summary, runId: String(run._id), ...(partial ? { code: 'cleanup_time_limit' } : {}) };
  } catch (err) {
    const code = typeof err?.code === 'string' ? err.code : 'cleanup_failed';
    await Run.updateOne(lease, { $set: { status: 'failed', finishedAt: new Date(), summary, errorCode: code } }).maxTimeMS(800);
    return { ok: false, executed: examined > 0, examined, code, summary, runId: String(run._id) };
  }
}

async function runScheduledRetention({ timeLimitMs = 2500 } = {}) {
  const env = process.env;
  const identity = connectionIdentity(Account.db);
  if (env.UGC_RETENTION_CLEANUP_ENABLED !== 'true' || env.UGC_DISPATCHER_ENABLED !== 'true'
    || !isProductionVercel(env) || !evaluateScheduledProductionGate(env, identity).ok
    || !/\.mongodb(?:-dev)?\.net$/i.test(identity.host || '')) {
    return { ok: false, executed: false, code: 'retention_production_gate_closed' };
  }
  return processRun({ now: new Date(), timeLimitMs });
}

async function runTransactionalRetentionFixture(options = {}) {
  if (hostedSideEffectsBlocked() || isProductionVercel() || !disposableDatabase(connectionIdentity(Account.db))) {
    return { ok: false, executed: false, code: 'disposable_database_required' };
  }
  return processRun({ now: new Date(), timeLimitMs: 5000, ...options });
}

module.exports = { readRetentionImpact, runScheduledRetention, runTransactionalRetentionFixture };
