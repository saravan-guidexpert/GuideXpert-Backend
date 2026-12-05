'use strict';

const UgcSynchronization = require('../../../models/UgcSynchronization');
const { ACTIVE_SYNC_STATUSES } = require('../../../models/UgcSynchronization');
const UgcOperationRequest = require('../../../models/UgcOperationRequest');
const UgcSyncPolicy = require('../../../models/UgcSyncPolicy');
const { runSynchronization, cancelPendingSynchronization } = require('./run');
const { systemActorObjectId } = require('../financial/mode');
const { evaluateScheduleEligibility } = require('./scheduleEligibility');
const { verifyWithFixture } = require('../operations/onboarding');

async function planDueAccounts(input = {}) {
  const now = input.now ? input.now() : new Date();
  const due = await UgcSyncPolicy.find({
    enabled: true,
    nextEligibleAt: { $lte: now },
  }).sort({ nextEligibleAt: 1 }).limit(input.batchSize || 5).lean();
  const UgcOperationalAuthorization = require('../../../models/UgcOperationalAuthorization');
  const results = [];
  for (const policy of due) {
    const authorization = await UgcOperationalAuthorization.findOne({
      accountId: policy.accountId,
      status: 'active',
      scope: 'recurring',
    }).lean();
    const decision = evaluateScheduleEligibility(policy, authorization, now);
    results.push({ accountId: policy.accountId, ok: decision.ok, code: decision.ok ? null : decision.code });
    if (!decision.ok) continue;
  }
  return { ok: true, executed: false, providerRequests: 0, results };
}

async function advanceOne(sync, input, budgetMs, started, now) {
  const request = await UgcOperationRequest.findOne({ synchronizationId: sync._id }).lean();
  if (request && request.operation === 'verify') return advanceVerification(sync, request, input, now);
  // The dispatcher never turns a policy on. If the administrator switched automatic collection off after the
  // occurrence was reserved, work that has not reached the provider is cancelled and work that has finishes.
  const policy = await UgcSyncPolicy.findOne({ accountId: sync.accountId }).lean();
  const hasProviderWork = Array.isArray(sync.executionIds) && sync.executionIds.length > 0;
  if (sync.intent === 'scheduled' && (!policy || policy.enabled !== true) && !hasProviderWork) {
    await cancelPendingSynchronization(sync._id, 'automatic_sync_disabled');
    return { ok: false, code: 'automatic_sync_disabled', accountId: sync.accountId, providerRequests: 0 };
  }
  const advanced = await runSynchronization({
    accountId: sync.accountId,
    engine: input.engine,
    actorId: input.actorId || (request && request.actorId) || systemActorObjectId(),
    intent: sync.intent,
    scope: sync.scope,
    now: input.now,
    workerId: input.workerId || 'ugc-dispatcher',
    invocationBudgetMs: Math.max(1, budgetMs - (Date.now() - started)),
    rereadPreflight: input.rereadPreflight,
    live: false,
  });
  if (request) {
    const requestStatus = advanced && advanced.status === 'cancelled'
      ? 'cancelled'
      : advanced && advanced.status === 'completed'
        ? 'completed'
        : 'accepted';
    await UgcOperationRequest.updateOne({ _id: request._id }, { $set: { status: requestStatus } });
  }
  return { ...advanced, providerRequests: 0 };
}

async function advanceVerification(sync, request, input, now) {
  const resolved = input.resolveIdentity ? await input.resolveIdentity(sync) : null;
  if (resolved && resolved.source === 'fixture') {
    const verified = await verifyWithFixture({ accountId: sync.accountId, resolved });
    if (verified && verified.state === 'verified') {
      await UgcSynchronization.updateOne({ _id: sync._id }, { $set: { status: 'completed', completedAt: now } });
      await UgcOperationRequest.updateOne({ synchronizationId: sync._id }, { $set: { status: 'completed' } });
    }
    return { ...verified, providerRequests: 0 };
  }
  if (input.engine && input.engine.production === true) {
    const { approveVerification } = require('../onboarding/execute');
    const verified = await approveVerification(
      input.actorId || (request && request.actorId),
      sync.accountId,
      { engine: input.engine, now }
    );
    if (verified && verified.ok && verified.stage === 'verified') {
      await UgcSynchronization.updateOne({ _id: sync._id }, { $set: { status: 'completed', completedAt: now } });
      await UgcOperationRequest.updateOne({ synchronizationId: sync._id }, { $set: { status: 'completed' } });
    } else if (verified && verified.code === 'verification_pending') {
      return { ...verified, providerRequests: Number(verified.providerRequests) || 0 };
    } else if (verified && !verified.ok) {
      await UgcSynchronization.updateOne(
        { _id: sync._id },
        { $set: { status: 'failed', error: { code: verified.code || 'verification_failed', message: verified.message || '' } } }
      );
      await UgcOperationRequest.updateOne({ synchronizationId: sync._id }, { $set: { status: 'failed' } });
    }
    return {
      ...verified,
      state: verified && verified.stage === 'verified' ? 'verified' : (verified && verified.code) || 'verification_failed',
      providerRequests: Number(verified && verified.providerRequests) || 0,
    };
  }
  return { ok: false, code: 'provider_execution_disabled', accountId: sync.accountId, providerRequests: 0 };
}

