'use strict';

const mongoose = require('mongoose');
const UgcAccountMetricSnapshot = require('../../../models/UgcAccountMetricSnapshot');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcOperationalAuthorization = require('../../../models/UgcOperationalAuthorization');
const { evaluateFinancialReadiness, DEFAULT_LIMITS } = require('../execution/financialLimits');
const { issueBoundedAuthorization } = require('../execution/operationalAuthorization');
const { PRIMARY_ACTOR } = require('../providers/instagram/adapter');
const { failure, refuseProtected, PROTECTED_AUTHORIZATION_KEY } = require('./protection');

const COLLECTION_LIMITS = Object.freeze({
  ...DEFAULT_LIMITS,
  maxOperationUsd: 0.5,
});

function collectionSpec(account, now) {
  return {
    authorizationKey: `collect-${account._id}`.slice(0, 80),
    accountId: account._id,
    provider: PRIMARY_ACTOR,
    platform: 'instagram',
    operations: ['profile', 'content'],
    maxContentItems: 5,
    maxProfileExecutions: 1,
    maxContentExecutions: 1,
    maxExposureUsd: 0.5,
    profileCapUsd: 0.1,
    contentCapUsd: 0.4,
    expiresAt: new Date(now.getTime() + (24 * 60 * 60 * 1000)),
    scope: 'single_use',
  };
}

async function issueInitialAuthorization(actorId, accountId, options = {}) {
  const blocked = refuseProtected(accountId);
  if (blocked) return blocked;
  if (options.persist !== true) {
    const account = mongoose.Types.ObjectId.isValid(String(accountId))
      ? await UgcCreatorAccount.findById(accountId).lean()
      : null;
    if (!account) return failure('not_found', 'The influencer was not found.');
    return {
      ok: true,
      persisted: false,
      providerRequests: 0,
      authorization: collectionSpec(account, options.now instanceof Date ? options.now : new Date()),
    };
  }
  const account = await UgcCreatorAccount.findById(accountId).lean();
  if (!account || account.identityStatus !== 'verified' || !account.platformAccountId) {
    return failure('identity_unverified', 'Initial collection requires a verified platform id.');
  }
  if (account.verification && account.verification.publicAccessibility === 'restricted') {
    return failure('account_unavailable', 'A restricted profile is not collected.');
  }
  const now = options.now instanceof Date ? options.now : new Date();
  const spec = collectionSpec(account, now);
  if (spec.authorizationKey === PROTECTED_AUTHORIZATION_KEY) return failure('pilot_protected', 'The active recurring pilot was not changed.');
  const issued = await issueBoundedAuthorization(spec, actorId, now);
  if (!issued.ok) return { ...issued, providerRequests: 0, persisted: false };
  await UgcCreatorAccount.updateOne(
    { _id: account._id },
    { $set: { onboardingStage: 'initial_collection_pending', updatedBy: actorId } }
  );
  return { ok: true, persisted: true, providerRequests: 0, authorization: issued.authorization };
}

async function assessInitialCollection(accountId, input = {}) {
  const blocked = refuseProtected(accountId) || refuseProtected(input.authorizationKey);
  if (blocked) return blocked;
  const account = mongoose.Types.ObjectId.isValid(String(accountId))
    ? await UgcCreatorAccount.findById(accountId).lean()
    : null;
  if (!account || account.status !== 'active') return failure('account_unavailable', 'The influencer is not available.');
  if (account.onboardingStage === 'paused' || account.onboardingStage === 'archived') {
    return failure('automatic_paused', 'A paused or archived influencer cannot start a collection.');
  }
  if (account.identityStatus !== 'verified' || !account.platformAccountId) {
    return failure('identity_unverified', 'An unverified influencer cannot be synchronized.');
  }
  const authorization = await UgcOperationalAuthorization.findOne({
    accountId: account._id,
    authorizationKey: input.authorizationKey,
  }).lean();
  if (!authorization) return failure('authorization_missing', 'Initial collection requires its own authorization.');
  if (authorization.authorizationKey === PROTECTED_AUTHORIZATION_KEY) return failure('pilot_protected', 'The active recurring pilot was not changed.');
  if (String(authorization.accountId) !== String(account._id)) return failure('authorization_account_mismatch', 'That authorization belongs to another influencer.');
  if (authorization.status === 'revoked') return failure('authorization_revoked', 'The authorization was revoked.');
  if (authorization.status !== 'active') return failure('authorization_closed', 'The authorization is not active.');
  const now = input.now instanceof Date ? input.now : new Date();
  if (new Date(authorization.expiresAt).getTime() <= now.getTime()) return failure('authorization_expired', 'The authorization has expired.');
  if (Number(authorization.remainingProfile) < 1 || Number(authorization.remainingContent) < 1) {
    return failure('authorization_exhausted', 'The authorization has no remaining collection.');
  }
  const financial = evaluateFinancialReadiness({
    preflight: input.preflight,
    expectedAccountId: input.expectedAccountId,
    requestedUsd: 0.5,
    unresolvedExposureUsd: Number.isFinite(input.unresolvedExposureUsd) ? input.unresolvedExposureUsd : 0.5,
    concurrentReservedUsd: input.concurrentReservedUsd,
    concurrentExecutions: input.concurrentExecutions,
    limits: COLLECTION_LIMITS,
  });
  if (!financial.ok) return { ...financial, eligible: false };
  return {
    ok: true,
    eligible: true,
    providerRequests: 0,
    submitted: false,
    baseline: true,
    authorizationKey: authorization.authorizationKey,
    message: 'The initial collection is eligible. This assessment did not submit a provider run.',
  };
}

async function markBaselineRecorded(actorId, accountId) {
  const blocked = refuseProtected(accountId);
  if (blocked) return blocked;
  const snapshot = await UgcAccountMetricSnapshot.findOne({ accountId }).select('_id').lean();
  if (!snapshot) return failure('baseline_missing', 'A baseline observation has not been stored.');
  const account = await UgcCreatorAccount.findOneAndUpdate(
    { _id: accountId, identityStatus: 'verified', status: 'active' },
    { $set: { onboardingStage: 'active', updatedBy: actorId } },
    { new: true }
  ).lean();
  if (!account) return failure('identity_unverified', 'A baseline requires a verified influencer.');
  return { ok: true, providerRequests: 0, onboardingStage: account.onboardingStage };
}

module.exports = {
  collectionSpec,
  issueInitialAuthorization,
  assessInitialCollection,
  markBaselineRecorded,
  COLLECTION_LIMITS,
};
