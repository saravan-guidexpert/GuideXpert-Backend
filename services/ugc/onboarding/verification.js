'use strict';

const mongoose = require('mongoose');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcOperatorGrant = require('../../../models/UgcOperatorGrant');
const { parseInstagramIdentity } = require('./identity');
const { failure, refuseProtected } = require('./protection');

// Checks that this administrator may verify this account and that it still needs verification. It does not issue
// an authorization or a spending limit: verification is one profile read, recorded in the ledger like any other.
async function prepareVerification(actorId, accountId, options = {}) {
  if (!actorId || !mongoose.Types.ObjectId.isValid(String(accountId))) return failure('invalid_id', 'The influencer was not found.');
  const grant = await UgcOperatorGrant.findOne({ adminId: actorId }).lean();
  if (!grant || !Array.isArray(grant.permissions) || !grant.permissions.includes('verify_accounts')) {
    return failure('operational_permission_required', 'Verification requires the verify_accounts grant.');
  }
  const account = await UgcCreatorAccount.findById(accountId).lean();
  if (!account || account.platform !== 'instagram' || account.status !== 'active') {
    return failure('account_unavailable', 'The influencer is not available for verification.');
  }
  if (account.identityStatus === 'verified' && account.platformAccountId) {
    return failure('identity_verified', 'This influencer already has a verified platform id.');
  }
  const now = options.now instanceof Date ? options.now : new Date();
  const key = `verify-${account._id}`;
  if (options.persist !== true) {
    return { ok: true, persisted: false, providerRequests: 0, authorization: { authorizationKey: key, status: 'not_required' } };
  }
  await UgcCreatorAccount.updateOne(
    { _id: account._id, status: 'active', deletionStatus: null },
    {
      $set: { onboardingStage: 'verification_authorized', updatedBy: actorId },
      $push: { audit: { action: 'verification_started', actorId, at: now, note: key } },
    }
  );
  return { ok: true, persisted: true, providerRequests: 0, authorization: { authorizationKey: key, status: 'not_required' } };
}

function publicCount(value) {
  if (value == null) return null;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) return null;
  return number;
}

async function applyVerifiedIdentity(actorId, accountId, profile = {}) {
  const blocked = refuseProtected(accountId);
  if (blocked) return blocked;
  if (!actorId || !mongoose.Types.ObjectId.isValid(String(accountId))) return failure('invalid_id', 'The influencer was not found.');
  const platformAccountId = typeof profile.platformAccountId === 'string' ? profile.platformAccountId.trim() : '';
  const username = typeof profile.username === 'string' ? profile.username.trim().replace(/^@/, '') : '';
  if (!/^[0-9]{5,32}$/.test(platformAccountId) || !username) {
    return failure('identity_unverified', 'The provider result did not establish a public account id.');
  }
  const parsed = parseInstagramIdentity(username);
  if (!parsed.ok) return parsed;
  const account = await UgcCreatorAccount.findById(accountId).lean();
  if (!account || account.platform !== 'instagram') return failure('account_unavailable', 'The influencer is not available.');
  const owner = await UgcCreatorAccount.findOne({
    platform: 'instagram',
    platformAccountId,
    _id: { $ne: account._id },
  }).lean();
  if (owner) {
    await UgcCreatorAccount.updateOne(
      { _id: account._id, status: 'active', deletionStatus: null },
      {
        $set: { onboardingStage: 'verification_failed', updatedBy: actorId },
        $push: { audit: { action: 'verification_conflict', actorId, at: new Date(), note: 'Platform id already belongs to another influencer.' } },
      }
    );
    return failure('duplicate_platform_account', 'That platform account id already belongs to another influencer. The records were not merged.');
  }
  const keyTaken = await UgcCreatorAccount.findOne({
    platform: 'instagram',
    normalizedAccountKey: parsed.identity.normalizedAccountKey,
    _id: { $ne: account._id },
  }).select('_id').lean();
  const handle = keyTaken ? account.handle : parsed.identity.handle;
  const now = new Date();
  const saved = await UgcCreatorAccount.findOneAndUpdate(
    { _id: account._id, status: 'active', deletionStatus: null },
    {
      $set: {
        platformAccountId,
        handle,
        canonicalProfileUrl: keyTaken ? account.canonicalProfileUrl : parsed.identity.canonicalProfileUrl,
        normalizedAccountKey: keyTaken ? account.normalizedAccountKey : parsed.identity.normalizedAccountKey,
        identityStatus: 'verified',
        onboardingStage: 'verified',
        updatedBy: actorId,
        verification: {
          displayName: typeof profile.displayName === 'string' ? profile.displayName.slice(0, 120) : '',
          biography: typeof profile.biography === 'string' ? profile.biography.slice(0, 500) : '',
          profileImageRef: typeof profile.profileImageRef === 'string' ? profile.profileImageRef.slice(0, 500) : '',
          reportedUsername: parsed.identity.handle,
          followerCount: publicCount(profile.followers),
          followingCount: publicCount(profile.following),
          mediaCount: publicCount(profile.posts),
          publicAccessibility: profile.restricted === true ? 'restricted' : (profile.visibilityKnown === false ? 'unknown' : 'public'),
        },
      },
      $push: { audit: { action: 'identity_verified', actorId, at: now, note: keyTaken ? 'Username kept because another registration uses the reported handle.' : 'Platform id stored.' } },
    },
    { new: true }
  ).lean();
  if (!saved) return failure('account_unavailable', 'The influencer is not available.');
  // A verified influencer is collected at 06:00 and 16:00 IST unless an administrator switches it off.
  let automaticSync = null;
  if (saved.autoOnboarding && saved.autoOnboarding.enabled === true && saved.autoOnboarding.autoSyncEnabled === false) {
    automaticSync = 'kept_off';
  } else {
    try {
      const { enableDefaultAutomaticSync } = require('../sync/scheduledOccurrence');
      const enabled = await enableDefaultAutomaticSync(saved._id, actorId);
      automaticSync = enabled.ok ? (enabled.changed ? 'enabled' : 'kept') : enabled.code;
    } catch {
      automaticSync = 'not_enabled';
    }
  }
  return { ok: true, providerRequests: 0, accountId: String(saved._id), platformAccountId: saved.platformAccountId, handle: saved.handle, automaticSync };
}

module.exports = { prepareVerification, applyVerifiedIdentity };
