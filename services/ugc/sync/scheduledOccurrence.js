'use strict';

const crypto = require('crypto');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcOperationRequest = require('../../../models/UgcOperationRequest');
const UgcOperationalAuthorization = require('../../../models/UgcOperationalAuthorization');
const UgcSyncPolicy = require('../../../models/UgcSyncPolicy');
const UgcSynchronization = require('../../../models/UgcSynchronization');
const { ACTIVE_SYNC_STATUSES } = require('../../../models/UgcSynchronization');
const { consumeOperationalAuthorization } = require('../execution/operationalAuthorization');
const { evaluateFinancialReadiness } = require('../execution/financialLimits');
const { exposureDecision, recordOperationBinding, unresolvedRows } = require('../execution/operationBinding');
const { authorizePolicy, loadEligibleAccount } = require('./policy');
const { PROPOSED_INTERVAL_MS, evaluateScheduleEligibility } = require('./scheduleEligibility');
const { MIN_SPACING_MS, activeWindow, nextWindowOpen, expectedIntervalMs, windowOccurrenceKey } = require('./cadence');
const { recentFullSyncs } = require('./collectionGuard');

const PER_SYNC_USD = 0.5;
const GLOBAL_DAY_USD = 0.5;
const PILOT_DAY_USD = 1;

function dayLimits(authorization) {
  const accountCap = Number(authorization && authorization.dailyAccountCapUsd);
  const providerAllowance = Number(authorization && authorization.dailyProviderAllowanceUsd);
  const pilot = Boolean(authorization)
    && authorization.cadence === 'twice_daily_ist'
    && accountCap === PILOT_DAY_USD
    && providerAllowance === PILOT_DAY_USD;
  return {
    maxOperationUsd: PER_SYNC_USD,
    maxAccountDayUsd: pilot ? PILOT_DAY_USD : GLOBAL_DAY_USD,
    maxProviderDayUsd: pilot ? PILOT_DAY_USD : GLOBAL_DAY_USD,
  };
}

function failure(code, message) {
  return { ok: false, code, message, providerRequests: 0, created: false };
}

function occurrenceKey(authorization) {
  const slot = Number(authorization.maxProfileExecutions) - Number(authorization.remainingProfile) + 1;
  return `scheduled:${authorization.authorizationKey}:${slot}`;
}

async function finishBinding(authorization, request, synchronization, now) {
  const profile = await consumeOperationalAuthorization({
    authorizationKey: authorization.authorizationKey,
    operation: 'profile',
    idempotencyKey: `${request.requestKey}:profile`,
    actorId: request.actorId,
    now,
  });
  if (!profile.ok && profile.code !== 'authorization_closed') return profile;
  const content = await consumeOperationalAuthorization({
    authorizationKey: authorization.authorizationKey,
    operation: 'content',
    idempotencyKey: `${request.requestKey}:content`,
    actorId: request.actorId,
    now,
  });
  if (!content.ok && content.code !== 'authorization_closed') return content;
  return recordOperationBinding(authorization._id, {
    operationRequestId: request._id,
    synchronizationId: synchronization._id,
    requestKey: request.requestKey,
    actorId: request.actorId,
    scope: 'full',
    boundAt: now,
  });
}