// Advances up to `batchSize` active synchronizations. Different accounts are independent, so up to
// `concurrency` run side by side inside the invocation budget. A synchronization that needs more time is left
// in its durable state and the next invocation resumes it.
async function dispatchDurableOperations(input = {}) {
  if (input.live === true || !input.engine || input.engine.live === true) {
    return { ok: false, code: 'provider_execution_disabled', providerRequests: 0, results: [] };
  }
  const now = input.now ? input.now() : new Date();
  const budgetMs = Number.isFinite(input.invocationBudgetMs) ? input.invocationBudgetMs : 20000;
  const started = Date.now();
  const batchSize = Number.isInteger(input.batchSize) && input.batchSize > 0 ? Math.min(input.batchSize, 20) : 1;
  const concurrency = Number.isInteger(input.concurrency) && input.concurrency > 0 ? Math.min(input.concurrency, 6) : 1;
  const pending = await UgcSynchronization.find({
    status: { $in: ACTIVE_SYNC_STATUSES },
    $or: [{ claimExpiresAt: null }, { claimExpiresAt: { $lte: now } }],
    ...(input.synchronizationId ? { _id: input.synchronizationId } : {}),
  }).sort({ updatedAt: 1 }).limit(batchSize).lean();
  const results = [];
  for (let index = 0; index < pending.length; index += concurrency) {
    const chunk = pending.slice(index, index + concurrency);
    if (Date.now() - started >= budgetMs) {
      for (const sync of chunk) results.push({ ok: false, code: 'invocation_budget', accountId: sync.accountId, providerRequests: 0 });
      break;
    }
    const settled = await Promise.all(chunk.map(async (sync) => {
      try {
        return await advanceOne(sync, input, budgetMs, started, now);
      } catch (err) {
        // One account failing must not stop the others. It stays in its durable state and is retried.
        return { ok: false, code: (err && err.code) || 'synchronization_failed', accountId: sync.accountId, providerRequests: 0 };
      }
    }));
    results.push(...settled);
  }
  return {
    ok: results.length > 0 && results.every((result) => result.ok || result.state === 'verified'),
    executed: results.some((result) => result.status === 'completed' || result.state === 'verified'),
    providerRequests: 0,
    results,
  };
}

function classifyPendingSynchronizations(rows, accountId) {
  if (!Array.isArray(rows) || rows.length === 0) return { ok: true, code: 'nothing_pending', synchronization: null };
  if (rows.length > 1) return { ok: false, code: 'multiple_pending', synchronization: null };
  const active = rows[0];
  if (String(active.accountId) !== String(accountId) || active.platform !== 'instagram' || active.scope !== 'full') {
    return { ok: false, code: 'operation_mismatch', synchronization: null };
  }
  return { ok: true, code: null, synchronization: active };
}

function scheduleHttpResult(env = process.env) {
  if (!env || env.UGC_SCHEDULER_ENABLED !== 'true') {
    return { status: 403, body: { success: false, code: 'scheduler_not_activated', executed: false, providerRequests: 0 } };
  }
  return { status: 403, body: { success: false, code: 'provider_execution_disabled', executed: false, providerRequests: 0 } };
}

function dispatchHttpResult(env = process.env) {
  if (!env || env.UGC_DISPATCHER_ENABLED !== 'true') {
    return { status: 403, body: { success: false, code: 'dispatcher_not_activated', executed: false, providerRequests: 0 } };
  }
  return { status: 403, body: { success: false, code: 'provider_execution_disabled', executed: false, providerRequests: 0 } };
}

module.exports = {
  planDueAccounts,
  dispatchDurableOperations,
  classifyPendingSynchronizations,
  scheduleHttpResult,
  dispatchHttpResult,
};
