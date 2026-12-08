'use strict';

const { withAccountWrite } = require('../accountWriteGate');
const UgcCreator = require('../../../models/UgcCreator');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcSyncPolicy = require('../../../models/UgcSyncPolicy');
const { isMongoDuplicateKeyError } = require('../../../utils/mongoDuplicateKey');
const { providerError } = require('../providers/shared/errors');

const DEFAULTS = Object.freeze({
  enabled: false,
  profileIntervalMs: 86400000,
  contentIntervalMs: 86400000,
  cooldownMs: 3600000,
  maxContentItems: 5,
});

function uploadsPlaylistId(value) {
  return typeof value === 'string' && /^UU[A-Za-z0-9_-]{22}$/.test(value) ? value : null;
}

function assertOffline(options) {
  if (options && options.live === true) {
    throw providerError('provider_execution_disabled', 'Live synchronization is not authorized.', { retryable: false });
  }
}

async function ensureDisabledPolicy(accountId) {
  const account = await UgcCreatorAccount.findById(accountId).lean();
  if (!account || account.deletionStatus) return { ok: false, code: 'account_unavailable', message: 'The tracked account does not exist.' };
  const existing = await UgcSyncPolicy.findOne({ accountId: account._id }).lean();
  if (existing) return { ok: true, created: false, policy: existing };
  try {
    const policy = await withAccountWrite(account._id, async (session) => {
      const [created] = await UgcSyncPolicy.create([{
        accountId: account._id,
        creatorId: account.creatorId,
        platform: account.platform,
        ...DEFAULTS,
      }], { session });
      return created;
    }, { allowArchived: true });
    if (!policy) return { ok: false, code: 'account_unavailable', message: 'The tracked account is no longer eligible.' };
    return { ok: true, created: true, policy: policy.toObject() };
  } catch (err) {
    if (!isMongoDuplicateKeyError(err)) throw err;
    const raced = await UgcSyncPolicy.findOne({ accountId: account._id }).lean();
    if (!raced) throw err;
    return { ok: true, created: false, policy: raced };
  }
}

async function authorizePolicy(accountId, patch = {}) {
  const ensured = await ensureDisabledPolicy(accountId);
  if (!ensured.ok) return ensured;
  const enabled = patch.enabled === true;
  const now = patch.now ? patch.now() : new Date();
  const set = {
    enabled,
    profileIntervalMs: patch.profileIntervalMs == null ? ensured.policy.profileIntervalMs : patch.profileIntervalMs,
    contentIntervalMs: patch.contentIntervalMs == null ? ensured.policy.contentIntervalMs : patch.contentIntervalMs,
    cooldownMs: patch.cooldownMs == null ? ensured.policy.cooldownMs : patch.cooldownMs,
    maxContentItems: patch.maxContentItems == null ? ensured.policy.maxContentItems : patch.maxContentItems,
    nextEligibleAt: enabled ? (patch.nextEligibleAt || now) : null,
  };
  const playlist = uploadsPlaylistId(patch.uploadsPlaylistId);
  if (playlist) set.uploadsPlaylistId = playlist;
  if (patch.cadence !== undefined) set.cadence = patch.cadence;
  if (patch.preferenceSource !== undefined) {
    set.preferenceSource = patch.preferenceSource;
    set.paused = patch.paused === true;
    set.pauseReason = set.paused ? 'paused_by_administrator' : null;
  }
  const updated = await withAccountWrite(accountId, (session) => UgcSyncPolicy.findOneAndUpdate(
    { accountId },
    { $set: set },
    { new: true, session }
  ).lean(), { allowArchived: patch.preferenceSource === undefined });
  if (!updated) return { ok: false, code: 'account_unavailable', message: 'The tracked account is no longer eligible.' };
  return { ok: true, policy: updated };
}

async function loadEligibleAccount(accountId) {
  const account = await UgcCreatorAccount.findById(accountId).lean();
  if (!account || account.deletionStatus || account.status !== 'active') return { ok: false, code: 'account_unavailable', message: 'The tracked account is not active.' };
  if (account.identityStatus !== 'verified' || !account.platformAccountId) {
    return { ok: false, code: 'identity_unverified', message: 'Synchronization requires a verified platform account id.' };
  }
  const creator = await UgcCreator.findById(account.creatorId).lean();
  if (!creator || creator.status !== 'active') return { ok: false, code: 'creator_archived', message: 'The creator is not active.' };
  return { ok: true, account, creator };
}

module.exports = {
  DEFAULTS,
  uploadsPlaylistId,
  assertOffline,
  ensureDisabledPolicy,
  authorizePolicy,
  loadEligibleAccount,
};
