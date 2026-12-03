'use strict';

const UgcBudgetDay = require('../../../models/UgcBudgetDay');
const UgcOperationRequest = require('../../../models/UgcOperationRequest');
const UgcOperationalAuthorization = require('../../../models/UgcOperationalAuthorization');
const UgcOperatorGrant = require('../../../models/UgcOperatorGrant');
const UgcProviderExecution = require('../../../models/UgcProviderExecution');
const UgcSynchronization = require('../../../models/UgcSynchronization');
const { ACTIVE_SYNC_STATUSES } = require('../../../models/UgcSynchronization');
const { PRIMARY_ACTOR } = require('../providers/instagram/adapter');
const { verifyProviderPreflight } = require('./providerPreflight');

const STAGE_FOR_SCOPE = {
  full: ['profile', 'content'],
  profile: ['profile'],
  content: ['content'],
};

const OPERATION_SCOPE = {
  synchronize: 'full',
  collect: 'full',
  'refresh-profile': 'profile',
  'refresh-content': 'content',
};

function failure(code, message) {
  return { ok: false, code, message, providerRequests: 0, writes: false };
}

function money(value) {
  return Number(Number(value).toFixed(6));
}

function sameMoney(left, right) {
  return Math.abs(Number(left) - Number(right)) < 1e-9;
}

function stageKind(operation) {
  if (operation === 'instagram_profile' || operation === 'profile') return 'profile';
  if (operation === 'instagram_content' || operation === 'content') return 'content';
  return null;
}

async function unresolvedRows(accountId) {
  return UgcProviderExecution.find({
    accountId,
    status: { $in: ['failed', 'cancelled', 'timed_out', 'ambiguous_submission'] },
    chargeState: 'unknown',
    actualUsd: null,
    budgetStatus: { $in: ['reserved', 'unsettled'] },
  }).select('_id reservedUsd provider').lean();
}

function exposureDecision(authorization, rows) {
  const stored = authorization && authorization.historicalExposure;
  const storedIds = stored && Array.isArray(stored.executionIds) ? stored.executionIds.map(String).sort() : [];
  const actualIds = rows.map((row) => String(row._id)).sort();
  const reserved = money(rows.reduce((sum, row) => sum + Number(row.reservedUsd || 0), 0));
  if (rows.length === 0) {
    if (storedIds.length > 0) return failure('exposure_changed', 'The approved historical exposure is no longer the unresolved exposure.');
    return { ok: true, accepted: false, executionIds: [], amountUsd: 0 };
  }
  if (storedIds.length === 0 || !Number.isFinite(Number(stored.amountUsd))) {
    return failure('exposure_unapproved', 'The authorization does not accept the unresolved historical exposure.');
  }
  if (storedIds.join(',') !== actualIds.join(',') || !sameMoney(stored.amountUsd, reserved)) {
    return failure('exposure_changed', 'The unresolved exposure no longer matches the approved executions.');
  }
  if (!sameMoney(authorization.profileCapUsd, 0.1) || !sameMoney(authorization.contentCapUsd, 0.4) || !sameMoney(authorization.maxExposureUsd, 0.5)) {
    return failure('budget_restriction', 'The approved charge caps do not match the synchronization limits.');
  }
  return { ok: true, accepted: true, executionIds: storedIds, amountUsd: money(stored.amountUsd) };
}

async function committedBesidesExposure(dayKey, exposureIds, exposureUsd, provider) {
  const day = await UgcBudgetDay.findOne({ dayKey, provider }).lean();
  if (!day) return 0;
  const exposure = new Set(exposureIds.map(String));
  const heldOnDay = (day.executionIds || []).some((id) => exposure.has(String(id)));
  const reserved = Number(day.reservedUsd || 0) + Number(day.settledUsd || 0);
  return money(heldOnDay ? reserved - exposureUsd : reserved);
}

function sameBinding(saved, sync, request) {
  return Boolean(saved)
    && String(saved.synchronizationId) === String(sync._id)
    && saved.requestKey === request.requestKey
    && String(saved.operationRequestId) === String(request._id)
    && String(saved.actorId) === String(request.actorId);
}

