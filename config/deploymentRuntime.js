'use strict';

function isProductionVercel(env = process.env) {
  return env.VERCEL === '1' && env.VERCEL_ENV === 'production'
    && (!env.VERCEL_TARGET_ENV || env.VERCEL_TARGET_ENV === 'production');
}

function isNonProductionVercel(env = process.env) {
  return Boolean(env.VERCEL || env.VERCEL_ENV) && !isProductionVercel(env);
}

// An injected configuration can tighten the gate in a fixture but cannot override the actual runtime.
function hostedSideEffectsBlocked(env = process.env) {
  return isNonProductionVercel(process.env) || isNonProductionVercel(env);
}

function assertDatabaseRuntime() {
  if (hostedSideEffectsBlocked()) {
    const error = new Error('MongoDB is unavailable in this deployment.');
    error.code = 'deployment_database_disabled';
    throw error;
  }
}

module.exports = { isProductionVercel, hostedSideEffectsBlocked, assertDatabaseRuntime };
