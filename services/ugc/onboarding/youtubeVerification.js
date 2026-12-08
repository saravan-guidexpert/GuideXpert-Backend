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

const QUOTA = new Set(['quota_exhausted', 'rate_limited']);

// What the administrator sees for each stored failure. Provider messages are never passed through.
const FAILURES = {
  youtube_channel_unavailable: ['Channel not found', 'YouTube returned no public channel for this URL or handle. Check it, then retry.'],
  account_not_found: ['Channel not found', 'YouTube returned no public channel for this URL or handle. Check it, then retry.'],
  invalid_api_key: ['Invalid API credentials', 'The server YouTube API key was rejected. An administrator must correct it, then retry.'],
  authorization_failure: ['Administrator action required', 'The YouTube Data API is disabled or restricted for the server key.'],
  invalid_configuration: ['Administrator action required', 'The server YouTube configuration is incomplete.'],
  duplicate_youtube_channel: ['Administrator action required', 'This channel is already registered on another account.'],
  quota_exhausted: ['Quota exhausted', 'The YouTube API quota is used up for now.'],
  rate_limited: ['Quota exhausted', 'YouTube is limiting requests for now.'],
  temporary_provider_failure: ['Temporary provider failure', 'YouTube did not answer in time.'],
  ambiguous_submission: ['Temporary provider failure', 'YouTube did not answer in time.'],
  timed_out: ['Temporary provider failure', 'YouTube did not answer in time.'],
  invocation_budget: ['Temporary provider failure', 'The check ran out of time.'],
};

function failureView(state) {
  if (!state.code || ['account_paused', 'automatic_sync_disabled'].includes(state.code)) return null;
  const [title, message] = state.failureStage === 'persistence' && !FAILURES[state.code]
    ? ['Database persistence failed', 'The channel was found but could not be saved.']
    : FAILURES[state.code] || ['YouTube API unavailable', 'YouTube returned a response that could not be used.'];
  const nextRetryAt = !state.blocked && state.nextAt ? new Date(state.nextAt).toISOString() : null;
  return { title, message: `${message} ${nextRetryAt ? 'Recovery is scheduled.' : 'Administrator action is required.'}`, nextRetryAt };
}

// A quota or rate limit wait is respected even when someone clicks again.
function waitingOnQuota(state, now) {
  return QUOTA.has(state.code) && state.nextAt && new Date(state.nextAt) > now;
}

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
  const state = account.youtubeCollection || {};
  return ['failed', 'queued'].includes(verificationStatus(account, now))
    && Boolean(state.code) && !waitingOnQuota(state, now);
}

async function requestYouTubeVerification(actorId, id, now = new Date(), { createEngine } = {}) {
  if (!isValidObjectId(id)) return null;
  const account = await Account.findOne({ _id: id, platform: 'youtube' }).lean();
  if (!account) return null;
  const unavailable = { ok: false, code: 'account_unavailable', message: 'This YouTube account is unavailable.' };
  if (account.status !== 'active' || account.deletionStatus || account.onboardingStage === 'archived'
    || !(await Creator.exists({ _id: account.creatorId, status: 'active' }))) return unavailable;
  const state = account.youtubeCollection || {};
  const result = (row, providerRequests = 0) => ({
    ok: true, stage: verificationStatus(row, now), providerRequests, failure: failureView(row.youtubeCollection || {}),
  });
  const verified = isVerified(account);
  const leased = state.leaseUntil && new Date(state.leaseUntil) > now;
  // Duplicate clicks, finished accounts and quota waits change nothing.
  if (leased || waitingOnQuota(state, now) || (verified && !state.blocked)) return result(account);
  const saved = await withAccountWrite(id, async (session) => {
    if (!(await Creator.exists({ _id: account.creatorId, status: 'active' }).session(session))) return null;
    return Account.findOneAndUpdate({
      _id: id, platform: 'youtube', status: 'active', deletionStatus: null,
      onboardingStage: { $ne: 'archived' },
      $or: [{ 'youtubeCollection.leaseUntil': null }, { 'youtubeCollection.leaseUntil': { $lte: now } }],
    }, {
      $set: {
        updatedBy: actorId, 'youtubeCollection.verificationRequested': true, 'youtubeCollection.nextAt': now,
        'youtubeCollection.blocked': false, 'youtubeCollection.failures': 0, 'youtubeCollection.code': null,
        'youtubeCollection.status': 'queued',
        // A failed attempt is never replayed. Verification starts a new cycle; collection keeps its page.
        ...(state.code ? (verified ? { 'youtubeCollection.retry': (state.retry || 0) + 1 }
          : { 'youtubeCollection.cycle': null }) : {}),
      },
    }, { new: true, session }).lean();
  });
  let providerRequests = 0;
  const engine = saved && !verified ? await createEngine?.() : null;
  if (engine?.youtubePublicCollection) {
    // The same durable step the dispatcher runs, awaited here. If it is cut short, the dispatcher resumes it.
    const { advanceYouTubeCollection } = require('./youtubeWorkflow');
    const step = await advanceYouTubeCollection({ engine, now, accountId: saved._id });
    if (step.code !== 'no_youtube_work') providerRequests = 1;
  }
  const current = await Account.findOne({ _id: id, platform: 'youtube', status: 'active', deletionStatus: null }).lean();
  return current ? result(current, providerRequests) : unavailable;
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
    operation: { status: operation, retryable: canRetry(account, now), code: state.code || null, ...(verified ? {} : failureView(state)) },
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
