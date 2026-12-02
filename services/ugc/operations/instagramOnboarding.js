'use strict';

const creators = require('../creatorService');
const { verifyWithFixture, collectWithFixture } = require('./onboarding');
const { issueOperationalAuthorization } = require('../execution/operationalAuthorization');
const { authorizePolicy } = require('../sync/policy');
const { readAccountAnalytics } = require('../analytics');
const { PRIMARY_ACTOR } = require('../providers/instagram/adapter');
const { PROPOSED_INTERVAL_MS } = require('../sync/scheduleEligibility');

async function runMockedInstagramOnboarding(input = {}) {
  if (!input || input.live === true) {
    return { ok: false, code: 'live_execution_disabled', providerRequests: 0 };
  }
  const creator = await creators.createCreator(input.actorId, { displayName: input.displayName });
  const account = await creators.createAccount(input.actorId, creator.id, { profileUrl: input.profileUrl });
  if (account.identityStatus !== 'pending_verification') {
    return { ok: false, code: 'identity_not_pending', account };
  }
  const now = input.now ? input.now() : new Date();
  const verification = await issueOperationalAuthorization({
    authorizationKey: input.authorizationKey,
    accountId: account.id,
    provider: PRIMARY_ACTOR,
    platform: 'instagram',
    operations: ['verify', 'profile', 'content'],
    maxContentItems: 5,
    maxProfileExecutions: 1,
    maxContentExecutions: 1,
    maxExposureUsd: input.maxExposureUsd,
    expiresAt: input.expiresAt,
    scope: 'single_use',
  }, input.actorId, now);
  if (!verification.ok) return verification;
  const verified = await verifyWithFixture({ accountId: account.id, resolved: input.resolved });
  if (!verified.ok && verified.state !== 'verified') return verified;
  const { consumeOperationalAuthorization } = require('../execution/operationalAuthorization');
  for (const operation of ['profile', 'content']) {
    const consumed = await consumeOperationalAuthorization({
      authorizationKey: input.authorizationKey,
      operation,
      idempotencyKey: `${input.authorizationKey}:${operation}`,
      actorId: input.actorId,
      now,
    });
    if (!consumed.ok) return consumed;
  }
  const collected = await collectWithFixture({
    accountId: account.id,
    actorId: input.actorId,
    engine: input.engine,
    budget: input.budget,
    now: input.now,
    scope: 'full',
  });
  if (!collected || collected.ok === false) return collected;
  const analytics = await readAccountAnalytics({ accountId: account.id });
  const recurring = await issueOperationalAuthorization({
    authorizationKey: input.recurringKey,
    accountId: account.id,
    provider: PRIMARY_ACTOR,
    platform: 'instagram',
    operations: ['profile', 'content'],
    maxContentItems: 5,
    maxProfileExecutions: input.recurringUses || 2,
    maxContentExecutions: input.recurringUses || 2,
    maxExposureUsd: input.maxExposureUsd,
    expiresAt: input.expiresAt,
    scope: 'recurring',
    intervalMs: PROPOSED_INTERVAL_MS,
  }, input.actorId, now);
  if (!recurring.ok) return recurring;
  const policy = await authorizePolicy(account.id, {
    enabled: true,
    cooldownMs: 0,
    profileIntervalMs: PROPOSED_INTERVAL_MS,
    contentIntervalMs: PROPOSED_INTERVAL_MS,
    maxContentItems: 5,
    now: input.now,
  });
  return {
    ok: policy.ok === true && collected.status === 'completed',
    creator,
    account,
    verified,
    collected,
    analytics,
    policy,
    recurring,
    providerRequests: 0,
  };
}

module.exports = { runMockedInstagramOnboarding };
