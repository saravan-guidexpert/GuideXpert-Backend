'use strict';

const ATLAS_HOST = /mongodb\.net|mongodb-dev\.net|\.atlas/i;

function connectionIdentity(connection) {
  if (!connection) return { host: null, name: null };
  return { host: connection.host || null, name: connection.name || null };
}

function atlasClusterKey(host) {
  if (!host) return null;
  const match = String(host).match(/\.([a-z0-9]+)\.mongodb(?:-dev)?\.net$/i);
  return match ? match[1].toLowerCase() : null;
}

function hostsMatch(actual, expected) {
  if (!actual || !expected) return false;
  if (actual === expected) return true;
  if (String(actual).endsWith(String(expected)) || String(expected).endsWith(String(actual))) return true;
  const a = atlasClusterKey(actual);
  const e = atlasClusterKey(expected);
  return Boolean(a && e && a === e);
}

function disposableDatabase(identity) {
  if (!identity || !identity.name || identity.name === 'ugc_validation' || identity.name === 'test') return false;
  if (identity.host && ATLAS_HOST.test(identity.host)) return false;
  return !identity.host || identity.host === '127.0.0.1' || identity.host === 'localhost' || identity.host === '::1';
}

function evaluateScheduledProductionGate(env = {}, identity = {}) {
  if (!env || env.UGC_EMERGENCY_PAUSE === 'true') {
    return { ok: false, code: 'emergency_disabled' };
  }
  if (env.VERCEL !== '1' && !env.VERCEL_ENV) return { ok: false, code: 'production_runtime_required' };
  if (env.UGC_ENABLED !== 'true') return { ok: false, code: 'ugc_disabled' };
  if (env.UGC_WATCHER_HANDOVER !== 'released') return { ok: false, code: 'local_watcher_handover_required' };
  if (env.UGC_SCOPED_VALIDATION_DB !== 'true') return { ok: false, code: 'ugc_database_mismatch' };
  if (env.UGC_SCHEDULED_PRODUCTION !== 'approved') return { ok: false, code: 'scheduled_production_not_approved' };
  if (env.UGC_PROVIDER_EXECUTION_ENABLED !== 'true') return { ok: false, code: 'provider_execution_disabled' };
  if (env.UGC_PROVIDER_FALLBACK_ENABLED === 'true') return { ok: false, code: 'fallback_disabled' };
  if (!env.UGC_PRODUCTION_DB_HOST || !env.UGC_PRODUCTION_DB_NAME) return { ok: false, code: 'production_database_mismatch' };
  if (!identity || !hostsMatch(identity.host, env.UGC_PRODUCTION_DB_HOST) || identity.name !== env.UGC_PRODUCTION_DB_NAME) {
    return { ok: false, code: 'production_database_mismatch' };
  }
  if (env.UGC_PRODUCTION_DB_NAME !== 'ugc_validation') {
    return { ok: false, code: 'ugc_database_mismatch' };
  }
  if (ATLAS_HOST.test(identity.host) && env.UGC_ATLAS_EXECUTION_ACK !== 'owner-approved') {
    return { ok: false, code: 'atlas_execution_not_approved' };
  }
  if (env.UGC_SCHEDULED_PRODUCTION_LIVE !== 'true') return { ok: false, code: 'scheduled_production_hold' };
  return { ok: true, mode: 'production' };
}

function decideScheduledMode(env = {}, identity = {}) {
  if (env && env.UGC_EMERGENCY_PAUSE === 'true') return { ok: false, code: 'emergency_disabled' };
  const simulation = env && env.UGC_SCHEDULED_SIMULATION === 'fixture' && !env.VERCEL && !env.VERCEL_ENV;
  if (simulation) {
    if (!disposableDatabase(identity)) return { ok: false, code: 'provider_execution_disabled' };
    return { ok: true, mode: 'simulation' };
  }
  if (env && (env.VERCEL === '1' || env.VERCEL_ENV)) return evaluateScheduledProductionGate(env, identity);
  return { ok: false, code: 'provider_execution_disabled' };
}

module.exports = {
  connectionIdentity,
  disposableDatabase,
  evaluateScheduledProductionGate,
  decideScheduledMode,
};
