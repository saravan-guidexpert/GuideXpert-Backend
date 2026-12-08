'use strict';

const mongoose = require('mongoose');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcSyncPolicy = require('../../../models/UgcSyncPolicy');
const { updateAutomaticSchedule } = require('../sync/scheduledOccurrence');
const { authorizePolicy } = require('../sync/policy');
const { CADENCES } = require('../sync/cadence');
const { failure } = require('./protection');

// Automatic collection is on or off. The only cadence is twice daily (06:00 and 16:00 IST), or manual only. Any
// other cadence a client sends is read as twice daily, so an older screen keeps working.
async function configureSchedule(actorId, accountId, input = {}) {
  if (!actorId || !mongoose.Types.ObjectId.isValid(String(accountId))) return failure('invalid_id', 'The influencer was not found.');
  const requested = input.cadence;
  if (requested != null && !CADENCES.includes(requested)) return failure('cadence_unavailable', 'That collection cadence is not available.');
  const cadence = requested === 'manual_only' ? 'manual_only' : 'twice_daily_ist';
  const account = await UgcCreatorAccount.findById(accountId).lean();
  if (!account || account.status === 'archived' || account.onboardingStage === 'archived') {
    return failure('account_unavailable', 'An archived influencer cannot be scheduled.');
  }
  if (account.platform === 'youtube') {
    const paused = input.paused === true;
    const enabled = input.enabled === true && cadence !== 'manual_only';
    const saved = await updateAutomaticSchedule(accountId, { cadence, enabled, paused }, actorId);
    if (!saved.ok) return saved;
    return { ...saved, persisted: true, enabled: saved.policy.enabled, code: paused ? 'paused' : (enabled ? 'scheduled' : 'disabled') };
  }
  if (account.identityStatus !== 'verified' || !account.platformAccountId) {
    if (input.enabled === true && input.paused !== true) {
      return failure('identity_unverified', 'An unverified influencer cannot be scheduled.');
    }
    // An explicit off (or manual only) is an administrator's decision. Anything else before verification is a default.
    const decided = input.enabled === false || cadence === 'manual_only';
    return saveDisabledPreference(account, cadence, decided ? 'administrator' : 'default');
  }
  const paused = input.paused === true;
  const enabled = input.enabled === true && !paused && cadence !== 'manual_only';
  const saved = await updateAutomaticSchedule(accountId, {
    enabled,
    cadence,
    paused,
    maxContentItems: input.maxContentItems == null ? 5 : input.maxContentItems,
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
    code: cadence === 'manual_only' ? 'manual_only' : (enabled ? 'scheduled' : (paused ? 'paused' : 'disabled')),
    policy: saved.policy,
    message: enabled
      ? 'Automatic collection is on. The latest posts are collected at 06:00 and 16:00 IST.'
      : 'Automatic collection is off for this influencer.',
  };
}

async function saveDisabledPreference(account, cadence, source) {
  const saved = await authorizePolicy(account._id, {
    enabled: false,
    cadence,
    maxContentItems: 5,
    nextEligibleAt: null,
  });
  if (!saved.ok) return { ...saved, providerRequests: 0 };
  const policy = await UgcSyncPolicy.findOneAndUpdate(
    { accountId: account._id },
    { $set: { paused: false, pauseReason: null, enabled: false, nextEligibleAt: null, preferenceSource: source } },
    { new: true }
  ).lean();
  return {
    ok: true,
    providerRequests: 0,
    persisted: true,
    enabled: false,
    code: cadence === 'manual_only' ? 'manual_only' : 'identity_unverified',
    policy,
    message: 'The preference was saved off. The influencer must be verified before automatic collection starts.',
  };
}

async function resumeSchedule(actorId, accountId) {
  const policy = await UgcSyncPolicy.findOne({ accountId }).lean();
  return configureSchedule(actorId, accountId, {
    cadence: policy && policy.cadence && policy.cadence !== 'manual_only' ? policy.cadence : 'twice_daily_ist',
    enabled: true,
    paused: false,
  });
}

module.exports = { configureSchedule, resumeSchedule };
