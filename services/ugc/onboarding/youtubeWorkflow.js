'use strict';

const { fingerprintYouTubeId } = require('../policy/youtubeRetainedIdentity');
const { randomUUID } = require('node:crypto');
const Account = require('../../../models/UgcCreatorAccount');
const Creator = require('../../../models/UgcCreator');
const SyncPolicy = require('../../../models/UgcSyncPolicy');
const Execution = require('../../../models/UgcProviderExecution');
const { ingestExecution } = require('../ingestion/orchestrator');
const { nextWindowOpen } = require('../sync/cadence');
const { systemActorObjectId } = require('../financial/mode');

const PAGE_SIZE = 50;
const MAX_PAGES = 10000;
const REFRESH_MS = 7 * 86400000;
const LEASE_MS = 300000; // Saving a 50-video page has taken over two minutes in production.
const RETRY_MINUTES = [1, 5, 15, 60, 180];
const MAX_FAILURES = 6;
const NEEDS_ADMINISTRATOR = new Set(['invalid_api_key', 'authorization_failure', 'invalid_configuration',
  'youtube_channel_unavailable', 'account_not_found', 'duplicate_youtube_channel']);
const QUOTA = new Set(['quota_exhausted', 'rate_limited']);
const IN_FLIGHT = new Set(['queued', 'submitting', 'submitted', 'running', 'claim_rejected', 'stale_worker']);
// Written by the previous release, which blocked these permanently.
const LEGACY_BLOCKED = ['ambiguous_submission', 'timed_out'];
const eligible = {
  platform: 'youtube', status: 'active', deletionStatus: null,
  onboardingStage: { $ne: 'archived' },
};

async function runExecution(engine, account, state) {
  const operation = state.phase === 'uploads' ? 'youtube_uploads' : 'youtube_channel';
  const idempotencyKey = `youtube:${account._id}:${state.cycle}:${operation}:${state.page}:${state.retry || 0}`;
  let execution = await Execution.findOne({ idempotencyKey }).lean();
  if (!execution) {
    const result = await engine.createExecution({
      accountId: account._id, creatorId: account.creatorId, actorId: systemActorObjectId(),
      operation, idempotencyKey, unrestricted: true,
      ...(operation === 'youtube_uploads' ? {
        uploadsPlaylistId: state.uploadsPlaylistId, pageToken: state.pageToken || null, maxResults: PAGE_SIZE,
      } : {}),
    });
    if (!result.ok) return { code: result.code };
    execution = result.execution;
  }
  if (execution.status === 'queued') {
    await engine.submitExecution(execution._id, 'ugc-youtube-collection');
    execution = await engine.readExecution(execution._id);
  }
  if (execution?.status === 'succeeded') return { execution };
  return { code: execution?.error?.code || execution?.status || 'execution_unavailable' };
}

// A read whose process stopped or timed out still holds the one-active-execution slot. Close it so it can repeat.
async function releaseInterrupted(accountId, now) {
  await Execution.updateMany({
    accountId, platform: 'youtube',
    $or: [{ status: { $in: ['ambiguous_submission', 'timed_out'] } }, { status: 'submitting', leaseExpiresAt: { $lte: now } }],
  }, { $set: {
    status: 'failed', leaseToken: null, leaseExpiresAt: null, leaseOwner: null,
    settlementPending: false, pendingStatus: null, completedAt: now,
  } });
}

async function claimAccount(lease, now, accountId) {
  const query = {
    ...eligible,
    ...(accountId ? { _id: accountId } : {}),
    'youtubeCollection.verificationRequested': { $ne: false },
    $and: [
      { $or: [{ 'youtubeCollection.blocked': { $ne: true } },
        { 'youtubeCollection.code': { $in: LEGACY_BLOCKED }, 'youtubeCollection.failures': null },
        // A held slot is released by the execution engine, so it never needs an administrator.
        { 'youtubeCollection.code': 'duplicate_operation' }] },
      { $or: [{ 'youtubeCollection.nextAt': null }, { 'youtubeCollection.nextAt': { $lte: now } }] },
      { $or: [{ 'youtubeCollection.leaseUntil': null }, { 'youtubeCollection.leaseUntil': { $lte: now } }] },
    ],
  };
  const claim = (filter) => Account.findOneAndUpdate(filter, { $set: {
    'youtubeCollection.lease': lease,
    'youtubeCollection.leaseUntil': new Date(Date.now() + LEASE_MS),
    'youtubeCollection.blocked': false,
  } }, { new: true, sort: { 'youtubeCollection.lastStepAt': 1, _id: 1 } }).select('+youtubeChannelFingerprint').lean();
  // Accounts waiting for identity verification go before historical collection.
  return await claim({ ...query, identityStatus: { $ne: 'verified' } })
    || claim(query);
}

