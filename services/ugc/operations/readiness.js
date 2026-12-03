'use strict';

const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const UgcCreator = require('../../../models/UgcCreator');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcAccountMetricSnapshot = require('../../../models/UgcAccountMetricSnapshot');
const UgcContentAssociation = require('../../../models/UgcContentAssociation');
const UgcSynchronization = require('../../../models/UgcSynchronization');
const { ACTIVE_SYNC_STATUSES } = require('../../../models/UgcSynchronization');
const UgcSyncPolicy = require('../../../models/UgcSyncPolicy');
const UgcProviderExecution = require('../../../models/UgcProviderExecution');
const { UgcError } = require('../errors');
const { COLLECTION_OPTIONS } = require('./coverage');
const { publicPolicy, resolveCapabilities } = require('../policy/capabilities');
const { isExpired } = require('../policy/retention');

const FILTERS = ['platform', 'creatorId', 'accountId', 'status', 'from', 'to'];
const LOCK_PATH = path.join(__dirname, '../../../.ugc-validation/gemini-text-health-4b1.json');

function objectId(value, label) {
  if (typeof value !== 'string' || !mongoose.Types.ObjectId.isValid(value)) {
    throw new UgcError('invalid_request', 400, `${label} is not valid.`);
  }
  return value;
}

function parseFilters(query) {
  const input = {};
  for (const [key, value] of Object.entries(query || {})) {
    if (!FILTERS.includes(key)) throw new UgcError('invalid_request', 400, 'The operations query is not valid.');
    if (typeof value !== 'string' || value.trim() === '') throw new UgcError('invalid_request', 400, 'The operations query is not valid.');
    input[key] = value.trim();
  }
  if (input.platform && !['instagram', 'youtube'].includes(input.platform)) {
    throw new UgcError('invalid_request', 400, 'The operations query is not valid.');
  }
  if (input.creatorId) input.creatorId = objectId(input.creatorId, 'Creator id');
  if (input.accountId) input.accountId = objectId(input.accountId, 'Account id');
  for (const key of ['from', 'to']) {
    if (!input[key]) continue;
    const date = new Date(input[key]);
    if (Number.isNaN(date.getTime())) throw new UgcError('invalid_request', 400, 'The operations query is not valid.');
    input[key] = date;
  }
  return input;
}

function metricNumber(metric) {
  if (!metric || metric.availability !== 'present' || typeof metric.value !== 'number') return null;
  return metric.value;
}

function primaryState(account, snapshot, synchronization, collected) {
  if (account.status === 'archived') return 'archived';
  if (synchronization && ACTIVE_SYNC_STATUSES.includes(synchronization.status)) return 'collecting';
  if (synchronization && synchronization.status === 'failed') return 'refresh_failed';
  if (account.identityStatus !== 'verified' || !account.platformAccountId) return 'awaiting_verification';
  if (!snapshot) return 'awaiting_collection';
  const reported = metricNumber(snapshot.contentCount);
  if (reported != null && collected < reported) return 'partial_collection';
  return 'analytics_available';
}

function observationSource(snapshot, synchronization) {
  if (!snapshot) return 'none';
  if (!synchronization) return 'stored_observation_without_sync_history';
  return 'operational_synchronization';
}

function youtubeStatisticExpired(account, snapshot, now) {
  return Boolean(account && account.platform === 'youtube'
    && isExpired(snapshot.observedAt, now, 'statistic', resolveCapabilities({})));
}

