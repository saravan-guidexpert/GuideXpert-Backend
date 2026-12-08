'use strict';

const { isProductionVercel, hostedSideEffectsBlocked } = require('../../../config/deploymentRuntime');

/**
 * Production (Vercel) provider activation.
 * Distinct from localExecutionActivation — local and production are mutually exclusive.
 */
function productionExecutionActivation(env = process.env) {
  if (!env) {
    return { ok: false, code: 'live_execution_disabled', message: 'Production provider execution remains disabled.' };
  }
  if (hostedSideEffectsBlocked(env) || !isProductionVercel(env)) {
    return { ok: false, code: 'production_runtime_required', message: 'Production execution requires the Vercel runtime.' };
  }
  if (env.UGC_ENABLED !== 'true') {
    return { ok: false, code: 'ugc_disabled', message: 'UGC Analytics is disabled.' };
  }
  if (env.UGC_PROVIDER_EXECUTION_ENABLED !== 'true') {
    return { ok: false, code: 'provider_execution_disabled', message: 'Provider execution is disabled.' };
  }
  if (env.UGC_EMERGENCY_PAUSE === 'true') {
    return { ok: false, code: 'emergency_disabled', message: 'UGC execution is emergency-paused.' };
  }
  if (env.UGC_PROVIDER_FALLBACK_ENABLED === 'true') {
    return { ok: false, code: 'fallback_disabled', message: 'Provider fallback must stay disabled.' };
  }
  // Local watcher must be stopped and handed over before cloud schedule/dispatch/accept.
  if (env.UGC_WATCHER_HANDOVER !== 'released') {
    return {
      ok: false,
      code: 'local_watcher_handover_required',
      message: 'Stop the local Instagram watcher and set UGC_WATCHER_HANDOVER=released before production execution.',
    };
  }
  if (env.UGC_SCOPED_VALIDATION_DB !== 'true') {
    return {
      ok: false,
      code: 'ugc_database_mismatch',
      message: 'UGC_SCOPED_VALIDATION_DB=true is required so UGC uses ugc_validation while the app stays on the URI database.',
    };
  }
  return { ok: true, mode: 'production' };
}

function executionActivation(env = process.env) {
  if (hostedSideEffectsBlocked(env)) return productionExecutionActivation(env);
  const { localExecutionActivation } = require('./localActivation');
  const local = localExecutionActivation(env);
  if (local.ok) return local;
  return productionExecutionActivation(env);
}

module.exports = {
  productionExecutionActivation,
  executionActivation,
};
