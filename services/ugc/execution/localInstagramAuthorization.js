'use strict';

const { PRIMARY_ACTOR } = require('../providers/instagram/adapter');

const PHASE_6D = Object.freeze({
  authorizationKey: 'phase-6d-instagram-local-ui',
  accountId: '6b0d9c7f6485dc04190f76c8',
  creatorId: '6b0d9c7f6485dc04190f76c6',
  platformAccountId: '44314487500',
  handle: '___venkat.__.32',
  profileUrl: 'https://www.instagram.com/___venkat.__.32/',
  provider: PRIMARY_ACTOR,
  platform: 'instagram',
  operations: ['profile', 'content'],
  maxContentItems: 5,
  maxProfileExecutions: 1,
  maxContentExecutions: 1,
  profileCapUsd: 0.1,
  contentCapUsd: 0.4,
  maxExposureUsd: 0.5,
  priorExposureUsd: 0.5,
  scope: 'single_use',
  intervalMs: null,
  fallbackProvider: false,
  automaticResubmission: false,
  paidExpenditureInr: 0,
  expiresInMs: 86400000,
});

function planLocalAuthorization() {
  return {
    ok: true,
    issued: false,
    consumed: false,
    writesDatabase: false,
    providerRequests: 0,
    authorization: PHASE_6D,
  };
}

module.exports = {
  PHASE_6D,
  planLocalAuthorization,
};
