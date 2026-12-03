'use strict';

const { authorizePolicy } = require('./policy');
const { runSynchronization } = require('./run');
const { PHASE_6B5, issueSyncAuthorization } = require('../execution/syncAuthorization');
const { verifyProviderPreflight } = require('../execution/providerPreflight');

async function runAuthorizedSynchronization(input = {}) {
  if (!input.engine || !input.preflight || !input.actorId) {
    return {
      ok: false,
      code: 'live_execution_not_started',
      executed: false,
      providerRequests: 0,
      writesDatabase: false,
    };
  }
  const verified = verifyProviderPreflight(input.preflight);
  if (!verified.ok) {
    return {
      ok: false,
      code: 'preflight_failed',
      errors: verified.errors,
      executed: false,
      providerRequests: 0,
      writesDatabase: false,
    };
  }
  const dayKey = input.dayKey || new Date().toISOString().slice(0, 10);
  const issued = await issueSyncAuthorization(PHASE_6B5, input.preflight, dayKey);
  if (!issued.ok) return { ...issued, executed: false, providerRequests: 0 };
  if (input.enablePolicy === true) {
    await authorizePolicy(PHASE_6B5.accountId, {
      enabled: true,
      cooldownMs: 0,
      maxContentItems: PHASE_6B5.resultsLimit,
      profileIntervalMs: 86400000,
      contentIntervalMs: 86400000,
      now: input.now,
    });
  }
  const result = await runSynchronization({
    accountId: PHASE_6B5.accountId,
    engine: input.engine,
    actorId: input.actorId,
    syncAuthorizationKey: PHASE_6B5.authorizationKey,
    preflight: input.preflight,
    scope: 'full',
    intent: 'manual',
    now: input.now,
    workerId: input.workerId || 'ugc-instagram-authorized-sync',
    invocationBudgetMs: input.invocationBudgetMs,
    rereadPreflight: input.rereadPreflight,
  });
  return {
    ok: result.ok === true,
    status: result.status || null,
    code: result.code || null,
    message: result.message || null,
    executed: true,
    writesDatabase: true,
    historicalExposureRetained: true,
    synchronization: result.synchronization || null,
  };
}

module.exports = { runAuthorizedSynchronization };
