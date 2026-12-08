'use strict';

const { isValidObjectId } = require('mongoose');
const Account = require('../../../models/UgcCreatorAccount');
const Creator = require('../../../models/UgcCreator');
const AccountSnapshot = require('../../../models/UgcAccountMetricSnapshot');
const { isExpired } = require('../policy/retention');
const Policy = require('../../../models/UgcSyncPolicy');
const { withAccountWrite } = require('../accountWriteGate');
const { youtubeSchedule } = require('../creatorService');
const { readSettings } = require('../automation/settings');
const { readYouTubeGenreCapabilities, readRecordedYouTubeApproval } = require('../policy/capabilities');
const { admitClassification } = require('../classification/budget');
const { readClassificationSummary } = require('../classification/accountSummary');

const retryableFailure = new Set(['youtube_channel_unavailable', 'account_not_found']);
const uncertain = new Set(['ambiguous_submission', 'timed_out']);

function isVerified(account) {
  const state = account.youtubeCollection || {};
  return account.identityStatus === 'verified' && Boolean(account.platformAccountId)
    && !account.youtubeMetadataRedactedAt
    && (Boolean(state.verificationCompletedAt || state.completedAt) || state.phase !== 'profile');
}

function verificationStatus(account, now) {
  const state = account.youtubeCollection || {};
  if (isVerified(account)) return 'verified';
  if (state.verificationRequested === false) return 'not_started';
  if (state.leaseUntil && new Date(state.leaseUntil) > now) return 'verifying';
  return state.blocked ? 'failed' : 'queued';
}

function canRetry(account, now) {
  return verificationStatus(account, now) === 'failed'
    && retryableFailure.has(account.youtubeCollection?.code);
}

async function requestYouTubeVerification(actorId, id, now = new Date()) {
  if (!isValidObjectId(id)) return null;
  const account = await Account.findOne({ _id: id, platform: 'youtube' }).lean();
  if (!account) return null;
  const unavailable = { ok: false, code: 'account_unavailable', message: 'This YouTube account is unavailable.' };
  if (account.status !== 'active' || account.deletionStatus || account.onboardingStage === 'archived'
    || !(await Creator.exists({ _id: account.creatorId, status: 'active' }))) return unavailable;
  const result = (row) => ({ ok: true, stage: verificationStatus(row, now), providerRequests: 0 });
  const state = account.youtubeCollection || {};
  const retry = canRetry(account, now);
  if (state.blocked && !retry && !isVerified(account)) {
    return { ok: false, code: 'verification_retry_unavailable', message: 'Review the existing verification attempt before retrying.' };
  }
  if (state.verificationRequested !== false && !retry) return result(account);
  const saved = await withAccountWrite(id, async (session) => {
    if (!(await Creator.exists({ _id: account.creatorId, status: 'active' }).session(session))) return null;
    return Account.findOneAndUpdate({
      _id: id, platform: 'youtube', status: 'active', deletionStatus: null,
      onboardingStage: { $ne: 'archived' },
      $or: [{ 'youtubeCollection.leaseUntil': null }, { 'youtubeCollection.leaseUntil': { $lte: now } }],
      ...(retry ? { 'youtubeCollection.blocked': true, 'youtubeCollection.code': state.code }
        : { 'youtubeCollection.verificationRequested': false }),
    }, {
      $set: {
        updatedBy: actorId, 'youtubeCollection.verificationRequested': true, 'youtubeCollection.nextAt': now,
        ...(retry ? { 'youtubeCollection.blocked': false, 'youtubeCollection.code': null,
          'youtubeCollection.cycle': null, 'youtubeCollection.status': 'queued' } : {}),
      },
    }, { new: true, session }).lean();
  });
  const current = saved || await Account.findOne({ _id: id, platform: 'youtube', status: 'active', deletionStatus: null }).lean();
  return current ? result(current) : unavailable;
}

async function readYouTubeOnboardingStatus(account, now = new Date()) {
  if (account.status !== 'active' || account.deletionStatus) {
    return { ok: false, code: 'account_unavailable', message: 'This YouTube account is unavailable.' };
  }
  const creator = await Creator.findOne({ _id: account.creatorId, status: 'active' }).select('displayName').lean();
  if (!creator) return { ok: false, code: 'account_unavailable', message: 'This YouTube account is unavailable.' };
  const state = account.youtubeCollection || {};
  const verified = isVerified(account);
  const operation = verificationStatus(account, now);
  const [policy, baseline] = await Promise.all([
    Policy.findOne({ accountId: account._id }).lean(),
    verified && !account.youtubeProfileObservedAt
      ? AccountSnapshot.findOne({ accountId: account._id, platform: 'youtube' }).sort({ observedAt: -1 }).select('observedAt').lean()
      : null,
  ]);
  const currentIdentity = verified && !isExpired(account.youtubeProfileObservedAt || baseline?.observedAt, now, 'metadata');
  const automatic = youtubeSchedule(account, policy);
  const blockers = [];
  const env = process.env;
  if (env.UGC_YOUTUBE_PUBLIC_COLLECTION_ENABLED !== 'true' || env.UGC_DISPATCHER_ENABLED !== 'true'
    || env.UGC_YOUTUBE_PROJECT_QUOTA_VERIFIED !== 'true' || !env.YOUTUBE_API_KEY?.trim()) {
    blockers.push('YouTube collection is waiting for production activation.');
  }
  if (automatic === 'paused') blockers.push('Synchronization is paused for this account.');
  if (operation === 'failed' && uncertain.has(state.code)) blockers.push('The provider outcome is unknown. This verification will not be submitted again automatically.');
  const result = {
    ok: true, providerRequests: 0,
    account: { id: String(account._id), creatorId: String(account.creatorId), platform: 'youtube',
      onboardingStage: operation === 'failed' ? 'verification_failed' : (verified ? 'active' : 'pending_verification'),
      automaticSynchronization: automatic },
    identity: {
      verified, username: currentIdentity ? (account.verification?.reportedUsername || account.handle || null) : null,
      displayName: currentIdentity ? (account.verification?.displayName || creator.displayName) : null,
      platformAccountId: currentIdentity ? account.platformAccountId : null,
      canonicalProfileUrl: currentIdentity ? `https://www.youtube.com/channel/${account.platformAccountId}` : null,
      biography: currentIdentity ? account.verification?.biography || null : null,
    },
    operation: { status: operation, retryable: canRetry(account, now), code: state.code || null },
    blockers,
  };
  if (!verified) return result;
  const [approval, caps, automation] = await Promise.all([
    readRecordedYouTubeApproval(now),
    readYouTubeGenreCapabilities(env, now),
    readSettings(),
  ]);
  const classification = !approval.approvedUseCases.includes('content_categorization') ? 'approval_pending'
    : caps.classification && admitClassification({}, env).admitted && automation.automaticClassificationEnabled
      && !automation.paused?.active && !automation.emergencyStop?.active ? 'enabled' : 'disabled';
  const summary = classification === 'enabled' ? await readClassificationSummary(account._id) : null;
  return {
    ...result,
    youtubeCollection: {
      status: state.status || 'queued', completedAt: state.completedAt || null, code: state.code || null,
      pagesCollected: state.pagesCollected || 0, officialCategoriesCollected: state.officialCategoriesCollected ?? null, unavailableVideos: state.unavailableVideos || 0,
    },
    youtubeClassification: classification,
    classificationSummary: summary,
  };
}

module.exports = { requestYouTubeVerification, readYouTubeOnboardingStatus };
