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

function replacementAuthorizationInput(now = new Date()) {
  return {
    authorizationKey: 'phase-6d-local-ui-replacement-01',
    accountId: PHASE_6D.accountId,
    provider: PHASE_6D.provider,
    platform: PHASE_6D.platform,
    operations: [...PHASE_6D.operations],
    maxContentItems: PHASE_6D.maxContentItems,
    maxProfileExecutions: PHASE_6D.maxProfileExecutions,
    maxContentExecutions: PHASE_6D.maxContentExecutions,
    maxExposureUsd: PHASE_6D.maxExposureUsd,
    profileCapUsd: PHASE_6D.profileCapUsd,
    contentCapUsd: PHASE_6D.contentCapUsd,
    historicalExposure: {
      executionIds: ['6b0d9c7f6485dc04190f76d1', '6b0d9c7f6485dc04190f76d5'],
      amountUsd: PHASE_6D.priorExposureUsd,
    },
    expiresAt: new Date(now.getTime() + PHASE_6D.expiresInMs),
    scope: PHASE_6D.scope,
    intervalMs: null,
  };
}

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
  replacementAuthorizationInput,
  planLocalAuthorization,
};