async function recordOperationBinding(authorizationId, binding) {
  const current = await UgcOperationalAuthorization.findById(authorizationId).lean();
  if (!current) return failure('binding_missing', 'The authorization selected for this operation does not exist.');
  if (current.scope === 'recurring') {
    if (current.binding && current.binding.requestKey && current.binding.requestKey !== binding.requestKey) {
      const previous = current.binding.synchronizationId
        ? await UgcSynchronization.findById(current.binding.synchronizationId).select('status').lean()
        : null;
      if (previous && ACTIVE_SYNC_STATUSES.includes(previous.status)) {
        return failure('authorization_bound', 'This authorization is already bound to another operation.');
      }
    }
    const occurrences = (Array.isArray(current.occurrences) ? current.occurrences : [])
      .filter((row) => row && row.requestKey !== binding.requestKey);
    if (current.binding && current.binding.requestKey && current.binding.requestKey !== binding.requestKey) occurrences.push(current.binding);
    const updated = await UgcOperationalAuthorization.findOneAndUpdate(
      { _id: authorizationId, scope: 'recurring' },
      { $set: { binding, occurrences } },
      { new: true }
    ).lean();
    if (!updated || !updated.binding || updated.binding.requestKey !== binding.requestKey) {
      return failure('authorization_bound', 'This authorization is already bound to another operation.');
    }
    return { ok: true, authorization: updated };
  }
  const updated = await UgcOperationalAuthorization.findOneAndUpdate(
    {
      _id: authorizationId,
      $or: [
        { 'binding.synchronizationId': { $exists: false } },
        { 'binding.synchronizationId': null },
        { 'binding.requestKey': binding.requestKey },
      ],
    },
    { $set: { binding } },
    { new: true }
  ).lean();
  if (!updated || !updated.binding || updated.binding.requestKey !== binding.requestKey) {
    return failure('authorization_bound', 'This authorization is already bound to another operation.');
  }
  return { ok: true, authorization: updated };
}

function stagesFor(scope) {
  return STAGE_FOR_SCOPE[scope] || null;
}