async function loadRows(filters, now = new Date()) {
  const query = {};
  if (filters.platform) query.platform = filters.platform;
  if (filters.creatorId) query.creatorId = filters.creatorId;
  if (filters.accountId) query._id = filters.accountId;
  const accounts = await UgcCreatorAccount.find(query).sort({ createdAt: 1 }).limit(100).lean();
  const ids = accounts.map((account) => account._id);
  const creatorIds = [...new Set(accounts.map((account) => String(account.creatorId)))];
  const [creators, snapshots, synchronizations, associations, policies] = await Promise.all([
    creatorIds.length ? UgcCreator.find({ _id: { $in: creatorIds } }).select('displayName status').lean() : [],
    ids.length ? UgcAccountMetricSnapshot.find({ accountId: { $in: ids } }).sort({ observedAt: -1 }).limit(500).select('accountId observedAt contentCount followerCount subscriberCount').lean() : [],
    ids.length ? UgcSynchronization.find({ accountId: { $in: ids } }).sort({ createdAt: -1 }).limit(500).select('accountId status scope intent createdAt completedAt error').lean() : [],
    ids.length ? UgcContentAssociation.find({ accountId: { $in: ids } }).select('accountId').limit(1000).lean() : [],
    ids.length ? UgcSyncPolicy.find({ accountId: { $in: ids } }).lean() : [],
  ]);
  const creatorById = new Map(creators.map((creator) => [String(creator._id), creator]));
  const accountById = new Map(accounts.map((account) => [String(account._id), account]));
  const snapshotByAccount = new Map();
  for (const snapshot of snapshots) {
    const key = String(snapshot.accountId);
    if (snapshotByAccount.has(key)) continue;
    if (youtubeStatisticExpired(accountById.get(key), snapshot, now)) continue;
    snapshotByAccount.set(key, snapshot);
  }
  const syncByAccount = new Map();
  for (const row of synchronizations) {
    const key = String(row.accountId);
    if (!syncByAccount.has(key)) syncByAccount.set(key, row);
  }
  const collectedByAccount = new Map();
  for (const link of associations) {
    const key = String(link.accountId);
    collectedByAccount.set(key, (collectedByAccount.get(key) || 0) + 1);
  }
  const policyByAccount = new Map(policies.map((policy) => [String(policy.accountId), policy]));
  return accounts.map((account) => {
    const key = String(account._id);
    const snapshot = snapshotByAccount.get(key) || null;
    const synchronization = syncByAccount.get(key) || null;
    const collected = collectedByAccount.get(key) || 0;
    const observedAt = snapshot ? snapshot.observedAt : null;
    return {
      account,
      creator: creatorById.get(String(account.creatorId)) || null,
      snapshot,
      synchronization,
      policy: policyByAccount.get(key) || null,
      collected,
      observedAt,
      state: primaryState(account, snapshot, synchronization, collected),
    };
  }).filter((row) => {
    if (filters.status && row.state !== filters.status) return false;
    if (filters.from && (!row.observedAt || row.observedAt < filters.from)) return false;
    if (filters.to && (!row.observedAt || row.observedAt > filters.to)) return false;
    return true;
  });
}

function publicAccount(row) {
  const reported = row.snapshot ? metricNumber(row.snapshot.contentCount) : null;
  return {
    accountId: String(row.account._id),
    creatorId: String(row.account.creatorId),
    creatorName: row.creator ? row.creator.displayName : null,
    platform: row.account.platform,
    handle: row.account.platform === 'youtube' && row.account.identityStatus === 'verified' && !row.snapshot
      ? null
      : (row.account.handle || null),
    providerIdentity: row.account.platform === 'youtube' && row.account.identityStatus === 'verified' && !row.snapshot
      ? 'withheld_expired_or_undated'
      : 'current',
    identityStatus: row.account.identityStatus,
    accountStatus: row.account.status,
    state: row.state,
    registered: row.account.status === 'active',
    verified: row.account.identityStatus === 'verified' && Boolean(row.account.platformAccountId),
    latestObservedAt: row.observedAt ? new Date(row.observedAt).toISOString() : null,
    observationSource: observationSource(row.snapshot, row.synchronization),
    collectedCount: row.collected,
    providerReportedContentCount: reported,
    followers: row.account.platform === 'instagram' && row.snapshot ? metricNumber(row.snapshot.followerCount) : null,
    synchronization: row.synchronization ? {
      id: String(row.synchronization._id),
      status: row.synchronization.status,
      scope: row.synchronization.scope,
      intent: row.synchronization.intent,
      createdAt: row.synchronization.createdAt,
      completedAt: row.synchronization.completedAt || null,
    } : null,
    policy: row.policy ? {
      enabled: row.policy.enabled === true,
      profileIntervalMs: row.policy.profileIntervalMs,
      contentIntervalMs: row.policy.contentIntervalMs,
      nextEligibleAt: row.policy.nextEligibleAt || null,
      lastSucceededAt: row.policy.lastSucceededAt || null,
      lastAttemptedAt: row.policy.lastAttemptedAt || null,
      maxContentItems: row.policy.maxContentItems,
      paused: row.policy.paused === true,
      pauseReason: row.policy.pauseReason || null,
    } : null,
    manualSynchronization: {
      available: true,
      reason: 'Manual synchronization is accepted when execution activation and operator grants are satisfied.',
    },
    financialDetails: 'withheld',
    blockers: blockersFor(row),
  };
}

