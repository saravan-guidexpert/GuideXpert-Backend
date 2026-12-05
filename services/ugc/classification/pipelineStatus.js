'use strict';

/**
 * Read-only view of every gate a queued post must pass before it is classified.
 * It reads environment flag names, the recurring policy status and the last dispatcher result codes.
 * It never calls a provider, never changes a flag or policy, and never returns a secret.
 */

const { classificationEnabled, mediaDownloadEnabled } = require('./switches');

const DISPATCH_KEY = 'dispatch';
// The dispatcher runs every five minutes. Past this age the cron is treated as not running.
const STALE_AFTER_MS = 20 * 60 * 1000;

const MESSAGES = {
  emergency_disabled: 'The emergency pause is on, so no classification runs.',
  production_runtime_required: 'The dispatcher only runs on the deployed backend, not on a local server.',
  ugc_disabled: 'Video classification is switched off for the whole creator-content module (UGC_ENABLED).',
  local_watcher_handover_required: 'The local watcher has not been handed over to the deployed backend (UGC_WATCHER_HANDOVER).',
  ugc_database_mismatch: 'The deployed backend is not pointed at the approved content database.',
  production_database_mismatch: 'The deployed backend is connected to a different database than the one approved for scheduled work.',
  provider_execution_disabled: 'Provider execution is switched off (UGC_PROVIDER_EXECUTION_ENABLED).',
  fallback_disabled: 'A provider fallback flag is on, which the dispatcher refuses.',
  dispatcher_not_activated: 'The dispatcher is switched off (UGC_DISPATCHER_ENABLED is not true).',
  classification_disabled: 'Genre classification is switched off in the code.',
  media_download_disabled: 'Video download is switched off in the code.',
  persistent_validation_database: 'Classification writes are blocked for this database.',
  no_policy: 'No recurring classification spend policy exists. The owner must prepare and activate one.',
  recurring_policy_missing: 'No recurring classification spend policy exists. The owner must prepare and activate one.',
  recurring_policy_inactive: 'The recurring classification spend policy is prepared but not activated.',
  recurring_policy_paused: 'The recurring classification spend policy is paused.',
  recurring_policy_revoked: 'The recurring classification spend policy was revoked.',
  recurring_policy_closed: 'The recurring classification spend policy is closed.',
  recurring_policy_expired: 'The recurring classification spend policy has expired and must be renewed by the owner.',
  emergency_stop: 'The emergency stop is active. Nothing new starts until an administrator resumes automation.',
  automation_paused: 'Automation is paused from the dashboard. Queued posts continue when it is resumed.',
  automatic_classification_disabled: 'Automatic genre classification is switched off in Automation Settings.',
  automatic_sync_disabled: 'Automatic Instagram sync is switched off in Automation Settings.',
  openai_key_missing: 'The OpenAI key (UGC_OPENAI_API_KEY) is not set on the deployed backend.',
  apify_token_missing: 'The Apify token (APIFY_API_TOKEN) is not set on the deployed backend.',
  budget_blocked: 'The daily or monthly classification cap is closed. Posts continue when the cap reopens.',
  cron_not_running: 'The dispatcher has not run recently, so nothing is being processed.',
  cron_never_ran: 'The dispatcher has not reported a run yet.',
  mongo_unavailable: 'The database is not reachable.',
};

function message(code) {
  return MESSAGES[code] || `Blocked: ${code}.`;
}

function gate(id, label, code) {
  return code
    ? { id, label, state: 'blocked', code, message: message(code) }
    : { id, label, state: 'open', code: null, message: null };
}

function dispatchStatusModel() {
  try {
    return require('../../../models/UgcDispatchStatus');
  } catch {
    return null;
  }
}

function modelReady(Model) {
  return Boolean(Model && Model.db && Model.db.readyState === 1);
}

/**
 * Stores the result codes of one dispatcher run. Bookkeeping only: a failure here never changes the response.
 */
async function recordDispatchOutcome(body, options = {}) {
  try {
    const env = options.env || process.env;
    const { classificationWritesBlocked } = require('./writeGate');
    if (classificationWritesBlocked(env, options)) return false;
    const Model = dispatchStatusModel();
    if (!modelReady(Model)) return false;
    const now = options.now instanceof Date ? options.now : new Date();
    const queue = body && body.historicalQueue ? body.historicalQueue : null;
    const set = {
      lastRunAt: now,
      lastCode: body && body.code ? String(body.code).slice(0, 80) : null,
      lastSuccess: Boolean(body && body.success === true),
      queueCode: queue && queue.code ? String(queue.code).slice(0, 80) : null,
      queueProcessed: queue ? Number(queue.processed) || 0 : 0,
      queueQueued: queue ? Number(queue.queued) || 0 : 0,
    };
    if (queue && Number(queue.processed) > 0) set.lastProcessedAt = now;
    await Model.updateOne({ key: DISPATCH_KEY }, { $set: set, $setOnInsert: { key: DISPATCH_KEY } }, { upsert: true });
    return true;
  } catch {
    return false;
  }
}

