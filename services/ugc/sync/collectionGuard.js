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

// Spacing between scheduled windows is judged against earlier scheduled starts only. An operator's manual
// refresh must not make the 06:00 or 16:00 collection skip.
async function revalidateScheduledSubmission(sync, now) {
  if (!sync || !sync.occurrenceWindow) return { action: 'submit' };
  const starts = (await recentFullSyncs(sync.accountId)).filter((row) => row.intent === 'scheduled');
  return evaluateDeferredSubmission(sync, now, starts);
}

module.exports = {
  recentFullSyncs,
  revalidateScheduledSubmission,
};
