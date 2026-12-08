'use strict';

const { withAccountWrite } = require('../accountWriteGate');
const crypto = require('crypto');
const UgcOperationRequest = require('../../../models/UgcOperationRequest');
const UgcSyncPolicy = require('../../../models/UgcSyncPolicy');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcSynchronization = require('../../../models/UgcSynchronization');
const { ACTIVE_SYNC_STATUSES } = require('../../../models/UgcSynchronization');
const { authorizePolicy, loadEligibleAccount } = require('./policy');
const { PROPOSED_INTERVAL_MS } = require('./scheduleEligibility');
const { MIN_SPACING_MS, activeWindow, nextWindowOpen, windowOccurrenceKey, evaluateScheduledWindow } = require('./cadence');
const { recentFullSyncs } = require('./collectionGuard');
const { systemActorObjectId } = require('../financial/mode');

/**
 * Permanent automatic Instagram synchronization.
 *
 * Every verified account whose automatic sync is enabled gets one occurrence per IST window (06:00 and 16:00).
 * Nothing here reads an authorization, a budget, an exposure allowance or a provider credit balance. The checks
 * that remain are the ones that keep the work correct: the account is verified and active, only one
 * synchronization is active per account, one occurrence exists per account and window, and spacing is judged
 * against earlier scheduled starts.
 */

