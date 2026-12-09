'use strict';

const mongoose = require('mongoose');
const UgcCreator = require('../../../models/UgcCreator');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcProviderExecution = require('../../../models/UgcProviderExecution');
const UgcHistoricalCollection = require('../../../models/UgcHistoricalCollection');
const UgcSyncPolicy = require('../../../models/UgcSyncPolicy');
const { present } = require('../historical/present');
const {
  activeJob,
  latestJob,
  prepareHistoricalCollection,
  approveHistoricalCollection,
} = require('../historical/service');
const { configureSchedule } = require('./schedule');
const { enableDefaultAutomaticSync } = require('../sync/scheduledOccurrence');
const { failure, refuseProtected } = require('./protection');

function noteFor(text) {
  return String(text || '').slice(0, 200);
}

function messageFor(text) {
  return String(text || '').slice(0, 300);
}

async function persistFinalizationState(accountId, { status, code, message, historicalCollectionId = null, onboardingStage = null, actorId = null, now = new Date(), auditAction = null }) {
  const set = {
    'autoOnboarding.finalizationStatus': status,
    'autoOnboarding.finalizationCode': code ? String(code).slice(0, 80) : null,
    'autoOnboarding.finalizationMessage': message ? messageFor(message) : null,
    'autoOnboarding.finalizedAt': status === 'completed' || status === 'blocked' ? now : null,
  };
  if (historicalCollectionId && mongoose.Types.ObjectId.isValid(String(historicalCollectionId))) {
    set['autoOnboarding.historicalCollectionId'] = historicalCollectionId;
  }
  if (onboardingStage) {
    set.onboardingStage = onboardingStage;
  }
  if (actorId && mongoose.Types.ObjectId.isValid(String(actorId))) {
    set.updatedBy = actorId;
  }
  const update = { $set: set };
  if (auditAction) {
    update.$push = {
      audit: {
        action: auditAction,
        actorId: actorId || null,
        at: now,
        note: noteFor(message || code || 'Automatic onboarding updated.'),
      },
    };
  }
  await UgcCreatorAccount.updateOne({ _id: accountId, status: 'active', deletionStatus: null }, update);
}

async function applyStoredSyncPreference(account, actorId) {
  const autoSync = !(account.autoOnboarding && account.autoOnboarding.autoSyncEnabled === false);
  if (!autoSync) {
    const existing = await UgcSyncPolicy.findOne({ accountId: account._id }).lean();
    if (existing && (existing.preferenceSource === 'administrator' || existing.enabled === true || existing.paused === true)) {
      return { ok: true, changed: false, code: 'administrator_choice_kept', policy: existing, providerRequests: 0 };
    }
    return configureSchedule(actorId, account._id, { cadence: 'manual_only', enabled: false });
  }
  return enableDefaultAutomaticSync(account._id, actorId);
}

// The retained verification dataset for this identity reported isPrivate:true and posts:null.
const LEGACY_PRIVATE_INSTAGRAM_ID = '50111942665';
const LEGACY_MISSING_COUNT = 'post_count_unavailable';

async function checkLegacyDiscoveryEligibility(account) {
  const filter = {
    _id: account._id,
    status: 'active',
    platformAccountId: account.platformAccountId,
    'autoOnboarding.finalizationStatus': 'blocked',
    'autoOnboarding.finalizationCode': LEGACY_MISSING_COUNT,
  };
  const verification = await UgcProviderExecution.findOne({
    accountId: account._id,
    operation: 'instagram_profile',
    status: 'succeeded',
  }).sort({ createdAt: -1 }).select('result.profile.accountVisibility').lean();
  const visibility = verification?.result?.profile?.accountVisibility?.value;
  const restricted = visibility === 'private'
    || (account.platformAccountId === LEGACY_PRIVATE_INSTAGRAM_ID && visibility !== 'public');
  // The old adapter dropped isPrivate, so its default "public" flag can disagree with the actual profile.
  if (!restricted && (!verification || visibility === 'public')) return null;
  const code = restricted ? 'restricted_profile' : 'profile_visibility_unconfirmed';
  const message = restricted
    ? 'The stored verification confirms this profile is private.'
    : 'The stored verification did not establish public visibility.';
  await UgcCreatorAccount.updateOne(filter, { $set: {
    'verification.publicAccessibility': restricted ? 'restricted' : 'unknown',
    'autoOnboarding.finalizationCode': code,
    'autoOnboarding.finalizationMessage': message,
  } });
  return { ok: true, blocked: true, code, message, finalizationStatus: 'blocked', providerRequests: 0 };
}

