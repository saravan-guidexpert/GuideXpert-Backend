'use strict';

const UgcOperationalAuthorization = require('../../../models/UgcOperationalAuthorization');
const UgcOperatorGrant = require('../../../models/UgcOperatorGrant');
const { exposureDecision, unresolvedRows } = require('./operationBinding');
const { PRIMARY_ACTOR } = require('../providers/instagram/adapter');
const { PROPOSED_INTERVAL_MS } = require('../sync/scheduleEligibility');
const { expectedIntervalMs, MIN_SPACING_MS } = require('../sync/cadence');

const CLOSED_KEYS = new Set([
  'phase-6b5-instagram-operational',
  'phase-1f2-instagram-retry',
]);

function failure(code, message) {
  return { ok: false, code, message, writes: false };
}

function sameMoney(left, right) {
  return Math.abs(Number(left) - Number(right)) < 1e-9;
}

function historicalExposure(spec) {
  if (!spec.historicalExposure) return { ok: true, value: undefined };
  const ids = Array.isArray(spec.historicalExposure.executionIds) ? spec.historicalExposure.executionIds.map(String) : [];
  if (ids.length === 0 || ids.some((id) => !/^[a-f0-9]{24}$/i.test(id)) || new Set(ids).size !== ids.length) {
    return failure('invalid_authorization', 'Historical exposure must name the approved executions.');
  }
  const amountUsd = Number(spec.historicalExposure.amountUsd);
  if (!Number.isFinite(amountUsd) || amountUsd <= 0 || amountUsd > 1) {
    return failure('invalid_authorization', 'The approved historical exposure amount is not valid.');
  }
  if (!sameMoney(spec.profileCapUsd, 0.1) || !sameMoney(spec.contentCapUsd, 0.4) || !sameMoney(spec.maxExposureUsd, 0.5)) {
    return failure('invalid_authorization', 'The approved charge caps do not match the synchronization limits.');
  }
  return {
    ok: true,
    value: {
      executionIds: ids,
      amountUsd: Number(amountUsd.toFixed(6)),
    },
  };
}

function closedKey(key) {
  return CLOSED_KEYS.has(key) || key.startsWith('phase-1f2-') || key.startsWith('phase-6b5-');
}

function validSpec(spec, now) {
  if (!spec || typeof spec.authorizationKey !== 'string' || spec.authorizationKey.length < 8) return false;
  if (closedKey(spec.authorizationKey)) return false;
  if (spec.platform !== 'instagram' || spec.provider !== PRIMARY_ACTOR) return false;
  if (!Array.isArray(spec.operations) || spec.operations.length === 0) return false;
  if (!Number.isInteger(spec.maxContentItems) || spec.maxContentItems < 1 || spec.maxContentItems > 5) return false;
  if (!Number.isInteger(spec.maxProfileExecutions) || spec.maxProfileExecutions < 0 || spec.maxProfileExecutions > 20) return false;
  if (!Number.isInteger(spec.maxContentExecutions) || spec.maxContentExecutions < 0 || spec.maxContentExecutions > 20) return false;
  if (!Number.isFinite(spec.maxExposureUsd) || spec.maxExposureUsd <= 0 || spec.maxExposureUsd > 1) return false;
  if (!(spec.expiresAt instanceof Date) || spec.expiresAt.getTime() <= now.getTime()) return false;
  if (spec.scope !== 'single_use' && spec.scope !== 'recurring') return false;
  if (spec.scope === 'recurring') {
    if (spec.cadence === 'twice_daily_ist') {
      if (spec.intervalMs !== MIN_SPACING_MS || spec.continuationApproved !== false) return false;
    } else if (spec.cadence) {
      const interval = expectedIntervalMs(spec.cadence);
      if (interval == null || interval < PROPOSED_INTERVAL_MS || spec.intervalMs !== interval) return false;
    } else if (!Number.isFinite(spec.intervalMs) || spec.intervalMs < PROPOSED_INTERVAL_MS) return false;
  }
  if (spec.scope === 'single_use' && (spec.maxProfileExecutions > 1 || spec.maxContentExecutions > 1)) return false;
  if (spec.maxOccurrences != null) {
    if (spec.scope !== 'recurring' || !Number.isInteger(spec.maxOccurrences) || spec.maxOccurrences < 1 || spec.maxOccurrences > 20) return false;
    if (spec.maxProfileExecutions !== spec.maxOccurrences || spec.maxContentExecutions !== spec.maxOccurrences) return false;
  }
  if (spec.cumulativeExposureUsd != null) {
    if (spec.scope !== 'recurring' || !Number.isFinite(spec.cumulativeExposureUsd) || spec.cumulativeExposureUsd <= 0 || spec.cumulativeExposureUsd > 10) return false;
    const occurrences = spec.maxOccurrences || spec.maxProfileExecutions;
    if (Math.abs(spec.cumulativeExposureUsd - Number((occurrences * spec.maxExposureUsd).toFixed(6))) > 1e-9) return false;
  }
  if (spec.startsAt != null && (!(spec.startsAt instanceof Date) || spec.startsAt.getTime() >= spec.expiresAt.getTime())) return false;
  if (spec.dailyAccountCapUsd != null || spec.dailyProviderAllowanceUsd != null) {
    if (spec.cadence !== 'twice_daily_ist' || spec.dailyAccountCapUsd !== 1 || spec.dailyProviderAllowanceUsd !== 1) return false;
  }
  return true;
}

