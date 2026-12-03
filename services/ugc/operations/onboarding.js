'use strict';

const { reconcileResolvedIdentity } = require('../identity/reconcile');
const { authorizePolicy, loadEligibleAccount } = require('../sync/policy');
const { requestManualRefresh } = require('../sync/manual');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');

function blocked(code, message) {
  return { ok: false, code, message };
}

function assertFixture(input) {
  if (!input || input.live === true) {
    return blocked('live_execution_disabled', 'Live provider execution is not authorized.');
  }
  return null;
}

async function verifyWithFixture(input = {}) {
  const refused = assertFixture(input);
  if (refused) return refused;
  const resolved = input.resolved;
  if (!resolved || resolved.source !== 'fixture') {
    return blocked('live_execution_disabled', 'Identity verification does not call a provider from this phase.');
  }
  const account = await UgcCreatorAccount.findById(input.accountId).lean();
  if (!account) return blocked('account_unavailable', 'The account does not exist.');
  if (account.status !== 'active') return blocked('account_archived', 'Archived accounts cannot be verified.');
  const result = await reconcileResolvedIdentity({
    creatorId: account.creatorId,
    accountId: account._id,
    expectedCanonicalUrl: account.canonicalProfileUrl,
    resolved,
  });
  if (!result.ok && result.code === 'invalid_provider_response') {
    return { ...result, state: 'verification_failed' };
  }
  return result.ok ? { ...result, state: 'verified' } : result;
}

async function collectWithFixture(input = {}) {
  const refused = assertFixture(input);
  if (refused) return refused;
  if (!input.engine || input.engine.live === true || typeof input.engine.createExecution !== 'function') {
    return blocked('live_execution_disabled', 'Collection requires an explicit fixture execution engine.');
  }
  const eligible = await loadEligibleAccount(input.accountId);
  if (!eligible.ok) return eligible;
  const policy = await authorizePolicy(input.accountId, {
    enabled: true,
    cooldownMs: input.cooldownMs == null ? 0 : input.cooldownMs,
    maxContentItems: 5,
    now: input.now,
    uploadsPlaylistId: input.uploadsPlaylistId,
  });
  if (!policy.ok) return policy;
  if (input.uploadsPlaylistId) {
    await authorizePolicy(input.accountId, { enabled: true, uploadsPlaylistId: input.uploadsPlaylistId, now: input.now, cooldownMs: 0 });
  }
  return requestManualRefresh({
    accountId: input.accountId,
    engine: input.engine,
    actorId: input.actorId,
    budget: input.budget,
    now: input.now,
    workerId: input.workerId || 'fixture-worker',
    scope: input.scope || 'full',
    live: false,
  });
}

module.exports = {
  verifyWithFixture,
  collectWithFixture,
};