function blockersFor(row) {
  const blockers = [];
  if (row.account.status === 'archived') blockers.push('This account is archived.');
  if (row.account.identityStatus !== 'verified') blockers.push('Account not verified.');
  else if (!row.snapshot) blockers.push('No analytics collected.');
  if (row.synchronization && ACTIVE_SYNC_STATUSES.includes(row.synchronization.status)) {
    blockers.push('Synchronization already running.');
  }
  return blockers;
}

async function readOperationsOverview(query, now = new Date()) {
  const filters = parseFilters(query);
  const rows = await loadRows(filters, now);
  const historyCount = await UgcSynchronization.countDocuments();
  const { executionActivation } = require('./productionActivation');
  const activation = executionActivation(process.env);
  return {
    ok: true,
    contractVersion: 'ugc-operations-1',
    liveExecution: activation.ok ? 'enabled' : 'disabled',
    scheduler: process.env.UGC_SCHEDULER_ENABLED === 'true' ? 'flag_enabled' : 'not_activated',
    recurringAuthorizationRequired: true,
    accounts: rows.map(publicAccount),
    totals: {
      trackedAccounts: rows.length,
      awaitingVerification: rows.filter((row) => row.state === 'awaiting_verification').length,
      analyticsAvailable: rows.filter((row) => row.state === 'analytics_available' || row.state === 'partial_collection').length,
      synchronizationRows: historyCount,
    },
    historyNote: historyCount === 0
      ? 'No operational synchronization history is stored. Existing observations are earlier validation samples, not synchronization runs.'
      : 'Synchronization rows are listed separately from stored metric observations.',
  };
}

async function readSynchronizationHistory(query) {
  const filters = parseFilters(query);
  const historyQuery = {};
  if (filters.platform) historyQuery.platform = filters.platform;
  if (filters.creatorId) historyQuery.creatorId = filters.creatorId;
  if (filters.accountId) historyQuery.accountId = filters.accountId;
  if (filters.status) historyQuery.status = filters.status;
  if (filters.from || filters.to) {
    historyQuery.createdAt = {};
    if (filters.from) historyQuery.createdAt.$gte = filters.from;
    if (filters.to) historyQuery.createdAt.$lte = filters.to;
  }
  const rows = await UgcSynchronization.find(historyQuery).sort({ createdAt: -1 }).limit(50).select('accountId creatorId platform status scope intent createdAt completedAt error').lean();
  return {
    ok: true,
    contractVersion: 'ugc-operations-1',
    history: rows.map((row) => ({
      id: String(row._id),
      accountId: String(row.accountId),
      creatorId: String(row.creatorId),
      platform: row.platform,
      status: row.status,
      scope: row.scope,
      intent: row.intent,
      createdAt: row.createdAt,
      completedAt: row.completedAt || null,
      error: row.error ? { code: row.error.code, message: row.error.message } : null,
    })),
  };
}

function geminiStatus() {
  try {
    const lock = JSON.parse(fs.readFileSync(LOCK_PATH, 'utf8'));
    return {
      classificationEnabled: false,
      previousHttpStatus: lock.httpStatus || null,
      lockStatus: lock.status || null,
      retryAvailable: false,
    };
  } catch {
    return { classificationEnabled: false, previousHttpStatus: null, lockStatus: 'unavailable', retryAvailable: false };
  }
}

async function assessUnknownExposure(env = process.env) {
  const unknownRows = await UgcProviderExecution.find({
    chargeState: 'unknown',
    budgetStatus: { $in: ['reserved', 'unsettled'] },
  }).select('_id accountId reservedUsd operation status providerRunId submittedAt').lean();
  const UgcOperationalAuthorization = require('../../../models/UgcOperationalAuthorization');
  const recurring = await UgcOperationalAuthorization.find({
    scope: 'recurring',
    status: 'active',
  }).select('accountId historicalExposure authorizationKey expiresAt').lean();
  const byAccount = new Map();
  for (const row of unknownRows) {
    const key = String(row.accountId);
    if (!byAccount.has(key)) byAccount.set(key, []);
    byAccount.get(key).push(row);
  }
  const accounted = [];
  const blocking = [];
  for (const [accountId, rows] of byAccount.entries()) {
    const ids = rows.map((row) => String(row._id)).sort().join(',');
    const amount = Number(rows.reduce((sum, row) => sum + Number(row.reservedUsd || 0), 0).toFixed(6));
    const match = recurring.find((auth) => {
      if (String(auth.accountId) !== accountId) return false;
      if (!(auth.expiresAt && new Date(auth.expiresAt).getTime() > Date.now())) return false;
      const stored = auth.historicalExposure;
      if (!stored || !Array.isArray(stored.executionIds)) return false;
      const storedIds = stored.executionIds.map(String).sort().join(',');
      return storedIds === ids && Math.abs(Number(stored.amountUsd) - amount) < 1e-9;
    });
    const entry = {
      accountId,
      count: rows.length,
      reservedUsd: amount,
      neverSubmittedEvidence: rows.every((row) => row.providerRunId == null && row.submittedAt == null),
      authorizationKey: match ? match.authorizationKey : null,
    };
    if (match) accounted.push(entry);
    else blocking.push(entry);
  }
  return {
    count: unknownRows.length,
    reservedUsd: Number(unknownRows.reduce((sum, row) => sum + Number(row.reservedUsd || 0), 0).toFixed(6)),
    accountedByRecurringAuthorization: accounted,
    unresolvedBlocking: blocking,
    admissionBlocked: blocking.length > 0,
    retained: unknownRows.length > 0,
  };
}