async function evaluateOperationBinding(input = {}) {
  const now = input.now instanceof Date ? input.now : new Date();
  const sync = await UgcSynchronization.findById(input.synchronizationId).lean();
  if (!sync || !ACTIVE_SYNC_STATUSES.includes(sync.status)) {
    return failure('binding_missing', 'The accepted synchronization is not waiting for execution.');
  }
  const request = await UgcOperationRequest.findOne({ synchronizationId: sync._id }).lean();
  if (!request || request.status !== 'accepted' || String(request.accountId) !== String(sync.accountId)) {
    return failure('binding_missing', 'The accepted operation is not bound to this synchronization.');
  }
  const scope = OPERATION_SCOPE[request.operation];
  if (!scope || scope !== sync.scope) return failure('binding_mismatch', 'The accepted operation scope does not match the synchronization.');
  const stages = stagesFor(scope);
  const keys = stages.map((stage) => `${request.requestKey}:${stage}`);
  const candidates = await UgcOperationalAuthorization.find({
    accountId: sync.accountId,
    'consumed.idempotencyKey': { $in: keys },
  }).lean();
  if (candidates.length !== 1) {
    return failure(candidates.length === 0 ? 'binding_missing' : 'authorization_ambiguous', 'The operation does not have one exclusive authorization.');
  }
  const authorization = candidates[0];
  if (authorization.status === 'revoked') return failure('authorization_revoked', 'The authorization was revoked.');
  if (authorization.status === 'expired') return failure('authorization_expired', 'The authorization has expired.');
  if (authorization.status !== 'consumed' && authorization.status !== 'active') {
    return failure('authorization_closed', 'The authorization is not usable by this operation.');
  }
  if (new Date(authorization.expiresAt).getTime() <= now.getTime()) {
    return failure('authorization_expired', 'The authorization has expired.');
  }
  if (authorization.provider !== PRIMARY_ACTOR || authorization.platform !== sync.platform || sync.platform !== 'instagram') {
    return failure('binding_mismatch', 'The authorization belongs to another provider.');
  }
  const foreignConsumption = authorization.consumed.filter((row) => !keys.includes(row.idempotencyKey));
  if (!request.actorId || (foreignConsumption.length > 0 && authorization.scope !== 'recurring')) {
    return failure('authorization_bound', 'This authorization is already bound to another operation.');
  }
  for (const stage of stages) {
    const consumed = authorization.consumed.find((row) => row.idempotencyKey === `${request.requestKey}:${stage}` && row.operation === stage);
    const audit = (authorization.audit || []).find((row) => row.action === 'consumed' && row.note === stage);
    if (!consumed || !audit || String(audit.actorId) !== String(request.actorId)) {
      return failure('administrator_mismatch', 'The administrator who accepted this operation does not match the authorization.');
    }
  }
  if (authorization.scope === 'recurring') {
    const currentMatch = sameBinding(authorization.binding, sync, request);
    const priorMatch = (authorization.occurrences || []).some((row) => sameBinding(row, sync, request));
    if (!currentMatch && !priorMatch && authorization.binding && authorization.binding.synchronizationId) {
      return failure('authorization_bound', 'This authorization is already bound to another operation.');
    }
  } else if (authorization.binding && authorization.binding.synchronizationId) {
    if (!sameBinding(authorization.binding, sync, request)) {
      return failure('authorization_bound', 'This authorization is already bound to another operation.');
    }
  }
  const grant = await UgcOperatorGrant.findOne({ adminId: request.actorId }).lean();
  if (!grant || !Array.isArray(grant.permissions) || !grant.permissions.includes('request_synchronization')) {
    return failure('operational_permission_required', 'The accepting administrator did not hold synchronization permission.');
  }
  if (!grant.createdAt || !grant.updatedAt || !request.createdAt
    || grant.createdAt.getTime() > request.createdAt.getTime()
    || grant.updatedAt.getTime() > request.createdAt.getTime()) {
    return failure('operational_permission_required', 'The synchronization grant was not recorded before this operation was accepted.');
  }
  if (!Number.isInteger(authorization.maxContentItems) || authorization.maxContentItems < 1 || authorization.maxContentItems > 5) {
    return failure('budget_restriction', 'The approved content count is outside the synchronization limit.');
  }
  const rows = await unresolvedRows(sync.accountId);
  const exposure = exposureDecision(authorization, rows);
  if (!exposure.ok) return exposure;
  return {
    ok: true,
    permit: {
      authorizationId: authorization._id,
      authorizationKey: authorization.authorizationKey,
      synchronizationId: sync._id,
      operationRequestId: request._id,
      requestKey: request.requestKey,
      actorId: request.actorId,
      accountId: sync.accountId,
      provider: authorization.provider,
      scope,
      maxContentItems: authorization.maxContentItems,
      profileCapUsd: authorization.profileCapUsd,
      contentCapUsd: authorization.contentCapUsd,
      maxExposureUsd: authorization.maxExposureUsd,
      exposureAccepted: exposure.accepted,
      exposureExecutionIds: exposure.executionIds,
      priorExposureUsd: exposure.amountUsd,
      combinedCeilingUsd: money(exposure.amountUsd + Number(authorization.maxExposureUsd || 0)),
    },
  };
}

async function assertSubmissionPermit(permit, input = {}) {
  if (!permit || !permit.authorizationId) return failure('binding_missing', 'The execution permit is missing.');
  const binding = await evaluateOperationBinding({ synchronizationId: permit.synchronizationId, now: input.now });
  if (!binding.ok) return binding;
  if (String(binding.permit.authorizationId) !== String(permit.authorizationId)) {
    return failure('authorization_bound', 'The execution permit does not match the bound authorization.');
  }
  const kind = stageKind(input.operation);
  const cap = kind === 'profile' ? binding.permit.profileCapUsd : kind === 'content' ? binding.permit.contentCapUsd : null;
  if (!kind || !sameMoney(input.maxApprovedUsd, cap)) {
    return failure('budget_restriction', 'The approved charge is outside the synchronization scope.');
  }
  if (kind === 'content' && input.resultsLimit !== binding.permit.maxContentItems) {
    return failure('budget_restriction', 'Content retrieval exceeds the approved item count.');
  }
  if (input.idempotencyKey !== `${binding.permit.synchronizationId}:${input.operation}`) {
    return failure('binding_mismatch', 'The execution does not belong to the bound synchronization.');
  }
  const stageKey = `${binding.permit.requestKey}:${kind}`;
  const authorization = await UgcOperationalAuthorization.findById(binding.permit.authorizationId).lean();
  const stage = authorization && authorization.consumed.find((row) => row.idempotencyKey === stageKey);
  if (!stage) return failure('binding_missing', 'The authorization has no remaining stage for this operation.');
  if (stage.executionId && String(stage.executionId) !== String(input.existingExecutionId || '')) {
    return failure('duplicate_operation', 'This authorization stage was already submitted.');
  }
  return { ok: true, permit: binding.permit, stageKey };
}

