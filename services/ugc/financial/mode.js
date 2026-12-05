'use strict';

/**
 * Permanent unrestricted-financial mode.
 *
 * Production automation is not gated by an application-imposed budget, quota, pilot authorization, recurring
 * policy or expiry. Expenditure is still recorded (estimated, confirmed and unresolved) in the ledgers, and
 * provider-enforced limits, technical bounds, bounded retries, ambiguous-submission protection and the
 * emergency stop remain in force.
 *
 * Nothing here is a budget number. The mode is a statement that admission does not depend on money.
 */
const FINANCIAL_MODE = 'unrestricted';

// Stable identity recorded as the actor of work started by the platform itself (scheduler, dispatcher, queue).
// It satisfies the required actor fields without borrowing an administrator's identity.
const SYSTEM_ACTOR_ID = '000000000000000000000001';

// Fixed code stored on ledger rows that were reserved without a policy document.
const UNRESTRICTED_POLICY_CODE = 'unrestricted-financial-mode';

function financialAdmissionRequired() {
  return false;
}

function isSystemActor(actorId) {
  return String(actorId || '') === SYSTEM_ACTOR_ID;
}

function systemActorObjectId() {
  const mongoose = require('mongoose');
  return new mongoose.Types.ObjectId(SYSTEM_ACTOR_ID);
}

module.exports = {
  FINANCIAL_MODE,
  SYSTEM_ACTOR_ID,
  UNRESTRICTED_POLICY_CODE,
  financialAdmissionRequired,
  isSystemActor,
  systemActorObjectId,
};
