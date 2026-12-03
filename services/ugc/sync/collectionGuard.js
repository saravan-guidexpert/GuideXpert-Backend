'use strict';

const UgcSynchronization = require('../../../models/UgcSynchronization');
const { evaluateDeferredSubmission } = require('./cadence');

async function recentFullSyncs(accountId) {
  return UgcSynchronization.find({ accountId, scope: 'full' })
    .sort({ startedAt: -1 })
    .limit(40)
    .select('startedAt completedAt intent status scope notBefore executionIds')
    .lean();
}

async function revalidateScheduledSubmission(sync, now) {
  if (!sync || !sync.occurrenceWindow) return { action: 'submit' };
  const starts = await recentFullSyncs(sync.accountId);
  return evaluateDeferredSubmission(sync, now, starts);
}

module.exports = {
  recentFullSyncs,
  revalidateScheduledSubmission,
};
