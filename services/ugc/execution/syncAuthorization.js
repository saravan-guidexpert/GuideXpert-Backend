'use strict';

const UgcBudgetDay = require('../../../models/UgcBudgetDay');
const UgcProviderExecution = require('../../../models/UgcProviderExecution');
const UgcRetryAuthorization = require('../../../models/UgcRetryAuthorization');
const UgcSyncAuthorization = require('../../../models/UgcSyncAuthorization');
const { PRIMARY_ACTOR } = require('../providers/instagram/adapter');
const { CLOSED_AUTHORIZATION_KEY } = require('./instagramReconciliation');
const { verifyProviderPreflight } = require('./providerPreflight');

const HISTORICAL_IDEMPOTENCY_KEYS = new Set([
  'validation-instagram-profile',
  'validation-instagram-content',
  'phase-1f2-instagram-profile',
  'phase-1f2-instagram-content',
]);

const PHASE_6B5 = Object.freeze({
  authorizationKey: 'phase-6b5-instagram-operational',
  kind: 'new_synchronization',
  accountId: '6b0d9c7f6485dc04190f76c8',
  creatorId: '6b0d9c7f6485dc04190f76c6',
  platformAccountId: '44314487500',
  handle: '___venkat.__.32',
  profileUrl: 'https://www.instagram.com/___venkat.__.32/',
  provider: PRIMARY_ACTOR,
  profileCapUsd: 0.1,
  contentCapUsd: 0.4,
  newCapUsd: 0.5,
  priorExposureUsd: 0.5,
  combinedCeilingUsd: 1,
  exposureExecutionIds: ['6b0d9c7f6485dc04190f76d1', '6b0d9c7f6485dc04190f76d5'],
  resultsLimit: 5,
  fallbackProvider: false,
  automaticResubmission: false,
  ownerAcceptance: 'historical_exposure_retained',
});

function failure(code, message) {
  return { ok: false, code, message, writes: false };
}

function money(value) {
  return Number(Number(value).toFixed(6));
}

function sameMoney(left, right) {
  return Math.abs(Number(left) - Number(right)) < 1e-9;
}

function capFor(operation) {
  if (operation === 'instagram_profile') return PHASE_6B5.profileCapUsd;
  if (operation === 'instagram_content') return PHASE_6B5.contentCapUsd;
  return null;
}

async function unresolvedRows(accountId) {
  return UgcProviderExecution.find({
    accountId,
    provider: PRIMARY_ACTOR,
    status: { $in: ['failed', 'cancelled'] },
    chargeState: 'unknown',
    budgetStatus: { $in: ['reserved', 'unsettled'] },
    actualUsd: null,
    providerRunId: null,
  }).select('_id operation reservedUsd').lean();
}

function exposureMatches(rows, spec) {
  const expected = [...spec.exposureExecutionIds].map(String).sort();
  const actual = rows.map((row) => String(row._id)).sort();
  if (expected.join(',') !== actual.join(',')) return false;
  const reserved = money(rows.reduce((sum, row) => sum + Number(row.reservedUsd || 0), 0));
  return sameMoney(reserved, spec.priorExposureUsd);
}

async function committedBesidesExposure(dayKey, exposureIds, exposureUsd) {
  const day = await UgcBudgetDay.findOne({ dayKey, provider: PRIMARY_ACTOR }).lean();
  if (!day) return 0;
  const exposure = new Set(exposureIds.map(String));
  const heldOnDay = (day.executionIds || []).some((id) => exposure.has(String(id)));
  const reserved = Number(day.reservedUsd || 0) + Number(day.settledUsd || 0);
  return money(heldOnDay ? reserved - exposureUsd : reserved);
}

function specIsPrepared(spec) {
  if (!spec || spec.kind !== 'new_synchronization') return false;
  if (typeof spec.authorizationKey !== 'string' || spec.authorizationKey === '' || spec.authorizationKey === CLOSED_AUTHORIZATION_KEY) return false;
  if (spec.authorizationKey.startsWith('phase-1f2-')) return false;
  if (spec.provider !== PRIMARY_ACTOR) return false;
  if (!sameMoney(spec.profileCapUsd, 0.1) || !sameMoney(spec.contentCapUsd, 0.4) || !sameMoney(spec.newCapUsd, 0.5)) return false;
  if (!sameMoney(spec.priorExposureUsd + spec.newCapUsd, spec.combinedCeilingUsd)) return false;
  if (!Array.isArray(spec.exposureExecutionIds) || spec.exposureExecutionIds.length !== 2) return false;
  return true;
}