async function readDispatchStatus() {
  try {
    const Model = dispatchStatusModel();
    if (!modelReady(Model)) return null;
    return await Model.findOne({ key: DISPATCH_KEY }).lean();
  } catch {
    return null;
  }
}

function dispatcherGateCode(env) {
  if (env.UGC_DISPATCHER_ENABLED !== 'true') return 'dispatcher_not_activated';
  try {
    const { getUgcConnection } = require('../db/connection');
    const mongoose = require('mongoose');
    const { connectionIdentity, decideScheduledMode } = require('../sync/productionScheduleGate');
    const connection = (getUgcConnection && getUgcConnection(env)) || mongoose.connection;
    const identity = connectionIdentity(connection);
    const mode = decideScheduledMode(env, identity);
    return mode.ok ? null : mode.code;
  } catch {
    return null;
  }
}

async function readPipelineStatus(options = {}) {
  const env = options.env || process.env;
  const now = options.now instanceof Date ? options.now : new Date();
  const gates = [];

  // options.dispatcherGate lets a test supply the production gate result without a deployed environment.
  const dispatcherCode = options.dispatcherGate !== undefined ? options.dispatcherGate : dispatcherGateCode(env);
  gates.push(gate('dispatcher', 'Dispatcher and production approval', dispatcherCode));

  let classificationCode = null;
  if (!classificationEnabled()) classificationCode = 'classification_disabled';
  else if (!mediaDownloadEnabled()) classificationCode = 'media_download_disabled';
  gates.push(gate('flags', 'Classification and video download switches', classificationCode));

  const keyCode = !String(env.UGC_OPENAI_API_KEY || '').trim()
    ? 'openai_key_missing'
    : (!String(env.APIFY_API_TOKEN || '').trim() ? 'apify_token_missing' : null);
  gates.push(gate('keys', 'Provider credentials', keyCode));

  let automationCode = null;
  try {
    const automationSettings = require('../automation/settings');
    const settings = options.settings || await automationSettings.readSettings();
    const decision = automationSettings.decide(settings, 'classification', env);
    if (!decision.ok && decision.code !== 'emergency_disabled') automationCode = decision.code;
  } catch {
    automationCode = null;
  }
  gates.push(gate('automation', 'Automation settings', automationCode));

  let writeCode = null;
  try {
    const { classificationWritesBlocked } = require('./writeGate');
    if (classificationWritesBlocked(env, options)) writeCode = 'persistent_validation_database';
  } catch {
    writeCode = null;
  }
  gates.push(gate('writes', 'Classification writes', writeCode));

  let policyCode = null;
  let capCode = null;
  let policy = null;
  try {
    const recurring = require('../media/recurringPolicy');
    const authorized = await recurring.assertRecurringAuthorized({ env, now });
    if (!authorized.ok) {
      policyCode = authorized.code;
    } else {
      const status = await recurring.readRecurringStatus({ now, code: authorized.policy && authorized.policy.code });
      const remaining = status && status.remaining ? status.remaining : {};
      const perItem = Number(authorized.policy && authorized.policy.maxPerContentUsd) || 0;
      policy = { expiresAt: authorized.policy && authorized.policy.expiresAt ? authorized.policy.expiresAt : null };
      if ((Number(remaining.authorizedItems) || 0) < 1
        || (Number(remaining.dailyUsd) || 0) + 1e-9 < perItem
        || (Number(remaining.monthlyUsd) || 0) + 1e-9 < perItem) {
        capCode = 'budget_blocked';
      }
    }
  } catch {
    policyCode = 'mongo_unavailable';
  }
  gates.push(gate('policy', 'Recurring spend policy', policyCode));
  gates.push(gate('caps', 'Daily and monthly caps', policyCode ? null : capCode));

  const last = await readDispatchStatus();
  let runCode = null;
  if (!last || !last.lastRunAt) runCode = 'cron_never_ran';
  else if (now.getTime() - new Date(last.lastRunAt).getTime() > STALE_AFTER_MS) runCode = 'cron_not_running';
  const dispatcherBlocked = gates[0].state === 'blocked';
  // When the dispatcher gate is closed the run history is expected to be empty, so do not report it twice.
  gates.push(gate('cron', 'Dispatcher heartbeat', dispatcherBlocked ? null : runCode));

  const blocking = gates.find((row) => row.state === 'blocked') || null;
  return {
    ok: true,
    running: !blocking,
    blocking: blocking ? { id: blocking.id, code: blocking.code, message: blocking.message } : null,
    gates,
    policy,
    lastRun: last
      ? {
        at: last.lastRunAt || null,
        code: last.lastCode || null,
        queueCode: last.queueCode || null,
        queueProcessed: last.queueProcessed || 0,
        lastProcessedAt: last.lastProcessedAt || null,
      }
      : null,
  };
}

module.exports = {
  DISPATCH_KEY,
  STALE_AFTER_MS,
  message,
  recordDispatchOutcome,
  readPipelineStatus,
};