async function issueOperationalAuthorization(spec, actorId, now = new Date()) {
  if (!spec || closedKey(spec.authorizationKey || '')) {
    return failure('closed_authorization_permanent', 'A consumed historical authorization cannot be reopened.');
  }
  if (spec.platform === 'youtube') return failure('youtube_operational_restricted', 'YouTube synchronization is not authorized.');
  if (!actorId) return failure('unauthorized', 'An issuing administrator is required.');
  if (!validSpec(spec, now)) return failure('invalid_authorization', 'The authorization scope is not valid.');
  const exposure = historicalExposure(spec);
  if (!exposure.ok) return exposure;
  const existing = await UgcOperationalAuthorization.findOne({ authorizationKey: spec.authorizationKey }).lean();
  if (existing) {
    return {
      ok: false,
      code: existing.status === 'active' ? 'authorization_exists' : 'authorization_closed',
      message: 'An existing authorization was not reopened.',
      authorization: existing,
      writes: false,
    };
  }
  const created = await UgcOperationalAuthorization.create({
    authorizationKey: spec.authorizationKey,
    accountId: spec.accountId,
    provider: spec.provider,
    platform: spec.platform,
    operations: spec.operations,
    maxContentItems: spec.maxContentItems,
    maxProfileExecutions: spec.maxProfileExecutions,
    maxContentExecutions: spec.maxContentExecutions,
    maxExposureUsd: spec.maxExposureUsd,
    profileCapUsd: spec.profileCapUsd,
    contentCapUsd: spec.contentCapUsd,
    maxOccurrences: spec.maxOccurrences,
    cumulativeExposureUsd: spec.cumulativeExposureUsd,
    startsAt: spec.startsAt,
    historicalExposure: exposure.value,
    expiresAt: spec.expiresAt,
    scope: spec.scope,
    intervalMs: spec.intervalMs,
    cadence: spec.cadence || null,
    continuationApproved: spec.continuationApproved === false ? false : undefined,
    dailyAccountCapUsd: spec.dailyAccountCapUsd,
    dailyProviderAllowanceUsd: spec.dailyProviderAllowanceUsd,
    remainingProfile: spec.maxProfileExecutions,
    remainingContent: spec.maxContentExecutions,
    issuedBy: actorId,
    status: 'active',
    audit: [{ action: 'issued', actorId, at: now, note: spec.scope }],
  });
  return { ok: true, authorization: created.toObject(), writes: true };
}