async function assertStagePreflight(permit, snapshot, requestedUsd, now) {
  const verified = verifyProviderPreflight(snapshot);
  if (!verified.ok) return failure('preflight_failed', 'The provider preflight did not establish a free-plan execution.');
  const binding = await evaluateOperationBinding({ synchronizationId: permit.synchronizationId, now });
  if (!binding.ok) return binding;
  if (!binding.permit.exposureAccepted) return failure('exposure_unapproved', 'The authorization does not accept the unresolved historical exposure.');
  const dayKey = now.toISOString().slice(0, 10);
  const committed = await committedBesidesExposure(dayKey, binding.permit.exposureExecutionIds, binding.permit.priorExposureUsd, binding.permit.provider);
  if (binding.permit.priorExposureUsd + committed + requestedUsd - binding.permit.combinedCeilingUsd > 1e-9) {
    return failure('budget_restriction', 'The unresolved exposure and this charge exceed the authorized ceiling.');
  }
  if (verified.remainingUsd + 1e-9 < binding.permit.combinedCeilingUsd) {
    return failure('budget_restriction', 'Included credit does not cover the unresolved exposure and the new cap.');
  }
  const allowance = await assertCumulativeAllowance(binding.permit);
  if (!allowance.ok) return allowance;
  return { ok: true, snapshot };
}

async function assertCumulativeAllowance(permit) {
  if (!permit || !permit.authorizationId) return { ok: true };
  const authorization = await UgcOperationalAuthorization.findById(permit.authorizationId).lean();
  if (!authorization || !Number.isFinite(authorization.cumulativeExposureUsd)) return { ok: true };
  const profileSlots = authorization.consumed.filter((row) => row.operation === 'profile').length;
  const contentSlots = authorization.consumed.filter((row) => row.operation === 'content').length;
  const projected = (profileSlots * Number(authorization.profileCapUsd || 0)) + (contentSlots * Number(authorization.contentCapUsd || 0));
  if (projected - Number(authorization.cumulativeExposureUsd) > 1e-9) {
    return failure('budget_restriction', 'This occurrence exceeds the recurring exposure allowance.');
  }
  return { ok: true };
}

async function recordStageSubmission(permit, operation, executionId) {
  const kind = stageKind(operation);
  const stageKey = `${permit.requestKey}:${kind}`;
  const updated = await UgcOperationalAuthorization.findOneAndUpdate(
    {
      _id: permit.authorizationId,
      consumed: {
        $elemMatch: {
          idempotencyKey: stageKey,
          $or: [{ executionId: null }, { executionId }],
        },
      },
    },
    { $set: { 'consumed.$.executionId': executionId, 'consumed.$.stage': 'submitted' } },
    { new: true }
  ).lean();
  if (updated) return { ok: true, authorization: updated };
  const current = await UgcOperationalAuthorization.findById(permit.authorizationId).lean();
  const stage = current && current.consumed.find((row) => row.idempotencyKey === stageKey);
  if (stage && String(stage.executionId) === String(executionId)) return { ok: true, authorization: current };
  return failure('duplicate_operation', 'This authorization stage was already submitted.');
}

module.exports = {
  exposureDecision,
  recordOperationBinding,
  evaluateOperationBinding,
  assertSubmissionPermit,
  assertStagePreflight,
  assertCumulativeAllowance,
  recordStageSubmission,
  unresolvedRows,
};
