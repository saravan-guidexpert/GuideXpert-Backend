'use strict';

const crypto = require('crypto');
const UgcSyncPolicy = require('../../../models/UgcSyncPolicy');
const UgcSynchronization = require('../../../models/UgcSynchronization');
const { ACTIVE_SYNC_STATUSES } = require('../../../models/UgcSynchronization');
const { assertOffline } = require('./policy');
const { runSynchronization } = require('./run');
const { evaluateScheduleEligibility } = require('./scheduleEligibility');
const { evaluateFinancialReadiness } = require('../execution/financialLimits');

async function runSchedulerOnce(input = {}) {
  assertOffline(input);
  const now = input.now ? input.now() : new Date();
  const batchSize = Number.isInteger(input.batchSize) && input.batchSize > 0 ? Math.min(input.batchSize, 25) : 5;
  const budgetMs = Number.isFinite(input.invocationBudgetMs) ? input.invocationBudgetMs : 30000;
  const started = Date.now();
  const results = [];
  const seen = new Set();
  const recoverable = await UgcSynchronization.find({
    status: { $in: ACTIVE_SYNC_STATUSES },
    $or: [{ claimExpiresAt: null }, { claimExpiresAt: { $lte: now } }],
  }).sort({ updatedAt: 1 }).limit(batchSize).lean();
  const due = await UgcSyncPolicy.find({
    enabled: true,
    nextEligibleAt: { $lte: now },
    $or: [{ claimExpiresAt: null }, { claimExpiresAt: { $lte: now } }],
  }).sort({ nextEligibleAt: 1 }).limit(batchSize).lean();
  if (Date.now() - started >= budgetMs) {
    const pending = recoverable[0] || due[0];
    if (pending) results.push({ ok: false, code: 'invocation_budget', accountId: pending.accountId });
    return { ok: false, considered: recoverable.length + due.length, results };
  }
  for (const sync of recoverable) {
    if (results.length >= batchSize || Date.now() - started >= budgetMs) {
      results.push({ ok: false, code: 'invocation_budget', accountId: sync.accountId });
      break;
    }
    seen.add(String(sync.accountId));
    results.push(await runSynchronization({
      ...input,
      accountId: sync.accountId,
      intent: sync.intent,
      scope: sync.scope,
      invocationBudgetMs: Math.max(1, budgetMs - (Date.now() - started)),
      workerId: input.workerId || 'ugc-scheduler',
    }));
  }
  for (const policy of due) {
    if (seen.has(String(policy.accountId))) continue;
    if (results.length >= batchSize || Date.now() - started >= budgetMs) {
      results.push({ ok: false, code: 'invocation_budget', accountId: policy.accountId });
      break;
    }
    if (input.requireRecurringAuthorization === true) {
      const UgcOperationalAuthorization = require('../../../models/UgcOperationalAuthorization');
      const authorization = await UgcOperationalAuthorization.findOne({
        accountId: policy.accountId,
        status: 'active',
        scope: 'recurring',
      }).lean();
      const decision = evaluateScheduleEligibility(policy, authorization, now);
      if (!decision.ok) {
        results.push({ ok: false, code: decision.code, accountId: policy.accountId, providerRequests: 0 });
        continue;
      }
      const financial = evaluateFinancialReadiness(input.financial || {});
      if (!financial.ok) {
        results.push({ ok: false, code: financial.code, accountId: policy.accountId, providerRequests: 0 });
        break;
      }
    }
    const claimed = await UgcSyncPolicy.findOneAndUpdate(
      {
        _id: policy._id,
        enabled: true,
        nextEligibleAt: policy.nextEligibleAt,
        $or: [{ claimExpiresAt: null }, { claimExpiresAt: { $lte: now } }],
      },
      { $set: { claimToken: crypto.randomBytes(16).toString('hex'), claimExpiresAt: new Date(now.getTime() + (input.leaseMs || 30000)) } },
      { new: true }
    ).lean();
    if (!claimed) continue;
    seen.add(String(policy.accountId));
    results.push(await runSynchronization({
      ...input,
      accountId: claimed.accountId,
      intent: 'scheduled',
      scope: input.scope || 'full',
      invocationBudgetMs: Math.max(1, budgetMs - (Date.now() - started)),
      workerId: input.workerId || 'ugc-scheduler',
    }));
  }
  return {
    ok: results.length > 0 && results.every((result) => result.ok),
    considered: seen.size,
    results,
  };
}

async function runAuthorizedScheduler(input = {}) {
  if (input.live === true || (input.engine && input.engine.live === true)) {
    return { ok: false, code: 'provider_execution_disabled', providerRequests: 0, results: [] };
  }
  if (!input.financial) {
    return { ok: false, code: 'preflight_failed', providerRequests: 0, results: [] };
  }
  return runSchedulerOnce({ ...input, requireRecurringAuthorization: true, live: false });
}

module.exports = { runSchedulerOnce, runAuthorizedScheduler };
