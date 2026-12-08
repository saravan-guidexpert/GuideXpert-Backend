'use strict';

const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');

/**
 * Records the outcome of a completed ingestion on the tracked account.
 *
 * lastSyncedAt only moves forward and only for an ingestion that persisted data (completed or partially
 * completed). A failed ingestion records sync_failed but never rewrites lastSyncedAt, and a failure never
 * overwrites a newer successful state. The update is idempotent, so replaying an ingestion is harmless.
 */
const STATUS_FOR_INGESTION = {
  completed: 'synced',
  partially_completed: 'partially_synced',
  failed: 'sync_failed',
};

async function recordAccountSyncOutcome(accountId, ingestionStatus, at) {
  const status = STATUS_FOR_INGESTION[ingestionStatus];
  if (!accountId || !status) return { ok: false, code: 'unrecorded_status' };
  const when = at instanceof Date ? at : new Date(at || Date.now());
  if (status === 'sync_failed') {
    // A failure is recorded only while it is newer than the last successful sync.
    const updated = await UgcCreatorAccount.updateOne(
      { _id: accountId, deletionStatus: null, $or: [{ lastSyncedAt: null }, { lastSyncedAt: { $lte: when } }] },
      { $set: { syncStatus: 'sync_failed' } }
    );
    return { ok: true, status, matched: updated.matchedCount > 0 };
  }
  const updated = await UgcCreatorAccount.updateOne(
    { _id: accountId, deletionStatus: null, $or: [{ lastSyncedAt: null }, { lastSyncedAt: { $lte: when } }] },
    { $set: { syncStatus: status, lastSyncedAt: when } }
  );
  return { ok: true, status, matched: updated.matchedCount > 0 };
}

module.exports = { STATUS_FOR_INGESTION, recordAccountSyncOutcome };
