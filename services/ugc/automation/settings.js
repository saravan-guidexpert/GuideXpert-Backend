'use strict';

/**
 * Permanent operating switches for UGC automation, read and written from the admin dashboard.
 * No budget, quota, authorization or expiry lives here. The only things that can stop automation are
 * the emergency stop (environment or dashboard), the dashboard pause, and the two feature switches.
 */

const KEY = 'global';
const AUDIT_LIMIT = 200;

const DEFAULTS = Object.freeze({
  automaticSyncEnabled: true,
  automaticClassificationEnabled: true,
  paused: Object.freeze({ active: false, reason: null, at: null, by: null }),
  emergencyStop: Object.freeze({ active: false, reason: null, at: null, by: null }),
  version: 0,
  migration: Object.freeze({ version: 0, migratedAt: null }),
});

function model() {
  try {
    return require('../../../models/UgcAutomationSettings');
  } catch {
    return null;
  }
}

function modelReady(Model) {
  return Boolean(Model && Model.db && Model.db.readyState === 1);
}

function publicState(row) {
  const source = row || DEFAULTS;
  const state = (value) => ({
    active: Boolean(value && value.active),
    reason: (value && value.reason) || null,
    at: (value && value.at) || null,
    by: (value && value.by) || null,
  });
  return {
    automaticSyncEnabled: source.automaticSyncEnabled !== false,
    automaticClassificationEnabled: source.automaticClassificationEnabled !== false,
    paused: state(source.paused),
    emergencyStop: state(source.emergencyStop),
    version: Number(source.version) || 0,
    migration: {
      version: Number(source.migration && source.migration.version) || 0,
      migratedAt: (source.migration && source.migration.migratedAt) || null,
    },
  };
}

/**
 * Returns the stored settings, or the defaults (everything on, nothing paused) when none are stored yet or
 * the database is not reachable. Reading never writes.
 */
async function readSettings() {
  const Model = model();
  if (!modelReady(Model)) return { ...publicState(null), source: 'default' };
  try {
    const row = await Model.findOne({ key: KEY }).lean();
    return { ...publicState(row), source: row ? 'stored' : 'default' };
  } catch {
    return { ...publicState(null), source: 'default' };
  }
}

/**
 * kind is 'sync', 'classification', or 'any'. Emergency stop blocks everything. A pause blocks new work.
 * The environment emergency pause is honoured here too, so there is one place that answers "may it run".
 */
function decide(settings, kind, env = process.env) {
  if (env && env.UGC_EMERGENCY_PAUSE === 'true') return { ok: false, code: 'emergency_disabled' };
  if (settings.emergencyStop.active) return { ok: false, code: 'emergency_stop' };
  if (settings.paused.active) return { ok: false, code: 'automation_paused' };
  if (kind === 'sync' && !settings.automaticSyncEnabled) return { ok: false, code: 'automatic_sync_disabled' };
  if (kind === 'classification' && !settings.automaticClassificationEnabled) {
    return { ok: false, code: 'automatic_classification_disabled' };
  }
  return { ok: true };
}

async function assertAutomationAllowed(kind = 'any', options = {}) {
  const settings = options.settings || await readSettings();
  return decide(settings, kind, options.env || process.env);
}

function clean(value, max) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

async function writeChange(action, set, before, options = {}) {
  const Model = model();
  if (!modelReady(Model)) return { ok: false, code: 'mongo_unavailable' };
  const now = options.now || new Date();
  const actorId = clean(options.actorId, 40) || null;
  const note = clean(options.note, 200);
  const after = {};
  for (const [field, value] of Object.entries(set)) after[field] = value;
  const row = await Model.findOneAndUpdate(
    { key: KEY },
    {
      $set: set,
      $inc: { version: 1 },
      $push: { audit: { $each: [{ action, before, after, actorId, at: now, note }], $slice: -AUDIT_LIMIT } },
    },
    { upsert: true, new: true }
  ).lean();
  return { ok: true, settings: { ...publicState(row), source: 'stored' } };
}

function stateValue(active, options) {
  return {
    active,
    reason: active ? clean(options.reason, 200) || null : null,
    at: options.now || new Date(),
    by: clean(options.actorId, 40) || null,
  };
}

async function updateSettings(patch = {}, options = {}) {
  const set = {};
  for (const field of ['automaticSyncEnabled', 'automaticClassificationEnabled']) {
    if (patch[field] === undefined) continue;
    if (typeof patch[field] !== 'boolean') return { ok: false, code: 'invalid_value', field };
    set[field] = patch[field];
  }
  if (Object.keys(set).length === 0) return { ok: false, code: 'nothing_to_change' };
  const before = await readSettings();
  const prior = {};
  for (const field of Object.keys(set)) prior[field] = before[field];
  return writeChange('settings_changed', set, prior, options);
}

async function pauseAutomation(options = {}) {
  const before = await readSettings();
  return writeChange('paused', { paused: stateValue(true, options) }, { paused: before.paused }, options);
}

async function resumeAutomation(options = {}) {
  const before = await readSettings();
  return writeChange('resumed', { paused: stateValue(false, options) }, { paused: before.paused }, options);
}

async function emergencyStop(options = {}) {
  const before = await readSettings();
  return writeChange('emergency_stop', { emergencyStop: stateValue(true, options) }, { emergencyStop: before.emergencyStop }, options);
}

async function emergencyResume(options = {}) {
  const before = await readSettings();
  return writeChange('emergency_resume', { emergencyStop: stateValue(false, options) }, { emergencyStop: before.emergencyStop }, options);
}

async function readAudit(limit = 20) {
  const Model = model();
  if (!modelReady(Model)) return [];
  try {
    const row = await Model.findOne({ key: KEY }).select('audit').lean();
    const entries = Array.isArray(row && row.audit) ? row.audit : [];
    return entries.slice(-limit).reverse().map((entry) => ({
      action: entry.action,
      at: entry.at,
      actorId: entry.actorId || null,
      note: entry.note || '',
      after: entry.after || null,
    }));
  } catch {
    return [];
  }
}

/**
 * Appends an audit line for a change made elsewhere (for example one influencer's schedule). It changes no setting
 * and does not bump the version.
 */
async function recordAudit(action, detail, options = {}) {
  const Model = model();
  if (!modelReady(Model)) return { ok: false, code: 'mongo_unavailable' };
  const entry = {
    action: clean(action, 40),
    before: null,
    after: detail || null,
    actorId: clean(options.actorId, 40) || null,
    at: options.now || new Date(),
    note: clean(options.note, 200),
  };
  await Model.updateOne(
    { key: KEY },
    { $push: { audit: { $each: [entry], $slice: -AUDIT_LIMIT } } },
    { upsert: true }
  );
  return { ok: true };
}

module.exports = {
  KEY,
  recordAudit,
  readAudit,
  DEFAULTS,
  readSettings,
  decide,
  assertAutomationAllowed,
  updateSettings,
  pauseAutomation,
  resumeAutomation,
  emergencyStop,
  emergencyResume,
};
