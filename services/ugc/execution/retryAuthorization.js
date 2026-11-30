'use strict';

const mongoose = require('mongoose');
const UgcProviderExecution = require('../../../models/UgcProviderExecution');
const UgcRetryAuthorization = require('../../../models/UgcRetryAuthorization');
const { PRIMARY_ACTOR } = require('../providers/instagram/adapter');

const PHASE_1F2 = Object.freeze({
  authorizationKey: 'phase-1f2-instagram-retry',
  profileExecutionId: '6b0d9c7f6485dc04190f76d1',
  contentExecutionId: '6b0d9c7f6485dc04190f76d5',
  profileIdempotencyKey: 'phase-1f2-instagram-profile',
  contentIdempotencyKey: 'phase-1f2-instagram-content',
  priorExposureUsd: 0.5,
  newCapUsd: 0.5,
  combinedCeilingUsd: 1,
  ownerAcceptance: 'unresolved_exposure_retained',
});

function failure(code, message) {
  return { ok: false, code, message };
}

function ids() {
  return {
    profile: new mongoose.Types.ObjectId(PHASE_1F2.profileExecutionId),
    content: new mongoose.Types.ObjectId(PHASE_1F2.contentExecutionId),
  };
}

function keyFor(operation) {
  if (operation === 'instagram_profile') return PHASE_1F2.profileIdempotencyKey;
  if (operation === 'instagram_content') return PHASE_1F2.contentIdempotencyKey;
  return '';
}

async function issuePhase1F2Authorization(accountId) {
  const pair = ids();
  const rows = await UgcProviderExecution.find({ _id: { $in: [pair.profile, pair.content] } }).lean();
  if (rows.length !== 2) return failure('retry_not_authorized', 'The original Instagram executions are not both present.');
  const profile = rows.find((row) => String(row._id) === PHASE_1F2.profileExecutionId);
  const content = rows.find((row) => String(row._id) === PHASE_1F2.contentExecutionId);
  const acceptable = [profile, content].every((row) => row
    && String(row.accountId) === String(accountId)
    && row.provider === PRIMARY_ACTOR
    && row.status === 'failed'
    && row.chargeState === 'unknown'
    && row.budgetStatus === 'unsettled'
    && row.actualUsd == null
    && row.providerRunId == null);
  if (!acceptable || profile.operation !== 'instagram_profile' || content.operation !== 'instagram_content') {
    return failure('retry_not_authorized', 'The original Instagram executions do not match the accepted unresolved exposure.');
  }
  if (Math.abs(profile.reservedUsd - 0.1) > 1e-9 || Math.abs(content.reservedUsd - 0.4) > 1e-9) {
    return failure('retry_not_authorized', 'The original reservation amounts do not match the accepted exposure.');
  }
  await UgcRetryAuthorization.collection.createIndex(
    { authorizationKey: 1 },
    { unique: true, name: 'ugc_retry_authorization_key' }
  );
  const existing = await UgcRetryAuthorization.findOne({ authorizationKey: PHASE_1F2.authorizationKey }).lean();
  if (existing) {
    if (String(existing.accountId) !== String(accountId)) return failure('retry_not_authorized', 'The retry authorization belongs to another account.');
    return { ok: true, already: true, authorization: existing };
  }
  const created = await UgcRetryAuthorization.create({
    authorizationKey: PHASE_1F2.authorizationKey,
    accountId,
    provider: PRIMARY_ACTOR,
    supersedes: [pair.profile, pair.content],
    remaining: { instagram_profile: 1, instagram_content: 1 },
    status: 'active',
    ownerAcceptance: PHASE_1F2.ownerAcceptance,
    priorExposureUsd: PHASE_1F2.priorExposureUsd,
    newCapUsd: PHASE_1F2.newCapUsd,
    combinedCeilingUsd: PHASE_1F2.combinedCeilingUsd,
  });
  return { ok: true, already: false, authorization: created.toObject() };
}

async function consumeRetryAuthorization({ authorizationKey, accountId, operation, idempotencyKey, supersededExecutionId }) {
  if (authorizationKey !== PHASE_1F2.authorizationKey) return failure('retry_not_authorized', 'That retry authorization is not the approved Instagram retry.');
  if (idempotencyKey !== keyFor(operation)) return failure('retry_not_authorized', 'The retry idempotency key is not approved.');
  const expectedId = operation === 'instagram_profile' ? PHASE_1F2.profileExecutionId : PHASE_1F2.contentExecutionId;
  if (operation !== 'instagram_profile' && operation !== 'instagram_content') return failure('retry_not_authorized', 'That operation is outside the approved retry.');
  if (String(supersededExecutionId) !== expectedId) return failure('retry_not_authorized', 'The unresolved execution is not the approved retry target.');
  if (operation === 'instagram_content') {
    const profile = await UgcProviderExecution.findOne({
      accountId,
      operation: 'instagram_profile',
      idempotencyKey: PHASE_1F2.profileIdempotencyKey,
      status: 'succeeded',
    }).lean();
    if (!profile) return failure('retry_not_authorized', 'Content retry waits for a succeeded profile execution.');
  }
  const filter = {
    authorizationKey: PHASE_1F2.authorizationKey,
    status: 'active',
    accountId,
    provider: PRIMARY_ACTOR,
    [`remaining.${operation}`]: 1,
    supersedes: supersededExecutionId,
  };
  if (operation === 'instagram_content') filter['remaining.instagram_profile'] = 0;
  const updated = await UgcRetryAuthorization.findOneAndUpdate(
    filter,
    { $inc: { [`remaining.${operation}`]: -1 }, $push: { consumed: { operation, at: new Date() } } },
    { new: true }
  ).lean();
  if (!updated) return failure('retry_not_authorized', 'The retry authorization has no remaining use for this operation.');
  return { ok: true, authorization: updated };
}

async function recordConsumedExecution(operation, executionId) {
  if (operation !== 'instagram_profile' && operation !== 'instagram_content') return { ok: false };
  const updated = await UgcRetryAuthorization.findOneAndUpdate(
    {
      authorizationKey: PHASE_1F2.authorizationKey,
      consumed: { $elemMatch: { operation, executionId: null } },
    },
    { $set: { 'consumed.$.executionId': executionId } },
    { new: true }
  ).lean();
  if (!updated) return { ok: false, code: 'retry_record_missing' };
  if (updated.remaining.instagram_profile === 0 && updated.remaining.instagram_content === 0) {
    return closeRetryAuthorization('completed');
  }
  return { ok: true, authorization: updated };
}

async function restoreRetryAuthorization(operation) {
  if (operation !== 'instagram_profile' && operation !== 'instagram_content') return { ok: false };
  await UgcRetryAuthorization.updateOne(
    { authorizationKey: PHASE_1F2.authorizationKey, status: 'active', [`remaining.${operation}`]: 0 },
    { $inc: { [`remaining.${operation}`]: 1 }, $pop: { consumed: 1 } }
  );
  return { ok: true };
}

async function closeRetryAuthorization(reason) {
  const updated = await UgcRetryAuthorization.findOneAndUpdate(
    { authorizationKey: PHASE_1F2.authorizationKey, status: 'active' },
    { $set: { status: 'closed', closeReason: String(reason || 'closed').slice(0, 80), 'remaining.instagram_profile': 0, 'remaining.instagram_content': 0 } },
    { new: true }
  ).lean();
  return { ok: true, authorization: updated };
}

module.exports = {
  PHASE_1F2,
  issuePhase1F2Authorization,
  consumeRetryAuthorization,
  recordConsumedExecution,
  restoreRetryAuthorization,
  closeRetryAuthorization,
};
