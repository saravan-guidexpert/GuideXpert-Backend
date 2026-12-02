'use strict';

const ATTEMPT_ID = 'phase-6b1-youtube-one-channel-latest-5';

function proposeQuotaReconciliation({ lock, budgetDay } = {}) {
  const oneShotConfirmed = lock && lock.quota ? lock.quota.confirmedUnits : null;
  const oneShotPotential = lock && lock.quota ? lock.quota.potentiallyConsumedUnits : null;
  const applicationRecorded = budgetDay && Number.isFinite(budgetDay.consumedQuota) ? budgetDay.consumedQuota : null;
  const markers = budgetDay && Array.isArray(budgetDay.reconciledAttemptIds) ? budgetDay.reconciledAttemptIds : [];
  const already = markers.includes(ATTEMPT_ID);
  const sameEvidence = oneShotConfirmed === 3 && oneShotPotential === 3 && lock && lock.attemptId === ATTEMPT_ID && lock.status === 'completed';
  return {
    ok: sameEvidence,
    writes: false,
    idempotent: true,
    attemptId: ATTEMPT_ID,
    applicationRecordedUnits: applicationRecorded,
    oneShotConfirmedUnits: oneShotConfirmed,
    oneShotPotentiallyConsumedUnits: oneShotPotential,
    projectWideUnits: 'unverified',
    remainingQuota: 'unverified',
    proposedAction: !sameEvidence ? 'hold' : already ? 'already_reconciled' : 'record_once',
    proposedDelta: !sameEvidence || already ? 0 : 3,
    note: 'The stored budget day was not linked to this attempt. Remaining project quota was not read from Cloud Console.',
  };
}

module.exports = {
  ATTEMPT_ID,
  proposeQuotaReconciliation,
};