async function consumeOperationalAuthorization(input = {}) {
  const now = input.now instanceof Date ? input.now : new Date();
  const field = input.operation === 'profile' ? 'remainingProfile' : input.operation === 'content' ? 'remainingContent' : null;
  if (!field || typeof input.idempotencyKey !== 'string' || input.idempotencyKey === '') {
    return failure('invalid_authorization', 'The consumption request is not valid.');
  }
  const current = await UgcOperationalAuthorization.findOne({ authorizationKey: input.authorizationKey }).lean();
  if (!current) return failure('authorization_missing', 'The authorization does not exist.');
  if (current.status !== 'active') return failure('authorization_closed', 'A closed authorization cannot be consumed.');
  if (new Date(current.expiresAt).getTime() <= now.getTime()) {
    await UgcOperationalAuthorization.updateOne(
      { _id: current._id, status: 'active' },
      { $set: { status: 'expired', closeReason: 'expired' }, $push: { audit: { action: 'expired', actorId: input.actorId || null, at: now, note: '' } } }
    );
    return failure('authorization_expired', 'The authorization has expired.');
  }
  const updated = await UgcOperationalAuthorization.findOneAndUpdate(
    { _id: current._id, status: 'active', [field]: { $gte: 1 } },
    {
      $inc: { [field]: -1 },
      $push: {
        consumed: {
          operation: input.operation,
          idempotencyKey: input.idempotencyKey,
          executionId: null,
          stage: 'accepted',
          at: now,
        },
        audit: { action: 'consumed', actorId: input.actorId || null, at: now, note: input.operation },
      },
    },
    { new: true }
  ).lean();
  if (!updated) return failure('authorization_exhausted', 'That authorization has no remaining use.');
  if (updated.remainingProfile === 0 && updated.remainingContent === 0) {
    await UgcOperationalAuthorization.updateOne(
      { _id: updated._id, status: 'active' },
      { $set: { status: 'consumed', closeReason: 'completed' } }
    );
    updated.status = 'consumed';
  }
  return { ok: true, authorization: updated };
}

function buildBoundedAuthorization(input, now) {
  if (!input || typeof input.authorizationKey !== 'string' || !input.accountId) return null;
  return {
    authorizationKey: input.authorizationKey,
    accountId: input.accountId,
    provider: input.provider,
    platform: input.platform,
    operations: input.operations,
    maxContentItems: input.maxContentItems,
    maxProfileExecutions: input.maxProfileExecutions,
    maxContentExecutions: input.maxContentExecutions,
    maxExposureUsd: input.maxExposureUsd,
    profileCapUsd: input.profileCapUsd,
    contentCapUsd: input.contentCapUsd,
    historicalExposure: input.historicalExposure ? {
      executionIds: input.historicalExposure.executionIds,
      amountUsd: input.historicalExposure.amountUsd,
    } : undefined,
    expiresAt: input.expiresAt instanceof Date ? input.expiresAt : new Date(now.getTime() + Number(input.expiresInMs || 0)),
    scope: input.scope,
    intervalMs: input.intervalMs,
    cadence: input.cadence,
    continuationApproved: input.continuationApproved,
    maxOccurrences: input.maxOccurrences,
    cumulativeExposureUsd: input.cumulativeExposureUsd,
    startsAt: input.startsAt instanceof Date ? input.startsAt : undefined,
    dailyAccountCapUsd: input.dailyAccountCapUsd,
    dailyProviderAllowanceUsd: input.dailyProviderAllowanceUsd,
  };
}

async function issueBoundedAuthorization(input, actorId, now = new Date()) {
  const spec = buildBoundedAuthorization(input, now);
  if (!spec || !actorId) return failure('invalid_authorization', 'The authorization scope is not valid.');
  const grant = await UgcOperatorGrant.findOne({ adminId: actorId }).lean();
  if (!grant || !Array.isArray(grant.permissions) || !grant.permissions.includes('request_synchronization')) {
    return failure('operational_permission_required', 'The issuing administrator does not hold synchronization permission.');
  }
  const decision = exposureDecision(spec, await unresolvedRows(spec.accountId));
  if (!decision.ok) return decision;
  const nothingUnresolved = decision.accepted !== true && decision.amountUsd === 0 && Array.isArray(decision.executionIds) && decision.executionIds.length === 0;
  if (decision.accepted !== true && !nothingUnresolved) {
    return failure('exposure_unapproved', 'The authorization does not accept the unresolved historical exposure.');
  }
  return issueOperationalAuthorization(spec, actorId, now);
}

async function revokeOperationalAuthorization(authorizationKey, actorId, now = new Date()) {
  const updated = await UgcOperationalAuthorization.findOneAndUpdate(
    { authorizationKey, status: 'active' },
    {
      $set: { status: 'revoked', closeReason: 'revoked' },
      $push: { audit: { action: 'revoked', actorId: actorId || null, at: now, note: '' } },
    },
    { new: true }
  ).lean();
  if (!updated) return failure('authorization_closed', 'Only an active authorization can be revoked.');
  return { ok: true, authorization: updated };
}

module.exports = {
  CLOSED_KEYS,
  buildBoundedAuthorization,
  issueOperationalAuthorization,
  issueBoundedAuthorization,
  consumeOperationalAuthorization,
  revokeOperationalAuthorization,
};