async function readInstagramPreflightGate(env = process.env) {
  const token = env.APIFY_API_TOKEN;
  if (!token) {
    return {
      freeCredit: { status: 'blocked', reason: 'APIFY_API_TOKEN is not configured.' },
      freeCreditVerified: false,
      snapshot: null,
      preflightOk: false,
    };
  }
  try {
    const { readApifyPreflight } = require('../execution/providerPreflight');
    const preflight = await readApifyPreflight(fetch, token);
    if (!preflight.ok || !preflight.snapshot) {
      return {
        freeCredit: {
          status: 'blocked',
          reason: `Provider billing eligibility could not be verified (${(preflight.errors || ['preflight_failed']).join(',')}).`,
        },
        freeCreditVerified: false,
        snapshot: preflight.snapshot || null,
        preflightOk: false,
        errors: preflight.errors || [],
      };
    }
    const s = preflight.snapshot;
    return {
      freeCredit: {
        status: 'verified',
        reason: 'Free-plan preflight passed: included credits equal the usage ceiling, account is not paying, and no active Actor run was observed.',
        planId: s.planId,
        remainingUsd: s.remainingUsd,
        usageUsd: s.usageUsd,
        includedCreditsUsd: s.includedCreditsUsd,
        activeRunCount: s.activeRunCount,
      },
      freeCreditVerified: true,
      snapshot: {
        planId: s.planId,
        isPaying: s.isPaying,
        remainingUsd: s.remainingUsd,
        usageUsd: s.usageUsd,
        includedCreditsUsd: s.includedCreditsUsd,
        usageCeilingUsd: s.usageCeilingUsd,
        activeRunCount: s.activeRunCount,
        username: s.username,
      },
      preflightOk: true,
      errors: [],
    };
  } catch (err) {
    return {
      freeCredit: { status: 'blocked', reason: 'Provider billing eligibility read failed.' },
      freeCreditVerified: false,
      snapshot: null,
      preflightOk: false,
      errors: ['preflight_exception'],
    };
  }
}

