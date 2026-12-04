'use strict';

const mongoose = require('mongoose');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcOperationalAuthorization = require('../../../models/UgcOperationalAuthorization');
const UgcSyncPolicy = require('../../../models/UgcSyncPolicy');
const { updateAutomaticSchedule } = require('../sync/scheduledOccurrence');
const { authorizePolicy } = require('../sync/policy');
const { CADENCES } = require('../sync/cadence');
const { failure, refuseProtected } = require('./protection');

async function configureSchedule(actorId, accountId, input = {}) {
  const blocked = refuseProtected(accountId) || refuseProtected(input.authorizationKey);
  if (blocked) return blocked;
  if (!actorId || !mongoose.Types.ObjectId.isValid(String(accountId))) return failure('invalid_id', 'The influencer was not found.');
  const cadence = input.cadence;
  if (!CADENCES.includes(cadence)) return failure('schedule_outside_authorization', 'That collection cadence is not available.');
  const account = await UgcCreatorAccount.findById(accountId).lean();
  if (!account || account.status === 'archived' || account.onboardingStage === 'archived') {
    return failure('account_unavailable', 'An archived influencer cannot be scheduled.');
  }
  if (account.identityStatus !== 'verified' || !account.platformAccountId) {
    if (input.enabled === true && input.paused !== true) {
      return failure('identity_unverified', 'An unverified influencer cannot be scheduled.');
    }
    return saveDisabledPreference(account, cadence);
  }
  const authorization = await UgcOperationalAuthorization.findOne({ accountId, scope: 'recurring', status: 'active' }).lean();
  const paused = input.paused === true;
  const enabled = input.enabled === true && !paused && Boolean(authorization) && authorization.cadence === cadence;
  const saved = await updateAutomaticSchedule(accountId, {
    enabled,
    cadence,
    paused,
    maxContentItems: 5,
  }, actorId);
  if (!saved.ok) return { ...saved, providerRequests: 0 };
  const stage = paused ? 'paused' : (enabled ? 'active' : account.onboardingStage);
  if (stage !== account.onboardingStage) {
    await UgcCreatorAccount.updateOne({ _id: accountId }, { $set: { onboardingStage: stage, updatedBy: actorId } });
  }
  return {
    ok: true,
    providerRequests: 0,
    persisted: true,
    enabled: saved.policy ? saved.policy.enabled === true : false,
    recurringAuthorization: Boolean(authorization),
    code: cadence === 'manual_only' ? 'manual_only' : (enabled ? 'scheduled' : 'recurring_authorization_required'),
    policy: saved.policy,
    message: authorization
      ? 'The policy was saved. Provider execution still requires the scheduler and a financial check.'
      : 'The policy was saved disabled. A recurring authorization is required before automatic collection.',
  };
}

async function saveDisabledPreference(account, cadence) {
  const saved = await authorizePolicy(account._id, {
    enabled: false,
    cadence,
    maxContentItems: 5,
    nextEligibleAt: null,
  });
  if (!saved.ok) return { ...saved, providerRequests: 0 };
  const policy = await UgcSyncPolicy.findOneAndUpdate(
    { accountId: account._id },
    { $set: { paused: false, pauseReason: null, enabled: false, nextEligibleAt: null } },
    { new: true }
  ).lean();
  return {
    ok: true,
    providerRequests: 0,
    persisted: true,
    enabled: false,
    recurringAuthorization: false,
    code: cadence === 'manual_only' ? 'manual_only' : 'recurring_authorization_required',
    policy,
    message: 'The preference was saved disabled. Verification and a recurring authorization are required before collection.',
  };
}

async function resumeSchedule(actorId, accountId) {
  const blocked = refuseProtected(accountId);
  if (blocked) return blocked;
  const policy = await UgcSyncPolicy.findOne({ accountId }).lean();
  if (!policy || !policy.cadence) return failure('policy_disabled', 'This influencer has no saved cadence.');
  return configureSchedule(actorId, accountId, { cadence: policy.cadence, enabled: true, paused: false });
}

module.exports = { configureSchedule, resumeSchedule };
