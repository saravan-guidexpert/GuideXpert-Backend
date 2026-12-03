'use strict';

const fs = require('fs');
const path = require('path');

const LOCK_PATH = path.join(__dirname, '../../../.ugc-validation/watcher-handover.released');

function handoverReleased(env = process.env) {
  if (env && env.UGC_WATCHER_HANDOVER === 'released') return true;
  try {
    return fs.existsSync(LOCK_PATH);
  } catch {
    return false;
  }
}

function writePermanentRelease(note = 'production_ownership_transfer') {
  const dir = path.dirname(LOCK_PATH);
  fs.mkdirSync(dir, { recursive: true });
  const body = {
    released: true,
    at: new Date().toISOString(),
    note,
    soleOwner: 'vercel_cron',
    localWatcher: 'refused',
  };
  fs.writeFileSync(LOCK_PATH, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
  return body;
}

function refuseLocalWatcher(env = process.env) {
  if (env && (env.VERCEL || env.VERCEL_ENV)) {
    return { refuse: true, code: 'vercel_refused' };
  }
  if (handoverReleased(env)) {
    return { refuse: true, code: 'watcher_handover_released' };
  }
  if (env && env.UGC_PROVIDER_EXECUTION_ENABLED === 'true') {
    return { refuse: true, code: 'provider_execution_disabled' };
  }
  if (env && env.UGC_SCHEDULED_SIMULATION) {
    return { refuse: true, code: 'simulation_refused' };
  }
  return { refuse: false, code: null };
}

module.exports = {
  LOCK_PATH,
  handoverReleased,
  writePermanentRelease,
  refuseLocalWatcher,
};