async function reserveOne(policy, input, now) {
  const eligible = await loadEligibleAccount(policy.accountId);
  if (!eligible.ok) return { ...eligible, providerRequests: 0, created: false };
  if (eligible.account.platform !== 'instagram') return failure('youtube_operational_restricted', 'YouTube synchronization is not authorized.');
  const authorization = await UgcOperationalAuthorization.findOne({
    accountId: policy.accountId,
    status: 'active',
    scope: 'recurring',
    platform: 'instagram',
  }).lean();
  if (!authorization) {
    const closed = await UgcOperationalAuthorization.findOne({
      accountId: policy.accountId,
      scope: 'recurring',
      platform: 'instagram',
      status: { $in: ['revoked', 'expired', 'consumed'] },
    }).sort({ updatedAt: -1 }).lean();
    if (closed && closed.status === 'revoked') return failure('authorization_revoked', 'The recurring authorization was revoked.');
    if (closed && closed.status === 'consumed') return failure('authorization_exhausted', 'The recurring authorization has no remaining occurrences.');
    if (closed && (closed.status === 'expired' || new Date(closed.expiresAt).getTime() <= now.getTime())) {
      return failure('authorization_expired', 'The recurring authorization has expired.');
    }
    return failure('recurring_authorization_required', 'An enabled policy does not authorize expenditure.');
  }
  const decision = evaluateScheduleEligibility(policy, authorization, now);
  if (!decision.ok) return failure(decision.code, 'This account is not eligible for a scheduled occurrence.');
  const rows = await unresolvedRows(policy.accountId);
  const exposure = exposureDecision(authorization, rows);
  if (!exposure.ok) return exposure;
  if (authorization.cadence === 'twice_daily_ist') {
    const openWindow = activeWindow(now);
    if (openWindow) {
      const existingKey = windowOccurrenceKey(policy.accountId, authorization.authorizationKey, openWindow.istDate, openWindow.name);
      const existing = await UgcOperationRequest.findOne({ requestKey: existingKey }).lean();
      if (existing) {
        const nextEligibleAt = nextWindowOpen(new Date(openWindow.close.getTime() - 1)).open;
        if (new Date(policy.nextEligibleAt).getTime() <= now.getTime()) await moveEligibility(policy, nextEligibleAt);
        return {
          ok: true,
          duplicate: true,
          created: false,
          providerRequests: 0,
          code: 'duplicate_occurrence',
          requestKey: existingKey,
          synchronizationId: existing.synchronizationId,
          accountId: policy.accountId,
        };
      }
    }
  }
  const active = await UgcSynchronization.findOne({
    accountId: policy.accountId,
    status: { $in: ACTIVE_SYNC_STATUSES },
  }).select('_id').lean();
  if (active) return failure('synchronization_in_progress', 'A synchronization is already active for this account.');
  if (authorization.cadence === 'twice_daily_ist') {
    return reserveTwiceDaily(policy, authorization, eligible, exposure, input, now);
  }
  if (!input.preflight || input.concurrentReservedUsd == null || input.concurrentExecutions == null || !input.expectedAccountId) {
    return failure('preflight_failed', 'Trusted financial evidence was not available.');
  }
  const financial = evaluateFinancialReadiness({
    preflight: input.preflight,
    expectedAccountId: input.expectedAccountId,
    requestedUsd: PER_SYNC_USD,
    unresolvedExposureUsd: exposure.amountUsd,
    concurrentReservedUsd: input.concurrentReservedUsd,
    creditReservedUsd: input.creditReservedUsd,
    concurrentExecutions: input.concurrentExecutions,
    limits: {
      maxOperationUsd: PER_SYNC_USD,
      maxAccountDayUsd: PER_SYNC_USD,
      maxProviderDayUsd: PER_SYNC_USD,
    },
  });
  if (!financial.ok) return { ...financial, created: false };
  const requestKey = occurrenceKey(authorization);
  const existing = await UgcOperationRequest.findOne({ requestKey }).lean();
  if (existing) {
    return {
      ok: true,
      duplicate: true,
      created: false,
      providerRequests: 0,
      requestKey,
      synchronizationId: existing.synchronizationId,
      accountId: policy.accountId,
    };
  }
  const interval = Math.max(Number(authorization.intervalMs) || 0, Number(policy.profileIntervalMs) || 0, Number(policy.contentIntervalMs) || 0, PROPOSED_INTERVAL_MS);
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
        nextEligibleAt: new Date(now.getTime() + interval),
      },
    },
    { new: true }
  ).lean();
  if (!claimed) return failure('duplicate_occurrence', 'Another scheduler invocation reserved this occurrence.');
  let synchronization = null;
  try {
    synchronization = await UgcSynchronization.create({
      accountId: eligible.account._id,
      creatorId: eligible.account.creatorId,
      platform: 'instagram',
      intent: 'scheduled',
      scope: 'full',
      status: 'pending',
      startedAt: now,
      claimExpiresAt: new Date(0),
    });
    const request = await UgcOperationRequest.create({
      requestKey,
      accountId: eligible.account._id,
      operation: 'synchronize',
      actorId: authorization.issuedBy,
      synchronizationId: synchronization._id,
      status: 'accepted',
    });
    const bound = await finishBinding(authorization, request, synchronization, now);
    if (!bound.ok) {
      await UgcSynchronization.updateOne(
        { _id: synchronization._id, status: 'pending', executionIds: { $size: 0 } },
        { $set: { status: 'cancelled', completedAt: now, error: { code: bound.code, message: 'The scheduled occurrence was not bound.' } } }
      );
      await UgcOperationRequest.updateOne({ _id: request._id }, { $set: { status: 'cancelled' } });
      await UgcSyncPolicy.updateOne({ _id: policy._id }, { $set: { nextEligibleAt: policy.nextEligibleAt, claimExpiresAt: new Date(0) } });
      return { ...bound, created: false };
    }
    return {
      ok: true,
      created: true,
      duplicate: false,
      providerRequests: 0,
      requestKey,
      synchronizationId: synchronization._id,
      accountId: policy.accountId,
      nextEligibleAt: claimed.nextEligibleAt,
    };
  } catch (err) {
    if (!synchronization) {
      await UgcSyncPolicy.updateOne({ _id: policy._id }, { $set: { nextEligibleAt: policy.nextEligibleAt, claimExpiresAt: new Date(0) } });
    }
    return failure('duplicate_occurrence', 'The scheduled occurrence was not created.');
  }
}

