'use strict';

/**
 * The temporary recurring pilot is history. Its account, authorization and policy documents are kept for audit,
 * but they no longer protect anything and no code path treats them specially: every verified influencer follows
 * the same permanent automation. The identifiers stay exported so audit tooling can still recognise the pilot
 * records, and the guard functions remain so callers do not change; they never refuse.
 */
const PROTECTED_ACCOUNT_ID = '6b0d9c7f6485dc04190f76c8';
const PROTECTED_AUTHORIZATION_ID = '6b114c6fb156551f2fae2945';
const PROTECTED_AUTHORIZATION_KEY = 'phase-6e2-instagram-twice-daily-pilot';
const PROTECTED_POLICY_ID = '6b106667e33feb5b1b73e276';

function failure(code, message) {
  return { ok: false, code, message, providerRequests: 0, persisted: false };
}

function protectedTarget() {
  return false;
}

function refuseProtected() {
  return null;
}

module.exports = {
  PROTECTED_ACCOUNT_ID,
  PROTECTED_AUTHORIZATION_ID,
  PROTECTED_AUTHORIZATION_KEY,
  PROTECTED_POLICY_ID,
  failure,
  protectedTarget,
  refuseProtected,
};
