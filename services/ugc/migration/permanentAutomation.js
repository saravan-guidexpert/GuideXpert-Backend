'use strict';

/**
 * Idempotent, additive migration from temporary financial authorization mode to permanent automation mode.
 *
 * It creates the automation settings document and gives enabled twice-daily policies a first window if they
 * have none. It never edits, closes or deletes pilot authorizations, recurring policies, ledgers, unresolved
 * charges, classifications, content, permalinks or historical collection records. Those stay as audit history
 * and are simply no longer consulted to decide whether work may run.
 *
 * It runs lazily from the dispatcher, so no terminal script or manual step is needed.
 */

const MIGRATION_VERSION = 1;

async function ensurePermanentAutomation(options = {}) {
  const env = options.env || process.env;
  const now = options.now || new Date();
  const { classificationWritesBlocked } = require('../classification/writeGate');
  if (classificationWritesBlocked(env, options)) return { ok: true, migrated: false, code: 'writes_blocked' };
  const Settings = require('../../../models/UgcAutomationSettings');
  if (!Settings.db || Settings.db.readyState !== 1) return { ok: false, migrated: false, code: 'mongo_unavailable' };

  const existing = await Settings.findOne({ key: 'global' }).lean();
  if (existing && existing.migration && Number(existing.migration.version) >= MIGRATION_VERSION) {
    return { ok: true, migrated: false, code: 'already_migrated' };
  }

  // Policies that are enabled but have no first window yet would never be picked up. Give them the open
  // window, or the next one. Policies that already have a time are left exactly as they are.
  const UgcSyncPolicy = require('../../../models/UgcSyncPolicy');
  const { activeWindow, nextWindowOpen } = require('../sync/cadence');
  const open = activeWindow(now);
  const first = open ? open.open : nextWindowOpen(now).open;
  const filled = await UgcSyncPolicy.updateMany(
    { enabled: true, platform: 'instagram', cadence: 'twice_daily_ist', nextEligibleAt: null },
    { $set: { nextEligibleAt: first } }
  );

  // Conditional on the stored version, so concurrent dispatcher calls cannot apply it twice.
  await Settings.updateOne(
    { key: 'global', 'migration.version': { $not: { $gte: MIGRATION_VERSION } } },
    {
      $set: { 'migration.version': MIGRATION_VERSION, 'migration.migratedAt': now },
      $setOnInsert: { automaticSyncEnabled: true, automaticClassificationEnabled: true },
      $inc: { version: 1 },
      $push: {
        audit: {
          $each: [{
            action: 'migrated_permanent',
            before: null,
            after: { version: MIGRATION_VERSION, policiesGivenFirstWindow: filled.modifiedCount || 0 },
            actorId: 'system',
            at: now,
            note: 'Permanent automation mode. Pilot and recurring-policy records are kept as history.',
          }],
          $slice: -200,
        },
      },
    },
    { upsert: true }
  ).catch((err) => {
    // A concurrent call may have inserted the document first. That call did the work.
    if (!(err && err.code === 11000)) throw err;
  });
  return { ok: true, migrated: true, code: 'migrated', policiesGivenFirstWindow: filled.modifiedCount || 0 };
}

module.exports = { MIGRATION_VERSION, ensurePermanentAutomation };