async function moveEligibility(policy, nextEligibleAt) {
  return UgcSyncPolicy.findOneAndUpdate(
    { _id: policy._id, nextEligibleAt: policy.nextEligibleAt },
    { $set: { nextEligibleAt } },
    { new: true }
  ).lean();
}

async function reserveTwiceDaily(policy, authorization, eligible, exposure, input, now) {
  if (!input.preflight || input.concurrentReservedUsd == null || input.concurrentExecutions == null || !input.expectedAccountId) {
    return failure('preflight_failed', 'Trusted financial evidence was not available.');
  }
  const openWindow = activeWindow(now);
  if (openWindow) {
    const existingKey = windowOccurrenceKey(policy.accountId, authorization.authorizationKey, openWindow.istDate, openWindow.name);
    const existing = await UgcOperationRequest.findOne({ requestKey: existingKey }).lean();
    if (existing) {
      const nextEligibleAt = nextWindowOpen(new Date(openWindow.close.getTime() - 1)).open;
      if (new Date(policy.nextEligibleAt).getTime() <= now.getTime()) await moveEligibility(policy, nextEligibleAt);
      return {
        ok: true,
        duplicate: true,
        created: false,
        providerRequests: 0,
        code: 'duplicate_occurrence',
        requestKey: existingKey,
        synchronizationId: existing.synchronizationId,
        accountId: policy.accountId,
      };
    }
  }
  const starts = await recentFullSyncs(policy.accountId);
  const { evaluateScheduledWindow } = require('./cadence');
  const decision = evaluateScheduledWindow({
    now,
    starts,
    accountId: policy.accountId,
    authorizationKey: authorization.authorizationKey,
  });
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
  if (decision.action === 'block') return failure(decision.code, decision.message);
  const existing = await UgcOperationRequest.findOne({ requestKey: decision.key }).lean();
  if (existing) {
    if (new Date(policy.nextEligibleAt).getTime() <= now.getTime()) await moveEligibility(policy, decision.nextEligibleAt);
    return {
      ok: true,
      duplicate: true,
      created: false,
      providerRequests: 0,
      code: 'duplicate_occurrence',
      requestKey: decision.key,
      synchronizationId: existing.synchronizationId,
      accountId: policy.accountId,
    };
  }
  const financial = evaluateFinancialReadiness({
    preflight: input.preflight,
    expectedAccountId: input.expectedAccountId,
    requestedUsd: PER_SYNC_USD,
    unresolvedExposureUsd: exposure.amountUsd,
    concurrentReservedUsd: input.concurrentReservedUsd,
    creditReservedUsd: input.creditReservedUsd,
    concurrentExecutions: input.concurrentExecutions,
    limits: dayLimits(authorization),
  });
  if (!financial.ok) {
    if (financial.code === 'daily_cap') {
      return failure('budget_blocked', 'The daily exposure cap blocks this collection. The twice-daily cadence was not changed.');
    }
    return { ...financial, created: false };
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
    synchronization = await UgcSynchronization.create({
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
    });
    const request = await UgcOperationRequest.create({
      requestKey: decision.key,
      accountId: eligible.account._id,
      operation: 'synchronize',
      actorId: authorization.issuedBy,
      synchronizationId: synchronization._id,
      status: 'accepted',
    });
    const bound = await finishBinding(authorization, request, synchronization, now);
    if (!bound.ok) {
      await UgcSynchronization.updateOne(
        { _id: synchronization._id, status: 'pending', executionIds: { $size: 0 } },
        { $set: { status: 'cancelled', completedAt: now, error: { code: bound.code, message: 'The scheduled occurrence was not bound.' } } }
      );
      await UgcOperationRequest.updateOne({ _id: request._id }, { $set: { status: 'cancelled' } });
      await UgcSyncPolicy.updateOne({ _id: policy._id }, { $set: { nextEligibleAt: policy.nextEligibleAt, claimExpiresAt: new Date(0) } });
      return { ...bound, created: false };
    }
    return {
      ok: true,
      created: true,
      duplicate: false,
      providerRequests: 0,
      code: decision.action === 'defer' ? 'spacing_deferred' : 'scheduled',
      requestKey: decision.key,
      synchronizationId: synchronization._id,
      accountId: policy.accountId,
      nextEligibleAt: claimed.nextEligibleAt,
      notBefore: decision.notBefore,
    };
  } catch (err) {
    if (!synchronization) {
      await UgcSyncPolicy.updateOne({ _id: policy._id }, { $set: { nextEligibleAt: policy.nextEligibleAt, claimExpiresAt: new Date(0) } });
    }
    return failure('duplicate_occurrence', 'The scheduled occurrence was not created.');
  }
}

