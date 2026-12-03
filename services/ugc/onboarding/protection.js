'use strict';

const PROTECTED_ACCOUNT_ID = '6b0d9c7f6485dc04190f76c8';
const PROTECTED_AUTHORIZATION_ID = '6b114c6fb156551f2fae2945';
const PROTECTED_AUTHORIZATION_KEY = 'phase-6e2-instagram-twice-daily-pilot';
const PROTECTED_POLICY_ID = '6b106667e33feb5b1b73e276';

function failure(code, message) {
  return { ok: false, code, message, providerRequests: 0, persisted: false };
}

function protectedTarget(value) {
  const id = value == null ? '' : String(value);
  return id === PROTECTED_ACCOUNT_ID
    || id === PROTECTED_AUTHORIZATION_ID
    || id === PROTECTED_AUTHORIZATION_KEY
    || id === PROTECTED_POLICY_ID;
}

function refuseProtected(value) {
  if (!protectedTarget(value)) return null;
  return failure('pilot_protected', 'The active recurring pilot was not changed.');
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