function failure(code, message) {
  return { ok: false, code, message, providerRequests: 0, created: false };
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// The pilot stored its window key with an authorization key in the middle. A window it already collected is done.
async function findOccurrenceRequest(accountId, istDate, windowName) {
  const key = windowOccurrenceKey(accountId, null, istDate, windowName);
  const current = await UgcOperationRequest.findOne({ requestKey: key }).lean();
  if (current) return { request: current, key };
  const legacy = await UgcOperationRequest.findOne({
    requestKey: new RegExp(`^scheduled:${escapeRegex(accountId)}:[^:]+:${escapeRegex(istDate)}:${escapeRegex(windowName)}$`),
  }).lean();
  return { request: legacy || null, key };
}

async function moveEligibility(policy, nextEligibleAt) {
  return UgcSyncPolicy.findOneAndUpdate(
    { _id: policy._id, nextEligibleAt: policy.nextEligibleAt },
    { $set: { nextEligibleAt } },
    { new: true }
  ).lean();
}

function duplicateResult(policy, existing, key) {
  return {
    ok: true,
    duplicate: true,
    created: false,
    providerRequests: 0,
    code: 'duplicate_occurrence',
    requestKey: key,
    synchronizationId: existing.synchronizationId,
    accountId: policy.accountId,
  };
}

async function reserveOne(policy, input, now) {
  const eligible = await loadEligibleAccount(policy.accountId);
  if (!eligible.ok || eligible.account.platform !== 'instagram') {
    // An account that cannot be collected must not stay due forever and crowd the batch. It is looked at again
    // at the next window, and the reason is reported.
    const reason = !eligible.ok ? eligible : failure('platform_not_supported', 'Only Instagram accounts are collected automatically.');
    await moveEligibility(policy, nextWindowOpen(now).open);
    return { ...reason, providerRequests: 0, created: false, skipped: true };
  }
  const openWindow = activeWindow(now);
  if (openWindow) {
    const { request, key } = await findOccurrenceRequest(policy.accountId, openWindow.istDate, openWindow.name);
    if (request) {
      const nextEligibleAt = nextWindowOpen(new Date(openWindow.close.getTime() - 1)).open;
      if (new Date(policy.nextEligibleAt).getTime() <= now.getTime()) await moveEligibility(policy, nextEligibleAt);
      return duplicateResult(policy, request, key);
    }
  }
  const active = await UgcSynchronization.findOne({
    accountId: policy.accountId,
    status: { $in: ACTIVE_SYNC_STATUSES },
  }).select('_id').lean();
  if (active) return failure('synchronization_in_progress', 'A synchronization is already active for this account.');

  const UgcHistoricalCollection = require('../../../models/UgcHistoricalCollection');
  const activeHistoricalChunk = await UgcHistoricalCollection.findOne({
    accountId: policy.accountId,
    currentChunk: { $ne: null },
  }).select('_id').lean();
  if (activeHistoricalChunk) {
    return failure('historical_batch_in_progress', 'A historical collection batch is currently active for this account.');
  }

  const starts = (await recentFullSyncs(policy.accountId)).filter((row) => row.intent === 'scheduled');
  const decision = evaluateScheduledWindow({ now, starts, accountId: policy.accountId, authorizationKey: null });
  if (decision.action === 'advance' || decision.action === 'skip') {
    const moved = await moveEligibility(policy, decision.nextEligibleAt);
    if (!moved) return failure('duplicate_occurrence', 'Another scheduler invocation reserved this occurrence.');
    return {
      ok: true,
      created: false,
      duplicate: false,
      providerRequests: 0,
      code: decision.code,
      message: decision.message,
      accountId: policy.accountId,
      nextEligibleAt: decision.nextEligibleAt,
    };
  }
  if (decision.action === 'block') {
    // An in-flight or already-full day is not an error to alarm on, and the window is not retried forever.
    if (decision.code !== 'synchronization_in_progress') await moveEligibility(policy, nextWindowOpen(new Date(decision.window.close.getTime() - 1)).open);
    return failure(decision.code, decision.message);
  }
  const { request: already, key: occurrence } = await findOccurrenceRequest(policy.accountId, decision.window.istDate, decision.window.name);
  if (already) {
    if (new Date(policy.nextEligibleAt).getTime() <= now.getTime()) await moveEligibility(policy, decision.nextEligibleAt);
    return duplicateResult(policy, already, occurrence);
  }

  const claimed = await UgcSyncPolicy.findOneAndUpdate(
    {
      _id: policy._id,
      enabled: true,
      paused: { $ne: true },
      nextEligibleAt: policy.nextEligibleAt,
    },
    {
      $set: {
        claimToken: crypto.randomBytes(16).toString('hex'),
        claimExpiresAt: new Date(now.getTime() + 30000),
        lastAttemptedAt: now,
        nextEligibleAt: decision.nextEligibleAt,
      },
    },
    { new: true }
  ).lean();
  if (!claimed) return failure('duplicate_occurrence', 'Another scheduler invocation reserved this occurrence.');

  let synchronization = null;
  try {
    const reserved = await withAccountWrite(policy.accountId, async (session) => {
      [synchronization] = await UgcSynchronization.create([{
        accountId: eligible.account._id,
        creatorId: eligible.account.creatorId,
        platform: 'instagram',
        intent: 'scheduled',
        scope: 'full',
        status: 'pending',
        startedAt: now,
        claimExpiresAt: new Date(0),
        notBefore: decision.notBefore,
        occurrenceWindow: decision.window.name,
        occurrenceIstDate: decision.window.istDate,
        occurrenceClosesAt: decision.window.close,
      }], { session });
      await UgcOperationRequest.create([{
        requestKey: occurrence,
        accountId: eligible.account._id,
        operation: 'synchronize',
        actorId: systemActorObjectId(),
        synchronizationId: synchronization._id,
        status: 'accepted',
      }], { session });
      return synchronization;
    });
    if (!reserved) return failure('account_unavailable', 'The account no longer accepts scheduled work.');
    return {
      ok: true,
      created: true,
      duplicate: false,
      providerRequests: 0,
      code: decision.action === 'defer' ? 'spacing_deferred' : 'scheduled',
      requestKey: occurrence,
      synchronizationId: synchronization._id,
      accountId: policy.accountId,
      nextEligibleAt: claimed.nextEligibleAt,
      notBefore: decision.notBefore,
    };
  } catch (err) {
    if (!synchronization) {
      await UgcSyncPolicy.updateOne({ _id: policy._id }, { $set: { nextEligibleAt: policy.nextEligibleAt, claimExpiresAt: new Date(0) } });
    } else {
      // The synchronization exists but its request row could not be written. Cancel it so the account is not stuck.
      await UgcSynchronization.updateOne(
        { _id: synchronization._id, status: 'pending', executionIds: { $size: 0 } },
        { $set: { status: 'cancelled', completedAt: now, error: { code: 'occurrence_not_recorded', message: 'The scheduled occurrence was not recorded.' } } }
      );
      await UgcSyncPolicy.updateOne({ _id: policy._id }, { $set: { nextEligibleAt: policy.nextEligibleAt, claimExpiresAt: new Date(0) } });
    }
    const duplicate = err && err.code === 11000;
    return failure(duplicate ? 'duplicate_occurrence' : 'occurrence_not_created', 'The scheduled occurrence was not created.');
  }
}

async function reserveDueOccurrences(input = {}) {
  const now = input.now instanceof Date ? input.now : new Date();
  const batchSize = Number.isInteger(input.batchSize) && input.batchSize > 0 ? Math.min(input.batchSize, 50) : 25;
  const due = await UgcSyncPolicy.find({
    enabled: true,
    paused: { $ne: true },
    platform: 'instagram',
    nextEligibleAt: { $lte: now },
    ...(input.accountId ? { accountId: input.accountId } : {}),
  }).sort({ nextEligibleAt: 1 }).limit(batchSize).lean();
  const results = [];
  for (const policy of due) {
    const result = await reserveOne(policy, input, now);
    if (!result.accountId) result.accountId = policy.accountId;
    results.push(result);
  }
  return {
    ok: results.every((result) => result.ok),
    considered: due.length,
    created: results.filter((result) => result.created).length,
    providerRequests: 0,
    results,
  };
}

// Automatic collection always follows the 06:00 and 16:00 IST windows. The only choices are on or off, paused or
// not, and how many latest posts to refresh (1 to 5). There is no authorization to match and no cadence to buy.
async function updateAutomaticSchedule(accountId, patch = {}, actorId, options = {}) {
  if (patch && (patch.budget || patch.authorization || patch.spendingLimit || patch.preflight)) {
    return failure('ignored_client_budget', 'Schedule controls do not accept financial evidence from the browser.');
  }
  const account = await UgcCreatorAccount.findById(accountId).lean();
  const youtube = account?.platform === 'youtube';
  if (youtube) {
    const Creator = require('../../../models/UgcCreator');
    if (account.status !== 'active' || account.deletionStatus || account.onboardingStage === 'archived'
      || !(await Creator.exists({ _id: account.creatorId, status: 'active' }))) {
      return failure('account_unavailable', 'The YouTube account is not active.');
    }
  } else {
    const eligible = await loadEligibleAccount(accountId);
    if (!eligible.ok) return { ...eligible, providerRequests: 0 };
  }
  const requestedCadence = patch.cadence == null ? null : String(patch.cadence);
  if (requestedCadence && requestedCadence !== 'twice_daily_ist' && requestedCadence !== 'manual_only') {
    return failure('cadence_unavailable', 'Automatic collection runs at 06:00 and 16:00 IST only.');
  }
  if (patch.maxContentItems != null && (!Number.isInteger(patch.maxContentItems) || patch.maxContentItems < 1 || patch.maxContentItems > 5)) {
    return failure('invalid_content_count', 'A scheduled collection reads between one and five latest posts.');
  }
  const enabled = requestedCadence === 'manual_only' ? false : patch.enabled === true;
  const cadence = requestedCadence === 'manual_only' ? 'manual_only' : 'twice_daily_ist';
  const clock = new Date();
  let nextEligibleAt = null;
  if (enabled) {
    const open = activeWindow(clock);
    nextEligibleAt = open ? open.open : nextWindowOpen(clock).open;
  }
  const saved = await authorizePolicy(accountId, {
    enabled,
    profileIntervalMs: MIN_SPACING_MS,
    contentIntervalMs: MIN_SPACING_MS,
    cooldownMs: MIN_SPACING_MS,
    maxContentItems: patch.maxContentItems == null ? 5 : patch.maxContentItems,
    nextEligibleAt,
    cadence,
    now: () => clock,
    ...(youtube ? { paused: patch.paused, preferenceSource: options.source === 'default' ? 'default' : 'administrator' } : {}),
  });
  if (!saved.ok) return saved;
  const paused = patch.paused === true;
  if (youtube) {
    return {
      ...saved, providerRequests: 0, actorId: actorId || null,
      message: paused ? 'YouTube synchronization is paused.' : (enabled ? 'YouTube synchronization is on.' : 'YouTube synchronization is off.'),
    };
  }
  const policy = await UgcSyncPolicy.findOneAndUpdate(
    { accountId },
    { $set: { paused, pauseReason: paused ? 'paused_by_administrator' : null, preferenceSource: options.source === 'default' ? 'default' : 'administrator' } },
    { new: true }
  ).lean();
  return {
    ok: true,
    providerRequests: 0,
    executionAvailable: true,
    actorId: actorId || null,
    policy,
    message: enabled
      ? 'Automatic collection is on. The latest posts are collected at 06:00 and 16:00 IST.'
      : 'Automatic collection is off for this account.',
  };
}

// A policy written by the legacy registration wizard (it always saved enabled:false with a cadence) carries no
// marker. It counts as a legacy default only when nothing shows a person chose it: it is off, not paused, was
// never edited after it was created, and the automation audit has no change for this account.
const LEGACY_DEFAULT_WINDOW_MS = 5000;

async function hasAdministratorAuditEntry(accountId) {
  const Settings = require('../../../models/UgcAutomationSettings');
  const doc = await Settings.findOne({ key: 'global' }).select('audit').lean();
  const id = String(accountId);
  return Boolean(doc && Array.isArray(doc.audit) && doc.audit.some((entry) => (
    entry && entry.action === 'account_sync_changed' && entry.after && String(entry.after.accountId) === id
  )));
}

async function isLegacyDefaultPolicy(policy) {
  if (!policy) return true;
  if (policy.paused === true || policy.enabled === true) return false;
  if (policy.preferenceSource === 'administrator') return false;
  if (policy.preferenceSource === 'default') return true;
  if (!policy.cadence) return true;
  const created = policy.createdAt ? new Date(policy.createdAt).getTime() : NaN;
  const updated = policy.updatedAt ? new Date(policy.updatedAt).getTime() : NaN;
  if (!Number.isFinite(created) || !Number.isFinite(updated) || updated - created > LEGACY_DEFAULT_WINDOW_MS) return false;
  return !(await hasAdministratorAuditEntry(policy.accountId));
}

/**
 * A verified, active influencer is collected automatically unless an administrator chose otherwise. This turns the
 * policy on when the account has no policy yet, or has one that was only ever a default (see isLegacyDefaultPolicy).
 * An explicit decision, on or off, and every pause are kept. Archived, unverified and inactive accounts are refused
 * by the eligibility check inside updateAutomaticSchedule and are never enabled.
 */
async function enableDefaultAutomaticSync(accountId, actorId) {
  const existing = await UgcSyncPolicy.findOne({ accountId }).lean();
  if (existing && !(await isLegacyDefaultPolicy(existing))) {
    return { ok: true, changed: false, code: 'administrator_choice_kept', policy: existing, providerRequests: 0 };
  }
  const account = await UgcCreatorAccount.findById(accountId).select('onboardingStage').lean();
  if (account && ['archived', 'paused'].includes(account.onboardingStage)) {
    return { ok: true, changed: false, code: 'account_not_active', providerRequests: 0 };
  }
  const saved = await updateAutomaticSchedule(accountId, { enabled: true, cadence: 'twice_daily_ist', paused: false, maxContentItems: 5 }, actorId, { source: 'default' });
  if (saved.ok) {
    try {
      await require('../automation/settings').recordAudit(
        'default_sync_enabled',
        { accountId: String(accountId), legacyDefault: Boolean(existing) },
        { actorId: actorId ? String(actorId) : 'system', note: 'Verified account collected at 06:00 and 16:00 IST by default.' }
      );
    } catch {
      // The audit line is informational. The preference is already saved.
    }
  }
  return { ...saved, changed: saved.ok === true };
}

module.exports = {
  reserveDueOccurrences,
  updateAutomaticSchedule,
  enableDefaultAutomaticSync,
};