async function assertFinancialPermission(spec, preflight, requestedUsd, dayKey) {
  const verified = verifyProviderPreflight(preflight);
  if (!verified.ok) return failure('preflight_failed', 'The provider preflight did not establish a free-plan execution.');
  const rows = await unresolvedRows(spec.accountId);
  if (!exposureMatches(rows, spec)) return failure('exposure_mismatch', 'The unresolved historical exposure does not match this authorization.');
  const committed = await committedBesidesExposure(dayKey, spec.exposureExecutionIds, spec.priorExposureUsd);
  if (spec.priorExposureUsd + committed + requestedUsd - spec.combinedCeilingUsd > 1e-9) {
    return failure('budget_restriction', 'The unresolved exposure and this charge exceed the authorized ceiling.');
  }
  if (verified.remainingUsd + 1e-9 < spec.combinedCeilingUsd) {
    return failure('budget_restriction', 'Included credit does not cover the unresolved exposure and the new cap.');
  }
  return { ok: true, rows };
}

async function issueSyncAuthorization(spec, preflight, dayKey) {
  if (!specIsPrepared(spec)) return failure('invalid_authorization', 'That synchronization authorization is not a new bounded Instagram scope.');
  const permission = await assertFinancialPermission(spec, preflight, spec.newCapUsd, dayKey);
  if (!permission.ok) return permission;
  const closed = await UgcRetryAuthorization.findOne({ authorizationKey: CLOSED_AUTHORIZATION_KEY }).select('status').lean();
  if (closed && closed.status !== 'closed') return failure('closed_authorization_permanent', 'The previous retry authorization is not closed.');
  await UgcSyncAuthorization.collection.createIndex({ authorizationKey: 1 }, { unique: true, name: 'ugc_sync_authorization_key' });
  const existing = await UgcSyncAuthorization.findOne({ authorizationKey: spec.authorizationKey }).lean();
  if (existing) {
    if (existing.status !== 'active' || String(existing.accountId) !== String(spec.accountId)) {
      return failure('authorization_closed', 'An existing synchronization authorization cannot be reopened.');
    }
    return { ok: true, already: true, authorization: existing, writes: false };
  }
  const created = await UgcSyncAuthorization.create({
    authorizationKey: spec.authorizationKey,
    kind: 'new_synchronization',
    accountId: spec.accountId,
    provider: PRIMARY_ACTOR,
    platformAccountId: spec.platformAccountId,
    profileUrl: spec.profileUrl,
    exposureExecutionIds: spec.exposureExecutionIds,
    priorExposureUsd: spec.priorExposureUsd,
    profileCapUsd: spec.profileCapUsd,
    contentCapUsd: spec.contentCapUsd,
    newCapUsd: spec.newCapUsd,
    combinedCeilingUsd: spec.combinedCeilingUsd,
    remaining: { instagram_profile: 1, instagram_content: 1 },
    status: 'active',
    ownerAcceptance: spec.ownerAcceptance || PHASE_6B5.ownerAcceptance,
  });
  return { ok: true, already: false, authorization: created.toObject(), writes: true };
}