async function readProviderReadiness(env = process.env) {
  const { executionActivation } = require('./productionActivation');
  const activation = executionActivation(env);
  const liveSyncFlag = env.UGC_LIVE_SYNC_ENABLED === 'true';
  const exposure = await assessUnknownExposure(env);
  const preflightGate = await readInstagramPreflightGate(env);
  const { describeBinaries } = require('../media/binaries');
  const binaries = describeBinaries();
  let ffmpegVersion = null;
  if (binaries.ffmpeg) {
    try {
      const { spawnSync } = require('child_process');
      const probed = spawnSync(binaries.ffmpeg, ['-version'], { encoding: 'utf8', timeout: 5000 });
      if (probed.status === 0) {
        ffmpegVersion = String(probed.stdout || '').split('\n')[0].slice(0, 120);
      }
    } catch {
      ffmpegVersion = null;
    }
  }
  const transportAvailable = activation.ok && Boolean(env.APIFY_API_TOKEN);
  const financialEligible = preflightGate.preflightOk === true && exposure.admissionBlocked !== true;
  const liveExecutionPermitted = transportAvailable && liveSyncFlag && financialEligible;
  const publicExposure = {
    count: exposure.count,
    retained: exposure.retained,
    admissionBlocked: exposure.admissionBlocked,
    accountedAccounts: exposure.accountedByRecurringAuthorization.length,
    blockingAccounts: exposure.unresolvedBlocking.length,
    neverSubmittedEvidence: exposure.accountedByRecurringAuthorization.every((row) => row.neverSubmittedEvidence === true)
      && exposure.accountedByRecurringAuthorization.length > 0,
  };
  const publicFreeCredit = preflightGate.freeCreditVerified
    ? {
      status: 'verified',
      reason: preflightGate.freeCredit.reason,
      planId: preflightGate.freeCredit.planId,
      activeRunCount: preflightGate.freeCredit.activeRunCount,
    }
    : {
      status: preflightGate.freeCredit.status,
      reason: preflightGate.freeCredit.reason,
    };
  return {
    ok: true,
    contractVersion: 'ugc-operations-2',
    financialDetails: 'withheld',
    liveExecution: {
      available: liveExecutionPermitted,
      activationOk: activation.ok,
      activationMode: activation.ok ? activation.mode : null,
      activationCode: activation.ok ? null : activation.code,
      liveSyncFlag,
      transportAvailable,
      financialEligible,
      reason: liveExecutionPermitted
        ? `Execution activation mode is ${activation.mode}. Free-credit preflight verified and unresolved exposure is either absent or accounted by an active recurring authorization.`
        : (!activation.ok
          ? (activation.message || 'Provider execution remains disabled until activation gates are satisfied.')
          : (!liveSyncFlag
            ? 'UGC_LIVE_SYNC_ENABLED is not true on this runtime.'
            : (!preflightGate.preflightOk
              ? preflightGate.freeCredit.reason
              : (exposure.admissionBlocked
                ? 'Unresolved historical provider exposure is not covered by an active recurring authorization.'
                : 'Live execution is not permitted.')))),
    },
    collectionOptions: COLLECTION_OPTIONS.map(({ estimatedInstagramUsd, ...option }) => option),
    instagram: {
      provider: 'instagram-data-api/instagram-scraper',
      configured: Boolean(env.APIFY_API_TOKEN),
      transportAvailable,
      executionAvailable: liveExecutionPermitted,
      freeCreditVerified: preflightGate.freeCreditVerified,
      unknownChargeBlocked: exposure.admissionBlocked,
      unknownChargeCount: exposure.count,
      unknownExposure: publicExposure,
      preflight: preflightGate.snapshot
        ? {
          planId: preflightGate.snapshot.planId,
          isPaying: preflightGate.snapshot.isPaying,
          activeRunCount: preflightGate.snapshot.activeRunCount,
          username: preflightGate.snapshot.username,
        }
        : null,
    },
    youtube: {
      provider: 'youtube-data-api-v3',
      configured: Boolean(env.YOUTUBE_API_KEY),
      executionAvailable: false,
      quotaVerified: false,
      policy: publicPolicy(),
    },
    media: {
      ffmpegAvailable: Boolean(binaries.ffmpeg),
      ffprobeAvailable: Boolean(binaries.ffprobe),
      packaged: binaries.packaged === true,
      ffmpegVersion,
      runtime: process.platform,
      vercel: Boolean(env.VERCEL || env.VERCEL_ENV),
      durableHandoffs: true,
      multimediaAuthorization: await (async () => {
        try {
          const { readMultimediaAuthorizationStatus } = require('../media/multimediaAuthorization');
          const status = await readMultimediaAuthorizationStatus({ env });
          return {
            code: status.productionCode,
            status: status.status,
            executable: status.executable === true,
            reservationUsd: status.reservationUsd,
          };
        } catch {
          return { status: 'unreadable', executable: false };
        }
      })(),
    },
    gemini: geminiStatus(),
    gates: {
      freeCredit: publicFreeCredit,
      historicalExposure: exposure.admissionBlocked
        ? { status: 'blocked', reason: 'Unresolved unknown charges are not covered by an active recurring authorization.', exposure: publicExposure }
        : (exposure.retained
          ? { status: 'accounted', reason: 'Historical unknown reservations remain retained and are matched by an active recurring authorization historicalExposure set.', exposure: publicExposure }
          : { status: 'clear', reason: 'No unsettled unknown provider charges.', exposure: publicExposure }),
      youtubeQuota: { status: 'blocked', reason: 'Current project quota was not read from Cloud Console.' },
    },
  };
}

module.exports = {
  parseFilters,
  primaryState,
  readOperationsOverview,
  readSynchronizationHistory,
  readProviderReadiness,
  assessUnknownExposure,
};
