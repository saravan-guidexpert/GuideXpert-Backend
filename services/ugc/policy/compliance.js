'use strict';

const fs = require('fs');
const path = require('path');
const UgcAccountMetricSnapshot = require('../../../models/UgcAccountMetricSnapshot');
const UgcDataDeletionRequest = require('../../../models/UgcDataDeletionRequest');
const UgcRetentionRun = require('../../../models/UgcRetentionRun');
const { publicPolicy, resolveCapabilities } = require('./capabilities');
const { isExpired } = require('./retention');
const { inventory } = require('./retentionService');

// The recorded live-validation lock. A test (or an operator) may point this at another file.
const LOCK_FILE_DEFAULT = path.join(__dirname, '../../../.ugc-validation/youtube-operational-sync-6b1.json');
const lockPath = () => process.env.UGC_YOUTUBE_LOCK_FILE || LOCK_FILE_DEFAULT;
const OVERDUE_MS = 6 * 60 * 60 * 1000;

function externalCopyStatus() {
  try {
    const lock = JSON.parse(fs.readFileSync(lockPath(), 'utf8'));
    if (lock && lock.observation) return 'pending_owner_redaction';
    return 'not_recorded';
  } catch {
    return 'not_recorded';
  }
}

async function readComplianceStatus({ now = new Date() } = {}) {
  const capabilities = resolveCapabilities({});
  const policy = publicPolicy(capabilities);
  const [found, runs, requests, undatedCount] = await Promise.all([
    inventory({ now, capabilities, limit: 25 }).catch(() => null),
    UgcRetentionRun.find({ status: { $in: ['completed', 'failed', 'partial'] } }).sort({ finishedAt: -1 }).limit(5).select('status finishedAt errorCode summary').lean().catch(() => []),
    UgcDataDeletionRequest.find({}).select('status dueAt').limit(200).lean().catch(() => []),
    UgcAccountMetricSnapshot.countDocuments({ platform: 'youtube', observedAt: null }).catch(() => null),
  ]);
  const lastSuccess = (runs || []).find((row) => row.status === 'completed') || null;
  const lastFailure = (runs || []).find((row) => row.status === 'failed' || row.status === 'partial') || null;
  const open = (requests || []).filter((row) => row.status !== 'completed');
  const overdue = open.filter((row) => row.dueAt && now.getTime() > new Date(row.dueAt).getTime());
  const expiredSnapshots = found ? found.accountSnapshots.length + found.contentSnapshots.length : null;
  let oldestOverdue = false;
  if (found && found.accountSnapshots.length) {
    const sample = await UgcAccountMetricSnapshot.find({ _id: { $in: found.accountSnapshots } }).select('observedAt').lean();
    oldestOverdue = sample.some((row) => {
      const deadline = isExpired(row.observedAt, now, 'statistic', capabilities);
      return deadline && now.getTime() - new Date(row.observedAt).getTime() > (30 * 24 * 60 * 60 * 1000) + OVERDUE_MS;
    });
  }
  return {
    ok: true,
    overall: 'not_operationally_compliant',
    standardRetention: { state: 'implemented_offline', deadlineDays: 30 },
    derivedAnalytics: { state: policy.derivedAnalytics, operational: 'disabled' },
    extendedRetention: { state: policy.extendedRetention, operational: 'disabled' },
    lastSuccessfulCleanup: lastSuccess ? { at: lastSuccess.finishedAt, summary: lastSuccess.summary } : 'not_recorded',
    expiredRecordsAwaitingDeletion: expiredSnapshots == null ? 'unverified' : expiredSnapshots,
    cleanupOverdue: oldestOverdue ? 'overdue' : (expiredSnapshots ? 'within_safety_window_or_unmeasured' : 'none_observed'),
    pendingDeletionRequests: open.length,
    overdueDeletionRequests: overdue.length,
    cleanupFailures: lastFailure ? { status: lastFailure.status, errorCode: lastFailure.errorCode || null } : 'none_recorded',
    missingRetentionMetadata: {
      undatedVerifiedAccounts: found ? found.undatedProviderIdentity.length : 'unverified',
      snapshotsMissingObservedAt: undatedCount,
    },
    externalDataCopies: externalCopyStatus(),
    productionScheduling: 'not_activated',
    liveSynchronization: 'disabled',
    testsAreNotCompliance: true,
  };
}

function cleanupActivation(env = process.env) {
  if (env.UGC_RETENTION_CLEANUP_ENABLED !== 'true') {
    return { ok: false, code: 'cleanup_not_activated', message: 'Retention cleanup is not activated.' };
  }
  return { ok: true };
}

module.exports = {
  cleanupActivation,
  readComplianceStatus,
};