async function consumeSyncAuthorization(input) {
  if (!input || input.authorizationKey === CLOSED_AUTHORIZATION_KEY || String(input.authorizationKey || '').startsWith('phase-1f2-')) {
    return failure('closed_authorization_permanent', 'The previous retry authorization stays closed.');
  }
  if (HISTORICAL_IDEMPOTENCY_KEYS.has(input.idempotencyKey)) {
    return failure('historical_retry_refused', 'A historical failed submission is not a new synchronization.');
  }
  const cap = capFor(input.operation);
  if (cap == null || !sameMoney(input.maxApprovedUsd, cap)) {
    return failure('budget_restriction', 'The approved charge is outside the synchronization scope.');
  }
  if (input.operation === 'instagram_content' && input.resultsLimit !== PHASE_6B5.resultsLimit) {
    return failure('budget_restriction', 'Content retrieval is limited to five items.');
  }
  const spec = {
    ...PHASE_6B5,
    authorizationKey: input.authorizationKey,
    accountId: input.accountId,
  };
  const stored = await UgcSyncAuthorization.findOne({ authorizationKey: input.authorizationKey, kind: 'new_synchronization' }).lean();
  if (!stored || stored.status !== 'active') return failure('authorization_missing', 'No active synchronization authorization exists.');
  if (String(stored.accountId) !== String(input.accountId) || stored.platformAccountId !== input.platformAccountId || stored.profileUrl !== input.profileUrl) {
    return failure('authorization_mismatch', 'The synchronization authorization belongs to another account.');
  }
  spec.exposureExecutionIds = stored.exposureExecutionIds.map(String);
  spec.priorExposureUsd = stored.priorExposureUsd;
  spec.combinedCeilingUsd = stored.combinedCeilingUsd;
  spec.newCapUsd = stored.newCapUsd;
  const permission = await assertFinancialPermission(spec, input.preflight, input.maxApprovedUsd, input.dayKey);
  if (!permission.ok) return permission;
  if (input.operation === 'instagram_content') {
    const profileUse = (stored.consumed || []).find((item) => item.operation === 'instagram_profile' && item.executionId);
    const profile = profileUse
      ? await UgcProviderExecution.findOne({ _id: profileUse.executionId, status: 'succeeded', chargeState: 'known' }).lean()
      : null;
    const profileId = profile && profile.result && profile.result.profile && profile.result.profile.platformAccountId
      ? profile.result.profile.platformAccountId.value
      : null;
    if (!profile || profileId !== stored.platformAccountId) {
      return failure('profile_required', 'Content collection waits for the succeeded profile synchronization.');
    }
  }
  const filter = {
    authorizationKey: input.authorizationKey,
    kind: 'new_synchronization',
    status: 'active',
    accountId: input.accountId,
    [`remaining.${input.operation}`]: 1,
  };
  if (input.operation === 'instagram_content') filter['remaining.instagram_profile'] = 0;
  const updated = await UgcSyncAuthorization.findOneAndUpdate(
    filter,
    {
      $inc: { [`remaining.${input.operation}`]: -1 },
      $push: { consumed: { operation: input.operation, idempotencyKey: input.idempotencyKey, executionId: null, at: new Date() } },
    },
    { new: true }
  ).lean();
  if (!updated) return failure('authorization_exhausted', 'This synchronization authorization has no remaining use.');
  return { ok: true, authorization: updated };
}

async function recordSyncConsumption(authorizationKey, operation, executionId) {
  const updated = await UgcSyncAuthorization.findOneAndUpdate(
    {
      authorizationKey,
      kind: 'new_synchronization',
      consumed: { $elemMatch: { operation, executionId: null } },
    },
    { $set: { 'consumed.$.executionId': executionId } },
    { new: true }
  ).lean();
  if (!updated) return { ok: false, code: 'authorization_missing' };
  if (updated.remaining.instagram_profile === 0 && updated.remaining.instagram_content === 0) {
    const closed = await UgcSyncAuthorization.findOneAndUpdate(
      { _id: updated._id, status: 'active' },
      { $set: { status: 'closed', closeReason: 'completed' } },
      { new: true }
    ).lean();
    return { ok: true, authorization: closed || updated };
  }
  return { ok: true, authorization: updated };
}

async function restoreSyncAuthorization(authorizationKey, operation) {
  await UgcSyncAuthorization.updateOne(
    { authorizationKey, kind: 'new_synchronization', status: 'active', [`remaining.${operation}`]: 0 },
    { $inc: { [`remaining.${operation}`]: 1 }, $pull: { consumed: { operation, executionId: null } } }
  );
  return { ok: true };
}

module.exports = {
  PHASE_6B5,
  HISTORICAL_IDEMPOTENCY_KEYS,
  issueSyncAuthorization,
  consumeSyncAuthorization,
  recordSyncConsumption,
  restoreSyncAuthorization,
};