async function reserveDueOccurrences(input = {}) {
  const now = input.now instanceof Date ? input.now : new Date();
  const batchSize = Number.isInteger(input.batchSize) && input.batchSize > 0 ? Math.min(input.batchSize, 5) : 5;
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

async function updateAutomaticSchedule(accountId, patch = {}, actorId) {
  if (patch && (patch.budget || patch.authorization || patch.spendingLimit || patch.preflight)) {
    return failure('ignored_client_budget', 'Schedule controls do not accept financial evidence from the browser.');
  }
  const eligible = await loadEligibleAccount(accountId);
  if (!eligible.ok) return { ...eligible, providerRequests: 0 };
  if (eligible.account.platform !== 'instagram') return failure('youtube_operational_restricted', 'YouTube automatic synchronization is not available.');
  const requestedCadence = patch.cadence == null ? null : String(patch.cadence);
  let profileIntervalMs = patch.profileIntervalMs == null ? PROPOSED_INTERVAL_MS : Number(patch.profileIntervalMs);
  let contentIntervalMs = patch.contentIntervalMs == null ? PROPOSED_INTERVAL_MS : Number(patch.contentIntervalMs);
  let cadence = undefined;
  if (requestedCadence === 'twice_daily_ist') {
    const activeAuthorization = await UgcOperationalAuthorization.findOne({ accountId, scope: 'recurring', status: 'active' }).lean();
    if (activeAuthorization && activeAuthorization.cadence !== 'twice_daily_ist') {
      return failure('schedule_outside_authorization', 'An existing authorization was not changed to twice daily.');
    }
    profileIntervalMs = MIN_SPACING_MS;
    contentIntervalMs = MIN_SPACING_MS;
    cadence = 'twice_daily_ist';
  } else if (requestedCadence === 'manual_only') {
    cadence = 'manual_only';
    profileIntervalMs = PROPOSED_INTERVAL_MS;
    contentIntervalMs = PROPOSED_INTERVAL_MS;
  } else if (requestedCadence) {
    const interval = expectedIntervalMs(requestedCadence);
    if (!interval || interval < PROPOSED_INTERVAL_MS) {
      return failure('schedule_outside_authorization', 'That collection cadence is not available.');
    }
    profileIntervalMs = interval;
    contentIntervalMs = interval;
    cadence = requestedCadence;
  }
  if (!Number.isFinite(profileIntervalMs) || profileIntervalMs < (cadence === 'twice_daily_ist' ? MIN_SPACING_MS : PROPOSED_INTERVAL_MS)
    || !Number.isFinite(contentIntervalMs) || contentIntervalMs < (cadence === 'twice_daily_ist' ? MIN_SPACING_MS : PROPOSED_INTERVAL_MS)) {
    return failure('schedule_outside_authorization', 'The collection interval cannot be shorter than the authorized cadence.');
  }
  if (patch.maxContentItems != null && (!Number.isInteger(patch.maxContentItems) || patch.maxContentItems < 1 || patch.maxContentItems > 5)) {
    return failure('budget_restriction', 'A scheduled collection cannot exceed five content items.');
  }
  const enabled = requestedCadence === 'manual_only' ? false : patch.enabled === true;
  const clock = new Date();
  let nextEligibleAt = enabled ? clock : null;
  if (enabled && cadence === 'twice_daily_ist') {
    const open = activeWindow(clock);
    nextEligibleAt = open ? open.open : nextWindowOpen(clock).open;
  }
  const saved = await authorizePolicy(accountId, {
    enabled,
    profileIntervalMs,
    contentIntervalMs,
    cooldownMs: Math.max(profileIntervalMs, contentIntervalMs),
    maxContentItems: patch.maxContentItems == null ? 5 : patch.maxContentItems,
    nextEligibleAt,
    cadence,
    now: () => clock,
  });
  if (!saved.ok) return saved;
  const paused = patch.paused === true;
  const policy = await UgcSyncPolicy.findOneAndUpdate(
    { accountId },
    { $set: { paused, pauseReason: paused ? 'paused_by_administrator' : null } },
    { new: true }
  ).lean();
  const authorization = await UgcOperationalAuthorization.findOne({ accountId, scope: 'recurring', status: 'active' }).lean();
  return {
    ok: true,
    providerRequests: 0,
    executionAvailable: false,
    actorId: actorId || null,
    policy,
    recurringAuthorization: Boolean(authorization),
    message: authorization
      ? 'The policy was saved. Provider execution still requires the scheduler gate and a bound occurrence.'
      : 'The policy was saved. An enabled policy does not authorize expenditure.',
  };
}

module.exports = {
  PER_SYNC_USD,
  occurrenceKey,
  reserveDueOccurrences,
  updateAutomaticSchedule,
};
