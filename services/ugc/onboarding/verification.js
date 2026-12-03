'use strict';

const mongoose = require('mongoose');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcOperatorGrant = require('../../../models/UgcOperatorGrant');
const { PRIMARY_ACTOR } = require('../providers/instagram/adapter');
const { issueBoundedAuthorization } = require('../execution/operationalAuthorization');
const { parseInstagramIdentity } = require('./identity');
const { failure, refuseProtected, PROTECTED_AUTHORIZATION_KEY } = require('./protection');

function verificationSpec(account, now) {
  return {
    authorizationKey: `verify-${account._id}`,
    accountId: account._id,
    provider: PRIMARY_ACTOR,
    platform: 'instagram',
    operations: ['profile'],
    maxContentItems: 1,
    maxProfileExecutions: 1,
    maxContentExecutions: 0,
    maxExposureUsd: 0.1,
    profileCapUsd: 0.1,
    contentCapUsd: 0,
    expiresAt: new Date(now.getTime() + (24 * 60 * 60 * 1000)),
    scope: 'single_use',
    pendingUsername: account.handle,
  };
}

async function prepareVerification(actorId, accountId, options = {}) {
  const blocked = refuseProtected(accountId) || refuseProtected(options.authorizationKey);
  if (blocked) return blocked;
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
  const spec = verificationSpec(account, now);
  if (spec.authorizationKey === PROTECTED_AUTHORIZATION_KEY) return failure('pilot_protected', 'The active recurring pilot was not changed.');
  if (options.persist !== true) {
    return {
      ok: true,
      persisted: false,
      providerRequests: 0,
      authorization: spec,
      message: 'The verification scope is prepared. No authorization was stored and no provider request was sent.',
    };
  }
  const issued = await issueBoundedAuthorization({ ...spec, contentCapUsd: undefined }, actorId, now);
  if (!issued.ok) return { ...issued, providerRequests: 0, persisted: false };
  await UgcCreatorAccount.updateOne(
    { _id: account._id },
    {
      $set: { onboardingStage: 'verification_authorized', updatedBy: actorId },
      $push: { audit: { action: 'verification_authorized', actorId, at: now, note: spec.authorizationKey } },
    }
  );
  return { ok: true, persisted: true, providerRequests: 0, authorization: issued.authorization };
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
      { _id: account._id },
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
    { _id: account._id, status: 'active' },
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
          publicAccessibility: profile.restricted === true ? 'restricted' : 'public',
        },
      },
      $push: { audit: { action: 'identity_verified', actorId, at: now, note: keyTaken ? 'Username kept because another registration uses the reported handle.' : 'Platform id stored.' } },
    },
    { new: true }
  ).lean();
  if (!saved) return failure('account_unavailable', 'The influencer is not available.');
  return { ok: true, providerRequests: 0, accountId: String(saved._id), platformAccountId: saved.platformAccountId, handle: saved.handle };
}

module.exports = { verificationSpec, prepareVerification, applyVerifiedIdentity };