/**
 * Idempotently finalizes a newly registered, verified Instagram account after verification succeeds.
 * Reuses existing schedule, historical preparation, and approval services; never contacts providers;
 * never recreates an already completed or cancelled historical collection; never reactivates archived records.
 */
async function finalizeAutomaticOnboarding(accountId, options = {}) {
  const blocked = refuseProtected(accountId);
  if (blocked) return blocked;
  if (!mongoose.Types.ObjectId.isValid(String(accountId))) {
    return failure('invalid_id', 'The influencer was not found.');
  }

  const now = options.now instanceof Date ? options.now : new Date();
  const account = await UgcCreatorAccount.findById(accountId).lean();
  if (!account) return failure('not_found', 'The influencer was not found.');
  if (account.platform !== 'instagram') {
    return { ok: true, skipped: true, code: 'not_instagram_account', providerRequests: 0 };
  }
  if (!account.autoOnboarding || account.autoOnboarding.enabled !== true) {
    return { ok: true, skipped: true, code: 'not_auto_onboarding', providerRequests: 0 };
  }
  if (account.status !== 'active' || account.onboardingStage === 'archived') {
    return failure('account_unavailable', 'Archived accounts cannot run automatic onboarding.');
  }
  const creator = await UgcCreator.findById(account.creatorId).select('status').lean();
  if (!creator || creator.status !== 'active') {
    return failure('creator_archived', 'The parent creator is archived.');
  }
  if (account.identityStatus !== 'verified' || !account.platformAccountId) {
    return failure('identity_unverified', 'Account identity must be verified before finalizing historical collection.');
  }

  const effectiveActorId = account.autoOnboarding.confirmedBy
    || options.actorId
    || account.updatedBy
    || account.createdBy;

  if (!effectiveActorId) {
    return failure('unauthorized', 'A confirming administrator is required to finalize onboarding.');
  }

  // Check existing finalization / existing or prior historical job BEFORE touching sync preferences.
  // Once finalized (or completed with no public posts), repeat calls must never overwrite subsequent admin changes.
  const confirmedAt = account.autoOnboarding.confirmedAt ? new Date(account.autoOnboarding.confirmedAt) : null;
  if (account.autoOnboarding.finalizationStatus === 'completed' && account.autoOnboarding.historicalCollectionId) {
    const boundJob = await UgcHistoricalCollection.findById(account.autoOnboarding.historicalCollectionId).lean();
    if (boundJob) {
      return {
        ok: true,
        alreadyFinalized: true,
        providerRequests: 0,
        finalizationStatus: 'completed',
        code: account.autoOnboarding.finalizationCode || 'historical_authorized',
        collection: present(boundJob),
      };
    }
  }
  if (account.autoOnboarding.finalizationStatus === 'completed' && account.autoOnboarding.finalizationCode === 'no_public_posts') {
    return {
      ok: true,
      alreadyFinalized: true,
      providerRequests: 0,
      finalizationStatus: 'completed',
      code: 'no_public_posts',
      message: account.autoOnboarding.finalizationMessage || 'No public posts reported on this profile; no historical batch needed.',
      collection: null,
    };
  }

  const recoveringUnknownCount = account.autoOnboarding.finalizationStatus === 'blocked'
    && account.autoOnboarding.finalizationCode === LEGACY_MISSING_COUNT;
  if ((options.reconcile && account.autoOnboarding.finalizationStatus === 'blocked' && !recoveringUnknownCount)
    || (recoveringUnknownCount && account.verification?.publicAccessibility !== 'public')) {
    return { ok: true, skipped: true, providerRequests: 0 };
  }
  if (recoveringUnknownCount) {
    const eligibility = await checkLegacyDiscoveryEligibility(account);
    if (eligibility) return eligibility;
  }
  const running = await activeJob(account._id);
  if (running && ['authorized', 'queued', 'collecting', 'ingesting'].includes(running.status)) {
    await persistFinalizationState(account._id, {
      status: 'completed',
      code: 'historical_authorized',
      message: 'Historical collection is active with AI classification enabled.',
      historicalCollectionId: running._id,
      onboardingStage: account.onboardingStage === 'verified' ? 'initial_collection_pending' : null,
      actorId: effectiveActorId,
      now,
    });
    return {
      ok: true,
      alreadyFinalized: true,
      providerRequests: 0,
      finalizationStatus: 'completed',
      code: 'historical_authorized',
      collection: present(running),
    };
  }

  const latest = running ? null : await latestJob(account._id);
  if (latest && (recoveringUnknownCount || (confirmedAt && new Date(latest.createdAt) >= confirmedAt))) {
    // An intentionally cancelled or completed historical job from this registration must never be recreated.
    await persistFinalizationState(account._id, {
      status: 'completed',
      code: latest.status === 'cancelled' ? 'historical_cancelled' : 'historical_terminal',
      message: latest.status === 'cancelled'
        ? 'Historical collection was cancelled and will not be automatically recreated.'
        : `Historical collection already reached status: ${latest.status}.`,
      historicalCollectionId: latest._id,
      onboardingStage: account.onboardingStage === 'verified' ? 'active' : null,
      actorId: effectiveActorId,
      now,
    });
    return {
      ok: true,
      alreadyFinalized: true,
      providerRequests: 0,
      finalizationStatus: 'completed',
      code: latest.status === 'cancelled' ? 'historical_cancelled' : 'historical_terminal',
      collection: present(latest),
    };
  }

  // Apply stored registration sync preference only when not already finalized (keeping any explicit admin choice).
  if (account.onboardingStage === 'paused') {
    return failure('automatic_paused', 'A paused account cannot start historical collection.');
  }
  // The previous finalization applied the registration preference before it reached collection preparation.
  const syncResult = recoveringUnknownCount ? null : await applyStoredSyncPreference(account, effectiveActorId);
  if (syncResult && syncResult.ok === false && syncResult.code !== 'administrator_choice_kept') {
    await persistFinalizationState(account._id, {
      status: 'failed',
      code: syncResult.code || 'sync_preference_failed',
      message: syncResult.message || 'Automatic synchronization preference could not be stored.',
      actorId: effectiveActorId,
      now,
    });
    return { ok: false, code: syncResult.code || 'sync_preference_failed', message: syncResult.message, providerRequests: 0 };
  }

  if (running) {
    const approvedExisting = await approveHistoricalCollection(
      effectiveActorId,
      account._id,
      { confirmed: true, classifyAfterCollection: account.autoOnboarding.classifyAfterCollection !== false },
      { env: options.env || process.env, now }
    );
    if (!approvedExisting.ok) {
      const nextStatus = approvedExisting.code === 'emergency_disabled' ? 'failed' : 'blocked';
      await persistFinalizationState(account._id, {
        status: nextStatus,
        code: approvedExisting.code,
        message: approvedExisting.message,
        historicalCollectionId: running._id,
        actorId: effectiveActorId,
        now,
      });
      return { ...approvedExisting, finalizationStatus: nextStatus };
    }
    await persistFinalizationState(account._id, {
      status: 'completed',
      code: 'historical_authorized',
      message: 'Historical collection queued with AI genre classification enabled.',
      historicalCollectionId: approvedExisting.collection.id,
      onboardingStage: 'initial_collection_pending',
      actorId: effectiveActorId,
      now,
      auditAction: 'onboarding_finalized',
    });
    return {
      ok: true,
      providerRequests: 0,
      finalizationStatus: 'completed',
      code: 'historical_authorized',
      collection: approvedExisting.collection,
    };
  }

  // Restricted profile: keep verified & active, mark historical blocked rather than failing sync.
  if (account.verification && account.verification.publicAccessibility === 'restricted') {
    const message = 'Restricted profiles cannot run automatic public historical collection.';
    await persistFinalizationState(account._id, {
      status: 'blocked',
      code: 'restricted_profile',
      message,
      onboardingStage: 'active',
      actorId: effectiveActorId,
      now,
      auditAction: 'onboarding_blocked',
    });
    return { ok: true, blocked: true, finalizationStatus: 'blocked', code: 'restricted_profile', message, providerRequests: 0, collection: null };
  }

  // Prepare and auto-confirm using shared validated historical service logic.
  const prepared = await prepareHistoricalCollection(effectiveActorId, account._id, {
    env: options.env || process.env,
    resume: false,
    automaticOnboarding: true,
  });
  if (!prepared.ok) {
    if (prepared.code === 'no_public_posts') {
      const message = 'No public posts reported on this profile; no historical batch needed.';
      await persistFinalizationState(account._id, {
        status: 'completed',
        code: 'no_public_posts',
        message,
        onboardingStage: 'active',
        actorId: effectiveActorId,
        now,
        auditAction: 'onboarding_finalized',
      });
      return { ok: true, finalizationStatus: 'completed', code: 'no_public_posts', message, providerRequests: 0, collection: null };
    }
    const transient = prepared.code === 'emergency_disabled';
    await persistFinalizationState(account._id, {
      status: transient ? 'failed' : 'blocked',
      code: prepared.code || 'historical_prepare_failed',
      message: prepared.message || 'Historical collection could not be prepared.',
      actorId: effectiveActorId,
      now,
      auditAction: transient ? 'onboarding_failed' : 'onboarding_blocked',
    });
    return {
      ok: !transient,
      blocked: !transient,
      finalizationStatus: transient ? 'failed' : 'blocked',
      code: prepared.code,
      message: prepared.message,
      providerRequests: 0,
      collection: null,
    };
  }

  const classifyAfterCollection = account.autoOnboarding.classifyAfterCollection !== false;
  const approved = await approveHistoricalCollection(
    effectiveActorId,
    account._id,
    { confirmed: true, classifyAfterCollection },
    { env: options.env || process.env, now }
  );
  if (!approved.ok) {
    await persistFinalizationState(account._id, {
      status: 'failed',
      code: approved.code || 'historical_approve_failed',
      message: approved.message || 'Historical collection could not be confirmed.',
      historicalCollectionId: prepared.collection && prepared.collection.id ? prepared.collection.id : null,
      actorId: effectiveActorId,
      now,
      auditAction: 'onboarding_failed',
    });
    return {
      ok: false,
      finalizationStatus: 'failed',
      code: approved.code,
      message: approved.message,
      providerRequests: 0,
      collection: prepared.collection || null,
    };
  }

  const finalMessage = classifyAfterCollection
    ? 'Historical collection queued with automatic AI genre classification.'
    : 'Historical collection queued.';
  await persistFinalizationState(account._id, {
    status: 'completed',
    code: 'historical_authorized',
    message: finalMessage,
    historicalCollectionId: approved.collection.id,
    onboardingStage: 'initial_collection_pending',
    actorId: effectiveActorId,
    now,
    auditAction: 'onboarding_finalized',
  });
  return {
    ok: true,
    providerRequests: 0,
    finalizationStatus: 'completed',
    code: 'historical_authorized',
    message: finalMessage,
    collection: approved.collection,
  };
}

