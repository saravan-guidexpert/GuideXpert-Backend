'use strict';

const UgcSynchronization = require('../../../models/UgcSynchronization');
const { ACTIVE_SYNC_STATUSES } = require('../../../models/UgcSynchronization');
const UgcOperationRequest = require('../../../models/UgcOperationRequest');
const UgcSyncPolicy = require('../../../models/UgcSyncPolicy');
const { authorizePolicy } = require('./policy');
const { runSynchronization } = require('./run');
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

async function dispatchDurableOperations(input = {}) {
  if (input.live === true || !input.engine || input.engine.live === true) {
    return { ok: false, code: 'provider_execution_disabled', providerRequests: 0, results: [] };
  }
  const now = input.now ? input.now() : new Date();
  const budgetMs = Number.isFinite(input.invocationBudgetMs) ? input.invocationBudgetMs : 20000;
  const started = Date.now();
  const pending = await UgcSynchronization.find({
    status: { $in: ACTIVE_SYNC_STATUSES },
    $or: [{ claimExpiresAt: null }, { claimExpiresAt: { $lte: now } }],
    ...(input.synchronizationId ? { _id: input.synchronizationId } : {}),
  }).sort({ updatedAt: 1 }).limit(input.batchSize || 1).lean();
  const results = [];
  for (const sync of pending) {
    if (Date.now() - started >= budgetMs) {
      results.push({ ok: false, code: 'invocation_budget', accountId: sync.accountId, providerRequests: 0 });
      break;
    }
    const request = await UgcOperationRequest.findOne({ synchronizationId: sync._id }).lean();
    if (request && request.operation === 'verify') {
      const resolved = input.resolveIdentity ? await input.resolveIdentity(sync) : null;
      if (resolved && resolved.source === 'fixture') {
        const verified = await verifyWithFixture({ accountId: sync.accountId, resolved });
        if (verified && verified.state === 'verified') {
          await UgcSynchronization.updateOne({ _id: sync._id }, { $set: { status: 'completed', completedAt: now } });
          await UgcOperationRequest.updateOne({ synchronizationId: sync._id }, { $set: { status: 'completed' } });
        }
        results.push({ ...verified, providerRequests: 0 });
        continue;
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
          results.push({ ...verified, providerRequests: Number(verified.providerRequests) || 0 });
          continue;
        } else if (verified && !verified.ok) {
          await UgcSynchronization.updateOne(
            { _id: sync._id },
            { $set: { status: 'failed', error: { code: verified.code || 'verification_failed', message: verified.message || '' } } }
          );
          await UgcOperationRequest.updateOne({ synchronizationId: sync._id }, { $set: { status: 'failed' } });
        }
        results.push({
          ...verified,
          state: verified && verified.stage === 'verified' ? 'verified' : (verified && verified.code) || 'verification_failed',
          providerRequests: Number(verified && verified.providerRequests) || 0,
        });
        continue;
      }
      results.push({ ok: false, code: 'provider_execution_disabled', accountId: sync.accountId, providerRequests: 0 });
      continue;
    }
    const existing = await UgcSyncPolicy.findOne({ accountId: sync.accountId }).lean();
    const twiceDaily = existing && existing.cadence === 'twice_daily_ist';
    const enabled = await authorizePolicy(sync.accountId, {
      enabled: true,
      cooldownMs: existing ? existing.cooldownMs : 3600000,
      profileIntervalMs: existing ? existing.profileIntervalMs : undefined,
      contentIntervalMs: existing ? existing.contentIntervalMs : undefined,
      maxContentItems: existing && existing.maxContentItems ? existing.maxContentItems : 5,
      nextEligibleAt: twiceDaily && existing.nextEligibleAt ? existing.nextEligibleAt : new Date(now.getTime() + 86400000),
      now: () => now,
    });
    if (!enabled.ok) {
      results.push({ ...enabled, providerRequests: 0 });
      continue;
    }
    const advanced = await runSynchronization({
      accountId: sync.accountId,
      engine: input.engine,
      actorId: input.actorId || (request && request.actorId),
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
      await UgcOperationRequest.updateOne(
        { _id: request._id },
        { $set: { status: requestStatus } }
      );
    }
    results.push({ ...advanced, providerRequests: 0 });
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