async function advanceYouTubeCollection({ engine, now = new Date(), accountId = null }) {
  if (!engine?.youtubePublicCollection) return { code: 'youtube_collection_disabled' };
  const lease = randomUUID();
  const account = await claimAccount(lease, now, accountId);
  if (!account) return { code: 'no_youtube_work' };
  const owned = { ...eligible, _id: account._id, 'youtubeCollection.lease': lease };
  const state = account.youtubeCollection || {};
  const checkpoint = (fields, extra = {}) => Account.updateOne(owned, { $set: {
    ...extra,
    ...Object.fromEntries(Object.entries(fields).map(([name, value]) => [`youtubeCollection.${name}`, value])),
  } });
  const defer = (code, minutes = 15, extra = {}) => checkpoint({
    code, status: 'blocked', nextAt: new Date(now.getTime() + minutes * 60000), ...extra,
  });
  // Every failure takes a new execution key, so a rejected or stale result is never replayed forever.
  const fail = async (code, stage = 'provider') => {
    const failures = (state.failures || 0) + 1;
    const blocked = NEEDS_ADMINISTRATOR.has(code) || (!QUOTA.has(code) && code !== 'duplicate_operation' && failures >= MAX_FAILURES);
    const minutes = RETRY_MINUTES[Math.min(failures, RETRY_MINUTES.length) - 1];
    await checkpoint({
      code, status: 'blocked', failureStage: stage, failures, blocked, retry: (state.retry || 0) + 1,
      nextAt: blocked ? null : new Date(now.getTime() + (QUOTA.has(code) ? Math.max(minutes, 60) : minutes) * 60000),
    });
    return { code };
  };
  try {
    const [creator, policy] = await Promise.all([
      Creator.exists({ _id: account.creatorId, status: 'active' }),
      SyncPolicy.findOne({ accountId: account._id }).lean(),
    ]);
    const administratorPreference = policy?.preferenceSource === 'administrator';
    if (!creator || policy?.paused || (!administratorPreference && account.onboardingStage === 'paused')) {
      await defer('account_paused');
      return { code: 'account_paused' };
    }
    const registrationOff = state.autoSyncEnabled === false || account.autoOnboarding?.autoSyncEnabled === false;
    if (administratorPreference ? !policy.enabled : (state.completedAt && (registrationOff || policy?.cadence === 'manual_only'))) {
      await defer('automatic_sync_disabled', 15);
      return { code: 'automatic_sync_disabled' };
    }
    if (!state.cycle || state.phase === 'complete') {
      const fullRefresh = !state.lastFullAt || now - new Date(state.lastFullAt) >= REFRESH_MS;
      const start = {
        cycle: randomUUID(), phase: 'profile', page: 0, pageToken: null, retry: 0, restarts: 0,
        stopVideoId: fullRefresh ? null : state.headVideoId || null,
        currentHeadVideoId: null, unavailableVideos: 0, pagesCollected: 0, officialCategoriesCollected: 0, status: 'processing', code: null,
      };
      Object.assign(state, start);
      const saved = await checkpoint(start);
      if (!saved.matchedCount) return { code: 'account_unavailable' };
    }
    await releaseInterrupted(account._id, now);
    const { execution, code } = await runExecution(engine, account, state);
    if (!execution) {
      if (code === 'youtube_invalid_page_token' && (state.restarts || 0) < 2) {
        await defer(code, 5, { cycle: randomUUID(), pageToken: null, page: 0, retry: 0, unavailableVideos: 0, restarts: (state.restarts || 0) + 1 });
        return { code };
      }
      if (code === 'youtube_invalid_page_token') {
        await defer(code, 5, { blocked: true });
        return { code };
      }
      if (IN_FLIGHT.has(code)) {
        await defer(code, 1);
        return { code };
      }
      return await fail(code);
    }
    if (state.phase === 'profile') {
      const profile = execution.result?.profile;
      const id = profile?.platformAccountId?.value;
      const playlist = profile?.uploadsPlaylistId?.value;
      if (!/^UC[A-Za-z0-9_-]{22}$/.test(id || '') || !/^UU[A-Za-z0-9_-]{22}$/.test(playlist || '')
        || (account.platformAccountId && account.platformAccountId !== id)
        || (account.youtubeChannelFingerprint && account.youtubeChannelFingerprint !== fingerprintYouTubeId(id))) {
        return await fail('youtube_channel_unavailable');
      }
      const verified = await checkpoint({}, {
        identityStatus: 'verified', platformAccountId: id, onboardingStage: 'active',
        'verification.displayName': profile.displayName?.value || '',
        'verification.biography': (profile.description?.value || '').slice(0, 500),
        'verification.profileImageRef': profile.avatarUrl?.value || '',
        'verification.reportedUsername': profile.handle?.value || '',
      });
      if (!verified.matchedCount) return { code: 'account_unavailable' };
      const ingestion = await ingestExecution(execution._id);
      if (!ingestion.ok) {
        await fail(ingestion.code || 'youtube_profile_ingestion_failed', 'persistence');
        return { code: 'youtube_profile_ingestion_failed' };
      }
      await checkpoint({
        phase: 'uploads', uploadsPlaylistId: playlist, status: 'processing', code: null, nextAt: now,
        failures: 0, failureStage: null, retry: 0,
        verificationCompletedAt: state.verificationCompletedAt || now,
      }, { youtubeMetadataRedactedAt: null });
      return { code: 'youtube_verified' };
    }

    const result = execution.result || {};
    if ((result.content || []).length) {
      const ingestion = await ingestExecution(execution._id);
      if (!ingestion.ok) {
        await fail(ingestion.code || 'youtube_video_ingestion_failed', 'persistence');
        return { code: 'youtube_video_ingestion_failed' };
      }
    }
    const ids = (result.content || []).map((item) => item.platformContentId?.value).filter(Boolean);
    const currentHeadVideoId = state.currentHeadVideoId || ids[0] || null;
    const unavailableVideos = (state.unavailableVideos || 0) + (Array.isArray(result.missingVideoIds) ? result.missingVideoIds.length : 0);
    const officialCategoriesCollected = (state.officialCategoriesCollected || 0)
      + (result.content || []).filter((item) => item.officialCategory?.status === 'available').length;
    const reachedPreviousHead = state.stopVideoId && ids.includes(state.stopVideoId);
    const next = reachedPreviousHead ? null : result.pagination?.nextPageToken || null;
    if (next && (next === state.pageToken || state.page + 1 >= MAX_PAGES)) {
      await defer('youtube_pagination_limit', 60, { blocked: true, status: 'partial' });
      return { code: 'youtube_pagination_limit' };
    }
    if (next) {
      await checkpoint({ pageToken: next, currentHeadVideoId, unavailableVideos, officialCategoriesCollected, page: state.page + 1, retry: 0, failures: 0, failureStage: null, pagesCollected: (state.pagesCollected || 0) + 1, nextAt: now, status: 'processing', code: null });
    } else {
      await checkpoint({
        phase: 'complete', officialCategoriesCollected, pagesCollected: (state.pagesCollected || 0) + 1, status: unavailableVideos ? 'partial' : 'completed', completedAt: now, pageToken: null, unavailableVideos,
        headVideoId: currentHeadVideoId,
        ...(!reachedPreviousHead ? { lastFullAt: now } : {}),
        nextAt: nextWindowOpen(new Date(now.getTime() + 1)).open, code: null, failures: 0, failureStage: null, retry: 0,
      });
    }
    return { code: next ? 'youtube_page_collected' : 'youtube_collection_completed' };
  } catch (error) {
    const code = error.code === 11000 ? 'duplicate_youtube_channel' : 'youtube_collection_failed';
    return await fail(code, 'persistence');
  } finally {
    await Account.updateOne({ _id: account._id, 'youtubeCollection.lease': lease }, {
      $set: { 'youtubeCollection.lastStepAt': now },
      $unset: { 'youtubeCollection.lease': 1, 'youtubeCollection.leaseUntil': 1 },
    });
  }
}

module.exports = { advanceYouTubeCollection };
