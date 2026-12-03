'use strict';

const UgcCreator = require('../../../models/UgcCreator');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const { isMongoDuplicateKeyError } = require('../../../utils/mongoDuplicateKey');

function conflict(code, message) {
  return { ok: false, code, message, account: null };
}

async function reconcileResolvedIdentity({ creatorId, accountId, expectedCanonicalUrl, resolved }) {
  const creator = await UgcCreator.findById(creatorId).lean();
  if (!creator) return conflict('not_found', 'Creator not found.');
  const account = await UgcCreatorAccount.findOne({ _id: accountId, creatorId }).lean();
  if (!account) return conflict('account_not_found', 'Account not found for this creator.');
  if (creator.status !== 'active') return conflict('creator_archived', 'Archived creators cannot be verified.');
  if (account.status !== 'active') return conflict('account_archived', 'Archived accounts cannot be verified.');
  if (account.canonicalProfileUrl !== expectedCanonicalUrl) {
    return conflict('stale_profile', 'The profile URL changed before verification was stored.');
  }
  const platformAccountId = resolved && resolved.platformAccountId;
  if (typeof platformAccountId !== 'string' || !platformAccountId) {
    return conflict('invalid_provider_response', 'The provider did not return a stable account id.');
  }
  if (resolved.platform !== account.platform) {
    return conflict('invalid_provider_response', 'The provider platform does not match the account.');
  }
  if (account.identityStatus === 'verified' && account.platformAccountId !== platformAccountId) {
    return conflict('identity_mismatch', 'This account already has a different verified platform id.');
  }
  if (account.identityStatus === 'verified' && account.platformAccountId === platformAccountId) {
    return { ok: true, unchanged: true, account };
  }
  const other = await UgcCreatorAccount.findOne({
    platform: account.platform,
    platformAccountId,
    identityStatus: 'verified',
    _id: { $ne: account._id },
  }).lean();
  if (other) return conflict('identity_conflict', 'This platform identity is already linked to a creator.');
  try {
    const updated = await UgcCreatorAccount.findOneAndUpdate(
      {
        _id: account._id,
        creatorId,
        status: 'active',
        canonicalProfileUrl: expectedCanonicalUrl,
        identityStatus: 'pending_verification',
      },
      {
        $set: {
          platformAccountId,
          identityStatus: 'verified',
          updatedBy: account.updatedBy,
        },
      },
      { new: true }
    ).lean();
    if (!updated) return conflict('stale_profile', 'The account changed before verification was stored.');
    return { ok: true, unchanged: false, account: updated };
  } catch (err) {
    if (isMongoDuplicateKeyError(err)) {
      return conflict('identity_conflict', 'This platform identity is already linked to a creator.');
    }
    throw err;
  }
}

module.exports = {
  reconcileResolvedIdentity,
};