/**
 * Reconciles verified accounts whose automatic onboarding finalization was interrupted before completing.
 * Zero provider requests. Bounded per tick.
 */
async function reconcileIncompleteAutoOnboarding(options = {}) {
  const limit = Math.min(20, Math.max(1, Number(options.limit) || 10));
  const pendingAccounts = await UgcCreatorAccount.find({
    platform: 'instagram',
    status: 'active',
    deletionStatus: null,
    identityStatus: 'verified',
    platformAccountId: { $type: 'string', $ne: '' },
    'autoOnboarding.enabled': true,
    onboardingStage: { $nin: ['paused', 'archived'] },
    $or: [
      { 'autoOnboarding.finalizationStatus': { $in: ['pending', 'failed'] } },
      {
        'autoOnboarding.finalizationStatus': 'blocked',
        'autoOnboarding.finalizationCode': LEGACY_MISSING_COUNT,
        'verification.publicAccessibility': 'public',
      },
    ],
  })
    .sort({ updatedAt: 1 })
    .limit(limit)
    .select('_id')
    .lean();

  const results = [];
  for (const row of pendingAccounts) {
    try {
      const outcome = await finalizeAutomaticOnboarding(row._id, {
        env: options.env || process.env,
        now: options.now,
        reconcile: true,
      });
      results.push({ accountId: String(row._id), ok: outcome.ok === true, code: outcome.code || null, finalizationStatus: outcome.finalizationStatus || null });
    } catch (err) {
      results.push({ accountId: String(row._id), ok: false, code: (err && err.code) || 'reconcile_failed' });
    }
  }
  return { ok: true, processed: results.length, providerRequests: 0, results };
}

module.exports = {
  finalizeAutomaticOnboarding,
  reconcileIncompleteAutoOnboarding,
};
