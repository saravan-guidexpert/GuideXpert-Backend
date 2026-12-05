'use strict';

const mongoose = require('mongoose');
const UgcAccountMetricSnapshot = require('../../../models/UgcAccountMetricSnapshot');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const { failure, refuseProtected } = require('./protection');

// Starting an initial collection (the latest five posts) needs a verified, active, public account. It does not
// issue an authorization, a budget or a financial check.
async function issueInitialAuthorization(actorId, accountId, options = {}) {
  const account = mongoose.Types.ObjectId.isValid(String(accountId))
    ? await UgcCreatorAccount.findById(accountId).lean()
    : null;
  if (!account) return failure('not_found', 'The influencer was not found.');
  const key = `collect-${account._id}`.slice(0, 80);
  if (options.persist !== true) {
    return { ok: true, persisted: false, providerRequests: 0, authorization: { authorizationKey: key, status: 'not_required' } };
  }
  if (account.status !== 'active') return failure('account_unavailable', 'The influencer is not available.');
  if (account.identityStatus !== 'verified' || !account.platformAccountId) {
    return failure('identity_unverified', 'Initial collection requires a verified platform id.');
  }
  if (account.verification && account.verification.publicAccessibility === 'restricted') {
    return failure('account_unavailable', 'A restricted profile is not collected.');
  }
  if (account.onboardingStage === 'paused' || account.onboardingStage === 'archived') {
    return failure('automatic_paused', 'A paused or archived influencer cannot start a collection.');
  }
  await UgcCreatorAccount.updateOne(
    { _id: account._id },
    { $set: { onboardingStage: 'initial_collection_pending', updatedBy: actorId } }
  );
  return { ok: true, persisted: true, providerRequests: 0, authorization: { authorizationKey: key, status: 'not_required' } };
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
  issueInitialAuthorization,
  markBaselineRecorded,
};
