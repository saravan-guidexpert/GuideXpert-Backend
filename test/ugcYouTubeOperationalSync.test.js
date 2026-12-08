'use strict';

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');
const UgcContent = require('../models/UgcContent');
const UgcAccountMetricSnapshot = require('../models/UgcAccountMetricSnapshot');
const UgcSyncPolicy = require('../models/UgcSyncPolicy');
const creators = require('../services/ugc/creatorService');
const { authorizePolicy } = require('../services/ugc/sync/policy');
const { verifyWithFixture, collectWithFixture } = require('../services/ugc/operations/onboarding');
const { createYouTubeAdapter, createLiveYouTubeAdapter } = require('../services/ugc/providers/youtube/adapter');
const { createExecutionEngine } = require('../services/ugc/execution/engine');
const { createBudgetPolicy } = require('../services/ugc/execution/policy');
const {
  APPROVAL_TOKEN,
  APPROVED_KEY_SUFFIX,
  CHANNEL_ID,
  UPLOADS_PLAYLIST_ID,
  createOneShotTransport,
  runYouTubeOperationalSync,
} = require('../scripts/ugcYouTubeOperationalSync');

const PROFILE_URL = 'https://www.youtube.com/@adityamusic';

function youtubeAdapter(state) {
  return createYouTubeAdapter({
    request: async (options) => {
      state.calls.push(options);
      if (String(options.path).includes('/search')) throw new Error('search.list is not used');
      if (String(options.path).endsWith('/channels')) {
        return {
          status: 200,
          body: {
            items: [{
              id: CHANNEL_ID,
              snippet: { title: 'Aditya Music', customUrl: '@adityamusic', description: 'Channel' },
              statistics: { subscriberCount: '37100000', viewCount: '41486344812', videoCount: '34005', hiddenSubscriberCount: false },
              contentDetails: { relatedPlaylists: { uploads: UPLOADS_PLAYLIST_ID } },
            }],
          },
        };
      }
      if (String(options.path).endsWith('/playlistItems')) {
        return { status: 200, body: { items: [{ contentDetails: { videoId: 'video-known' } }] } };
      }
      return {
        status: 200,
        body: {
          items: [{
            id: 'video-known',
            snippet: { title: 'Known video', channelId: CHANNEL_ID, publishedAt: '2026-11-30T11:00:40.000Z', description: 'Description' },
            contentDetails: { duration: 'PT37S' },
            statistics: { viewCount: '568', likeCount: '9', commentCount: '0' },
            status: { privacyStatus: 'public', uploadStatus: 'processed' },
          }],
        },
      };
    },
  });
}

describe('YouTube operational synchronization preparation', { timeout: 180000, concurrency: 1 }, () => {
  let mongo;
  let adminId;
  const now = () => new Date('2026-12-02T12:00:00.000Z');

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_youtube_operational' });
    adminId = new mongoose.Types.ObjectId();
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  test('recovers Manu and separates approved durable AI genres from official categories', async (t) => {
    const { advanceYouTubeCollection } = require('../services/ugc/onboarding/youtubeWorkflow');
    const Account = require('../models/UgcCreatorAccount');
    await Account.init();
    const channel = 'UCbbbbbbbbbbbbbbbbbbbbbb';
    const playlist = 'UUbbbbbbbbbbbbbbbbbbbbbb';
    const { configureSchedule } = require('../services/ugc/onboarding/schedule');
    const creator = await creators.createCreator(adminId, { displayName: 'Manu' });
    const { requestYouTubeVerification } = require('../services/ugc/onboarding/youtubeVerification');
    const { readOnboardingStatus } = require('../services/ugc/onboarding/registration');
    const link = { profileUrl: 'https://www.youtube.com/@manu.crea8', deferYouTubeVerification: true };
    const account = await creators.createAccount(adminId, creator.id, link);
    assert.equal((await creators.createAccount(adminId, creator.id, link)).id, account.id);
    const Settings = require('../models/UgcAutomationSettings');
    const Attempt = require('../models/UgcClassificationAttempt');
    const Classification = require('../models/UgcContentClassification');
    const { runYouTubeClassification } = require('../services/ugc/classification/youtubeQueue');
    const { DERIVED_POLICY_VERSION, PROJECT_ID, API_CLIENT } = require('../services/ugc/policy/capabilities');
    const capability = { UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED: 'true' };
    const { readCreatorGenrePortfolio } = require('../services/ugc/analytics');
    const oldFlag = process.env.UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED;
    t.after(async () => {
      if (oldFlag === undefined) delete process.env.UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED;
      else process.env.UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED = oldFlag;
      await Settings.deleteOne({ key: 'global' });
    });
    const pages = [];
    let quotaExhausted = false;
    let channelRequests = 0;
    let channelAvailable = false;
    let scheduledRound = false;
    let hideSecondVideo = false;
    const youtube = createYouTubeAdapter({
      resolveCategories: true,
      request: async ({ path, query }) => {
        const reply = (items, nextPageToken) => ({ status: 200, body: { items, nextPageToken } });
        if (path.endsWith('/channels')) {
          channelRequests += 1;
          if (!channelAvailable) return reply([]);
          assert.ok(query.forHandle === 'manu.crea8' || query.forHandle === '@manu.crea8' || query.id === channel);
          return reply([{
          id: channel, snippet: { title: 'Background fixture' },
          statistics: { hiddenSubscriberCount: true, viewCount: '20', videoCount: '2' },
          contentDetails: { relatedPlaylists: { uploads: playlist } },
          }]);
        }
        if (path.endsWith('/playlistItems')) {
          assert.equal(query.maxResults, 50);
          pages.push(query.pageToken || null);
          if (scheduledRound) {
            const ids = query.pageToken ? ['workflow-1'] : Array.from({ length: 7 }, (_, index) => `new-${index}`);
            return reply(ids.map((videoId) => ({ contentDetails: { videoId } })), query.pageToken ? 'older-unused' : 'overlap-page');
          }
          if (query.pageToken && !quotaExhausted) {
            quotaExhausted = true;
            return { status: 403, body: { error: { errors: [{ reason: 'quotaExceeded' }] } } };
          }
          return reply([{ contentDetails: { videoId: query.pageToken ? 'workflow-2' : 'workflow-1' } }],
            query.pageToken ? undefined : 'second-page');
        }
        if (path.endsWith('/videoCategories')) return reply([{ id: '27', snippet: { title: 'Education' } }]);
        return reply(query.id.split(',').filter((id) => !hideSecondVideo || id !== 'workflow-2').map((id) => ({
          id,
          snippet: {
            title: 'Learning mathematics through worked examples',
            description: 'This education tutorial teaches students algebra with worked classroom examples. Practice solving linear equations step by step and check each answer.',
            channelId: channel, categoryId: '27', publishedAt: now().toISOString(),
          },
          contentDetails: { duration: 'PT37S' }, statistics: { viewCount: '5' },
          status: { privacyStatus: 'public', uploadStatus: 'processed' },
        })));
      },
    });
    let observedAt = now();
    const engine = createExecutionEngine({ youtube, unrestricted: true, now: () => observedAt });
    engine.youtubePublicCollection = true;
    assert.equal((await readOnboardingStatus(account.id)).operation.status, 'not_started');
    assert.equal((await advanceYouTubeCollection({ engine, now: now() })).code, 'no_youtube_work');
    assert.equal(channelRequests, 0);
    const queue = () => requestYouTubeVerification(adminId, account.id, now());
    assert.deepEqual((await Promise.all([queue(), queue()])).map((result) => result.stage), ['queued', 'queued']);
    assert.equal((await readOnboardingStatus(account.id)).identity.verified, false);
    assert.equal((await advanceYouTubeCollection({ engine, now: now() })).code, 'youtube_channel_unavailable');
    assert.equal((await readOnboardingStatus(account.id)).operation.retryable, true);
    assert.equal(channelRequests, 1);
    assert.equal((await advanceYouTubeCollection({ engine, now: now() })).code, 'no_youtube_work');
    channelAvailable = true;
    assert.deepEqual((await Promise.all([queue(), queue()])).map((result) => result.stage), ['queued', 'queued']);
    assert.equal((await advanceYouTubeCollection({ engine, now: now() })).code, 'youtube_verified');
    assert.equal(channelRequests, 2);
    const verification = await readOnboardingStatus(account.id);
    assert.equal(verification.identity.verified, true);
    assert.equal(verification.identity.canonicalProfileUrl, `https://www.youtube.com/channel/${channel}`);
    assert.equal(verification.youtubeClassification, 'approval_pending');
    assert.equal((await queue()).stage, 'verified');
    assert.equal((await advanceYouTubeCollection({ engine, now: now() })).code, 'youtube_page_collected');
    assert.equal((await Account.findById(account.id).lean()).youtubeCollection.pageToken, 'second-page');
    assert.equal((await advanceYouTubeCollection({ engine, now: now() })).code, 'quota_exhausted');
    const deferred = await Account.findById(account.id).lean();
    assert.equal(deferred.youtubeCollection.pageToken, 'second-page');
    assert.equal((await advanceYouTubeCollection({ engine, now: now() })).code, 'no_youtube_work');
    assert.equal((await advanceYouTubeCollection({ engine, now: deferred.youtubeCollection.nextAt })).code, 'youtube_collection_completed');
    assert.deepEqual(pages, [null, 'second-page', 'second-page']);
    const videos = await UgcContent.find({ ownerPlatformAccountId: channel }).lean();
    assert.equal(videos.length, 2);
    assert.ok(videos.every((video) => video.officialCategory?.label === 'Education'));
    assert.equal((await runYouTubeClassification({ env: capability, now: now(), provider: 'mock' })).code, 'youtube_categorization_unavailable');
    assert.equal(await Attempt.countDocuments({ platform: 'youtube' }), 0);
    process.env.UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED = 'true';
    const approval = {
      source: 'youtube_written_approval', evidenceRef: 'fixture-only', approvedOn: '2026-11-30T00:00:00.000Z',
      policyVersion: DERIVED_POLICY_VERSION, projectId: PROJECT_ID, apiClient: API_CLIENT,
      derivedAnalytics: true, useCases: ['content_categorization'],
    };
    await Settings.create({ key: 'global', youtubeApproval: approval });
    // One at a time keeps this scenario exact; the default batch is bounded separately below.
    const backfill = await runYouTubeClassification({ now: now(), provider: 'mock', limit: 1 });
    assert.equal(backfill.queued, 2);
    assert.equal(backfill.processed, 1);
    const classified = await Classification.findOne({ platform: 'youtube', active: true }).lean();
    assert.equal(classified.evidenceMode, 'metadata_only');
    assert.equal(classified.provider, 'mock');
    assert.equal(classified.modelCalled, false);
    assert.notEqual(classified.primaryGenre, 'unclassified');
    const portfolioInput = { creatorId: creator.id, now };
    // Approved AI genres appear beside the official categories, never inside the Instagram portfolio.
    const portfolio = (await readCreatorGenrePortfolio(portfolioInput)).genrePortfolio;
    assert.equal(portfolio.aiScope, false);
    assert.equal(portfolio.classified, 0);
    assert.equal(portfolio.views.sum, null);
    assert.equal(portfolio.youtube.source, 'youtube');
    assert.deepEqual(portfolio.youtube.categories, [{ label: 'Education', count: 2 }]);
    assert.equal(portfolio.youtube.ai.classified, 1);
    assert.deepEqual(portfolio.youtube.ai.distribution.map((row) => [row.genre, row.count, 'percentage' in row]), [[classified.primaryGenre, 1, false]]);
    await Classification.updateOne({ _id: classified._id }, { $set: { subgenre: 'Linear equations' } });
    assert.deepEqual((await readCreatorGenrePortfolio(portfolioInput)).genrePortfolio.youtube.ai.subgenres.map((row) => [row.subgenre, row.count]), [['Linear equations', 1]]);
    await Settings.updateOne({ key: 'global' }, { $addToSet: { 'youtubeApproval.useCases': 'custom_channel_scores_and_ratios' } });
    const review = await require('../services/ugc/classification/review').reviewClassification({
      classificationId: classified._id, reviewerId: String(adminId), action: 'approve', now: now(),
    });
    assert.equal(review.classification.reviewStatus, 'approved');
    assert.equal((await readCreatorGenrePortfolio(portfolioInput)).genrePortfolio.youtube.ai.distribution[0].percentage, 100);
    const { runClassificationPass } = require('../services/ugc/classification/lifecycle');
    const { mockClassify } = require('../services/ugc/classification/gemini');
    const { evidenceFromStoredContent } = require('../services/ugc/classification/evidence');
    const pending = await Attempt.findOne({ platform: 'youtube', status: 'pending' }).lean();
    const metadata = evidenceFromStoredContent(await UgcContent.findById(pending.contentId).lean()).evidence;
    const output = mockClassify(metadata);
    let sends = 0;
    const runProvider = (at) => runClassificationPass({
      env: { ...capability, UGC_OPENAI_API_KEY: 'sk-fixture-only' },
      now: at, provider: 'openai', platform: 'youtube', limit: 1,
      fetch: async (url, request) => {
        sends += 1;
        assert.equal(String(url), 'https://api.openai.com/v1/responses');
        assert.equal(request.method, 'POST');
        const body = JSON.parse(request.body);
        assert.equal(body.store, false);
        assert.doesNotMatch(JSON.stringify(body.input), /"type":"input_image"/);
        if (sends === 1) return new Response(JSON.stringify({ error: { type: 'rate_limit_error' } }), {
          status: 429, headers: { 'retry-after': '1' },
        });
        return new Response(JSON.stringify({
          id: 'resp_youtube_fixture', status: 'completed',
          output: [{ content: [{ type: 'output_text', text: JSON.stringify(output) }] }],
          usage: { input_tokens: 50, output_tokens: 25 },
        }));
      },
    });
    assert.equal((await runProvider(now())).code, 'rate_limited');
    assert.equal((await runProvider(now())).processed, 0);
    assert.equal(sends, 1);
    const deferredAttempt = await Attempt.findById(pending._id).lean();
    assert.equal(deferredAttempt.submissionStarted, false);
    assert.equal((await runProvider(deferredAttempt.queueNextAt)).providerCalls, 1);
    assert.equal(sends, 2);
    const paidFixture = await Classification.findOne({ contentId: pending.contentId, active: true }).lean();
    assert.equal(paidFixture.provider, 'openai');
    assert.equal(paidFixture.evidenceMode, 'metadata_only');

    const saved = await Account.findById(account.id).lean();
    assert.equal(saved.identityStatus, 'verified');
    assert.ok(saved.youtubeCollection.nextAt > now());
    const due = saved.youtubeCollection.nextAt;
    scheduledRound = true;
    assert.equal((await advanceYouTubeCollection({ engine, now: due })).code, 'youtube_verified');
    assert.equal((await advanceYouTubeCollection({ engine, now: due })).code, 'youtube_page_collected');
    assert.equal((await advanceYouTubeCollection({ engine, now: due })).code, 'youtube_collection_completed');
    assert.deepEqual(pages.slice(-2), [null, 'overlap-page']);
    assert.equal(await UgcContent.countDocuments({ ownerPlatformAccountId: channel }), 9);
    assert.equal(await Attempt.countDocuments({ platform: 'youtube', queueSource: 'new_post' }), 7);
    // The dedicated run clears several queued videos in one invocation, once each.
    const { handleYouTubeGenreRequest } = require('../services/ugc/sync/scheduledHttp');
    const genreRun = () => handleYouTubeGenreRequest({
      env: { ...capability, UGC_ENABLED: 'true', UGC_DISPATCHER_ENABLED: 'true', UGC_SCHEDULED_SIMULATION: 'fixture' }, now: due,
    });
    const first = (await genreRun()).body;
    assert.equal(first.processed, 7, JSON.stringify(first));
    assert.equal((await genreRun()).body.code, 'no_work');
    assert.equal(await Classification.countDocuments({ platform: 'youtube', active: true }), 9);
    await Settings.updateOne({ key: 'global' }, { $set: { 'youtubeApproval.revokedAt': due } });
    assert.equal((await genreRun()).body.code, 'youtube_categorization_unavailable');
    assert.equal((await runYouTubeClassification({ now: due, provider: 'mock' })).processed, 0);
    assert.equal(await Classification.countDocuments({ platform: 'youtube' }), 9);
    assert.equal((await readCreatorGenrePortfolio(portfolioInput)).genrePortfolio.classified, 0);
    assert.equal((await readCreatorGenrePortfolio(portfolioInput)).genrePortfolio.youtube.ai, undefined);
    const afterSync = await Account.findById(account.id).lean();
    await Account.updateOne({ _id: account.id }, { $set: { 'youtubeCollection.autoSyncEnabled': false } });
    assert.equal((await advanceYouTubeCollection({ engine, now: afterSync.youtubeCollection.nextAt })).code, 'automatic_sync_disabled');
    const disabled = await Account.findById(account.id).lean();
    const configure = (enabled, paused = false) => configureSchedule(adminId, account.id, {
      enabled, paused, cadence: enabled ? 'twice_daily_ist' : 'manual_only',
    });
    assert.equal((await configure(true, true)).code, 'paused');
    assert.equal((await creators.getCreator(creator.id)).accounts[0].automaticSynchronization, 'paused');
    assert.equal((await advanceYouTubeCollection({ engine, now: disabled.youtubeCollection.nextAt })).code, 'account_paused');
    const paused = await Account.findById(account.id).lean();
    assert.equal((await configure(false)).code, 'disabled');
    assert.equal((await advanceYouTubeCollection({ engine, now: paused.youtubeCollection.nextAt })).code, 'automatic_sync_disabled');
    const off = await Account.findById(account.id).lean();
    assert.equal((await configure(true)).code, 'scheduled');
    assert.equal((await creators.getCreator(creator.id)).accounts[0].automaticSynchronization, 'enabled');
    assert.equal((await advanceYouTubeCollection({ engine, now: off.youtubeCollection.nextAt })).code, 'youtube_verified');

    // The weekly full refresh encounters an unavailable video previously stored.
    const older = await UgcContent.findOne({ ownerPlatformAccountId: channel, platformContentId: 'workflow-2' }).lean();
    assert.ok(older);
    observedAt = new Date(now().getTime() + 8 * 86400000);
    await Account.updateOne({ _id: account.id }, { $set: {
      'youtubeCollection.phase': 'complete', 'youtubeCollection.nextAt': observedAt,
    } });
    scheduledRound = false;
    hideSecondVideo = true;
    assert.equal((await advanceYouTubeCollection({ engine, now: observedAt })).code, 'youtube_verified');
    assert.equal((await advanceYouTubeCollection({ engine, now: observedAt })).code, 'youtube_page_collected');
    assert.equal((await advanceYouTubeCollection({ engine, now: observedAt })).code, 'youtube_collection_completed');
    const refreshed = await Account.findById(account.id).lean();
    assert.equal(refreshed.youtubeCollection.status, 'partial');
    assert.equal(refreshed.youtubeCollection.unavailableVideos, 1);
    assert.deepEqual((await UgcContent.findById(older._id).lean()).lastObservedAt, older.lastObservedAt);
    assert.ok((await UgcContent.findOne({ ownerPlatformAccountId: channel, platformContentId: 'workflow-1' }).lean()).lastObservedAt > older.lastObservedAt);
    assert.equal((await configure(true, true)).code, 'paused');
    const { runRetentionSimulation } = require('../services/ugc/policy/retentionService');
    const expiry = new Date(older.lastObservedAt.getTime() + 30 * 86400000 + 1);
    const cleanup = await runRetentionSimulation({ now: expiry, timeLimitMs: 8000 });
    assert.equal(cleanup.executed, true);
    // The simulator processes bounded batches, and other older uploads may sort first.
    for (let pass = 0; pass < 3 && await UgcContent.exists({ _id: older._id }); pass += 1) {
      await runRetentionSimulation({ now: expiry, timeLimitMs: 8000 });
    }
    assert.equal(await UgcContent.exists({ _id: older._id }), null);
    assert.ok(await UgcContent.exists({ ownerPlatformAccountId: channel, platformContentId: 'workflow-1' }));
    assert.equal(await Attempt.countDocuments({ contentId: older._id }), 0);
    await Account.updateOne({ _id: account.id }, { $set: { status: 'archived', 'youtubeCollection.nextAt': now() } });
    const legacyCreator = await creators.createCreator(adminId, { displayName: 'Legacy pending' });
    const legacy = await creators.createAccount(adminId, legacyCreator.id, { profileUrl: 'https://www.youtube.com/@legacy-fixture' });
    assert.equal((await readOnboardingStatus(legacy.id)).operation.status, 'queued');
    assert.equal((await requestYouTubeVerification(adminId, legacy.id, now())).stage, 'queued');
    await Account.updateOne({ _id: legacy.id }, { $set: {
      status: 'archived', 'youtubeCollection.blocked': true, 'youtubeCollection.code': 'ambiguous_submission',
    } });
    assert.equal((await requestYouTubeVerification(adminId, legacy.id, now())).code, 'account_unavailable');

    assert.equal((await advanceYouTubeCollection({ engine, now: saved.youtubeCollection.nextAt })).code, 'no_youtube_work');
  });

  test('propagates the uploads playlist from the channel result into a later content refresh', async () => {
    const creator = await creators.createCreator(adminId, { displayName: 'YouTube fixture' });
    const account = await creators.createAccount(adminId, creator.id, { profileUrl: PROFILE_URL });
    const verified = await verifyWithFixture({
      accountId: account.id,
      resolved: { source: 'fixture', platform: 'youtube', platformAccountId: CHANNEL_ID },
    });
    assert.equal(verified.state, 'verified');
    const state = { calls: [] };
    const engine = createExecutionEngine({
      dailyLimitUsd: 1,
      dailyQuotaUnits: 10,
      now,
      leaseMs: 30000,
      pollIntervalMs: 60000,
      invocationBudgetMs: 25000,
      youtube: youtubeAdapter(state),
    });
    const budget = createBudgetPolicy({ dailyLimitUsd: 1, dailyQuotaUnits: 10 });
    const blocked = await collectWithFixture({
      accountId: account.id,
      actorId: adminId,
      engine,
      budget,
      now,
      scope: 'content',
    });
    assert.equal(blocked.code, 'playlist_unavailable');
    assert.equal(state.calls.length, 0);

    const collected = await collectWithFixture({
      accountId: account.id,
      actorId: adminId,
      engine,
      budget,
      now,
      scope: 'full',
    });
    const policy = await UgcSyncPolicy.findOne({ accountId: account.id }).lean();
    const video = await UgcContent.findOne({ platformContentId: 'video-known' }).lean();
    const snapshot = await UgcAccountMetricSnapshot.findOne({ accountId: account.id }).lean();
    const playlistCall = state.calls.find((call) => String(call.path).endsWith('/playlistItems'));
    assert.equal(collected.status, 'completed');
    assert.equal(policy.uploadsPlaylistId, UPLOADS_PLAYLIST_ID);
    assert.equal(playlistCall.query.playlistId, UPLOADS_PLAYLIST_ID);
    assert.equal(playlistCall.query.maxResults, 5);
    assert.equal(state.calls.some((call) => String(call.path).includes('/search')), false);
    assert.equal(video.shortsClassification.availability, 'unsupported');
    assert.equal(video.durationSeconds.value, 37);
    assert.equal(snapshot.subscriberCount.value, 37100000);
    assert.equal(state.calls.filter((call) => String(call.path).endsWith('/channels')).length, 1);

    const refreshed = await collectWithFixture({
      accountId: account.id,
      actorId: adminId,
      engine,
      budget,
      now,
      scope: 'content',
      workerId: 'content-refresh',
    });
    assert.equal(refreshed.status, 'completed');
    assert.equal(state.calls.filter((call) => String(call.path).endsWith('/channels')).length, 1);
    assert.equal(state.calls.filter((call) => String(call.path).endsWith('/playlistItems')).at(-1).query.playlistId, UPLOADS_PLAYLIST_ID);
  });

  test('stores only a provider-shaped uploads playlist on the synchronization policy', async () => {
    const creator = await creators.createCreator(adminId, { displayName: 'Playlist policy' });
    const account = await creators.createAccount(adminId, creator.id, { profileUrl: 'https://www.youtube.com/@playlistpolicy' });
    const rejected = await authorizePolicy(account.id, { enabled: false, uploadsPlaylistId: 'not-a-playlist' });
    assert.equal(rejected.policy.uploadsPlaylistId, null);
    const stored = await authorizePolicy(account.id, { enabled: false, uploadsPlaylistId: UPLOADS_PLAYLIST_ID });
    assert.equal(stored.policy.uploadsPlaylistId, UPLOADS_PLAYLIST_ID);
    const kept = await authorizePolicy(account.id, { enabled: false, maxContentItems: 5 });
    assert.equal(kept.policy.uploadsPlaylistId, UPLOADS_PLAYLIST_ID);
  });
});

function lockPath() {
  return path.join(os.tmpdir(), `youtube-6b1-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
}

function approvedEnv(overrides = {}) {
  return {
    YOUTUBE_API_KEY: `synthetic-secret-marker-${APPROVED_KEY_SUFFIX}`,
    UGC_YOUTUBE_PROJECT_QUOTA_VERIFIED: 'true',
    UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED: 'false',
    UGC_EXTENDED_HISTORY_ENABLED: 'false',
    UGC_LIVE_SYNC_ENABLED: 'false',
    ...overrides,
  };
}

function channelBody(overrides = {}) {
  return {
    items: [{
      id: CHANNEL_ID,
      snippet: { customUrl: '@adityamusic', title: 'Aditya Music' },
      contentDetails: { relatedPlaylists: { uploads: UPLOADS_PLAYLIST_ID } },
      ...overrides,
    }],
  };
}

function responseFor(url) {
  const pathname = new URL(url).pathname;
  if (pathname.endsWith('/channels')) return channelBody();
  if (pathname.endsWith('/playlistItems')) {
    return { items: ['video-1', 'video-2'].map((id) => ({ contentDetails: { videoId: id } })) };
  }
  return {
    items: ['video-1', 'video-2'].map((id) => ({
      id,
      snippet: { title: id, channelId: CHANNEL_ID },
      contentDetails: { duration: 'PT37S' },
      statistics: { viewCount: '1' },
      status: { privacyStatus: 'public' },
    })),
  };
}

describe('YouTube one-shot live transport readiness', () => {
  test('dry-run reports the owner evidence and does not create a lock or call YouTube', async () => {
    const file = lockPath();
    let calls = 0;
    const report = await runYouTubeOperationalSync({
      env: approvedEnv({ UGC_YOUTUBE_PROJECT_QUOTA_VERIFIED: undefined }),
      lockPath: file,
      transport() {
        calls += 1;
        return { status: 200, body: {} };
      },
    });
    assert.equal(report.ok, true);
    assert.equal(report.executed, false);
    assert.equal(report.mode, 'dry-run');
    assert.equal(report.project.projectId, 'guidexpert-ugc');
    assert.equal(report.project.dailySharedQuota, 10000);
    assert.equal(report.project.displayedUsageUnits, 0);
    assert.equal(report.project.billing, 'disabled');
    assert.equal(report.project.quotaAttestation, 'absent');
    assert.equal(report.liveExecution, 'not_started');
    assert.equal(report.plan.maxRequests, 3);
    assert.equal(calls, 0);
    assert.equal(fs.existsSync(file), false);
  });

  test('refuses a missing approval, quota attestation, key suffix, or enabled live flag before any request', async () => {
    const file = lockPath();
    let calls = 0;
    const transport = () => {
      calls += 1;
      return { status: 200, body: channelBody() };
    };
    const unapproved = await runYouTubeOperationalSync({ env: approvedEnv(), execute: true, approval: 'no', transport, lockPath: file });
    const unverified = await runYouTubeOperationalSync({
      env: approvedEnv({ UGC_YOUTUBE_PROJECT_QUOTA_VERIFIED: undefined }),
      execute: true,
      approval: APPROVAL_TOKEN,
      transport,
      lockPath: file,
    });
    const wrongKey = await runYouTubeOperationalSync({
      env: approvedEnv({ YOUTUBE_API_KEY: 'synthetic-secret-marker-xxxx' }),
      execute: true,
      approval: APPROVAL_TOKEN,
      transport,
      lockPath: file,
    });
    const liveFlag = await runYouTubeOperationalSync({
      env: approvedEnv({ UGC_LIVE_SYNC_ENABLED: 'true' }),
      execute: true,
      approval: APPROVAL_TOKEN,
      transport,
      lockPath: file,
    });
    assert.equal(unapproved.code, 'approval_required');
    assert.equal(unverified.code, 'project_quota_unverified');
    assert.equal(wrongKey.code, 'api_key_suffix_not_approved');
    assert.equal(liveFlag.code, 'live_sync_flag_not_disabled');
    assert.equal(calls, 0);
    assert.equal(fs.existsSync(file), false);
  });

  test('sends exactly three authenticated reads and preserves the lock', async () => {
    const file = lockPath();
    const seen = [];
    const report = await runYouTubeOperationalSync({
      env: approvedEnv(),
      execute: true,
      approval: APPROVAL_TOKEN,
      lockPath: file,
      fetchImpl: async (url, options) => {
        const href = String(url);
        seen.push({ href, method: options.method, header: options.headers['X-Goog-Api-Key'] });
        assert.equal(href.includes('key='), false);
        assert.equal(href.includes('pageToken'), false);
        return { status: 200, async text() { return JSON.stringify(responseFor(href)); } };
      },
    });
    const lock = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(report.ok, true);
    assert.equal(report.videoCount, 2);
    assert.deepEqual(report.calls, ['/youtube/v3/channels', '/youtube/v3/playlistItems', '/youtube/v3/videos']);
    assert.equal(seen.length, 3);
    assert.equal(seen.every((call) => call.method === 'GET' && call.header.endsWith(APPROVED_KEY_SUFFIX)), true);
    assert.equal(report.quota.confirmedUnits, 3);
    assert.equal(report.quota.potentiallyConsumedUnits, 3);
    assert.equal(report.observation.identity.verified, true);
    assert.equal(report.observation.content.videoIdsMatchPlaylistSelection, true);
    assert.equal(report.observation.content.videos[0].shortsClassification, 'unsupported');
    assert.equal(report.observation.content.videos[0].durationSeconds.value, 37);
    assert.equal(report.observation.subscriberCount, undefined);
    assert.equal(report.observation.channel.subscriberCount.exactAudienceMeasurement, false);
    assert.equal(report.writesDatabase, false);
    assert.equal(report.ingestion, 'not_performed');
    assert.equal(lock.status, 'completed');
    assert.equal(lock.confirmedResponses.length, 3);
    assert.equal(JSON.stringify(lock).includes('synthetic-secret-marker'), false);
    const again = await runYouTubeOperationalSync({
      env: approvedEnv(),
      execute: true,
      approval: APPROVAL_TOKEN,
      lockPath: file,
      fetchImpl: async () => { throw new Error('duplicate execution called the network'); },
    });
    assert.equal(again.code, 'duplicate_execution');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).status, 'completed');
  });

  test('a second execution while the lock is claimed does not send another request', async () => {
    const file = lockPath();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let started;
    const opened = new Promise((resolve) => { started = resolve; });
    const first = runYouTubeOperationalSync({
      env: approvedEnv(),
      execute: true,
      approval: APPROVAL_TOKEN,
      lockPath: file,
      transport: async () => {
        started();
        await gate;
        return { status: 200, body: { items: [{ id: 'UC0000000000000000000000' }] } };
      },
    });
    await opened;
    const second = await runYouTubeOperationalSync({
      env: approvedEnv(),
      execute: true,
      approval: APPROVAL_TOKEN,
      lockPath: file,
      transport: async () => { throw new Error('concurrent execution called the network'); },
    });
    release();
    const firstResult = await first;
    assert.equal(second.code, 'concurrent_execution');
    assert.equal(firstResult.code, 'channel_mismatch');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).status, 'failed');
  });

  test('stops on a channel mismatch, playlist mismatch, empty page, or more than five videos', async () => {
    async function run(body, code) {
      const file = lockPath();
      const paths = [];
      const report = await runYouTubeOperationalSync({
        env: approvedEnv(),
        execute: true,
        approval: APPROVAL_TOKEN,
        lockPath: file,
        transport: async (request) => {
          paths.push(request.path);
          if (request.path.endsWith('/channels')) return { status: 200, body };
          return { status: 200, body: { items: [] } };
        },
      });
      assert.equal(report.code, code);
      return paths;
    }
    assert.deepEqual(await run({ items: [{ id: 'UCwrongchannelid0000000000', snippet: { customUrl: '@adityamusic' }, contentDetails: { relatedPlaylists: { uploads: UPLOADS_PLAYLIST_ID } } }] }, 'channel_mismatch'), ['/youtube/v3/channels']);
    assert.deepEqual(await run(channelBody({ contentDetails: { relatedPlaylists: { uploads: 'UUdifferentplaylistid00001' } } }), 'playlist_identity_mismatch'), ['/youtube/v3/channels']);
    const empty = lockPath();
    const emptyPaths = [];
    const emptyReport = await runYouTubeOperationalSync({
      env: approvedEnv(),
      execute: true,
      approval: APPROVAL_TOKEN,
      lockPath: empty,
      transport: async (request) => {
        emptyPaths.push(request.path);
        if (request.path.endsWith('/channels')) return { status: 200, body: channelBody() };
        return { status: 200, body: { items: [] } };
      },
    });
    assert.equal(emptyReport.code, 'uploads_page_empty');
    assert.deepEqual(emptyPaths, ['/youtube/v3/channels', '/youtube/v3/playlistItems']);
    const crowded = lockPath();
    const crowdedPaths = [];
    const crowdedReport = await runYouTubeOperationalSync({
      env: approvedEnv(),
      execute: true,
      approval: APPROVAL_TOKEN,
      lockPath: crowded,
      transport: async (request) => {
        crowdedPaths.push(request.path);
        if (request.path.endsWith('/channels')) return { status: 200, body: channelBody() };
        return { status: 200, body: { items: ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => ({ contentDetails: { videoId: id } })) } };
      },
    });
    assert.equal(crowdedReport.code, 'too_many_videos');
    assert.deepEqual(crowdedPaths, ['/youtube/v3/channels', '/youtube/v3/playlistItems']);
    assert.equal(crowdedReport.quota.confirmedUnits, 2);
    assert.equal(crowdedReport.quota.potentiallyConsumedUnits, 2);
  });

  test('records forbidden and rate-limit responses once and treats a timeout as ambiguous', async () => {
    for (const status of [403, 429]) {
      const file = lockPath();
      let calls = 0;
      const report = await runYouTubeOperationalSync({
        env: approvedEnv(),
        execute: true,
        approval: APPROVAL_TOKEN,
        lockPath: file,
        fetchImpl: async () => {
          calls += 1;
          return { status, async text() { return JSON.stringify({ error: { message: `synthetic-secret-marker-${APPROVED_KEY_SUFFIX}` } }); } };
        },
      });
      const lock = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(report.code, status === 429 ? 'rate_limited' : 'provider_forbidden');
      assert.equal(calls, 1);
      assert.equal(lock.quota.confirmedUnits, 1);
      assert.equal(lock.quota.potentiallyConsumedUnits, 1);
      assert.equal(JSON.stringify(lock).includes('synthetic-secret-marker'), false);
      assert.equal(lock.status, 'failed');
    }
    const file = lockPath();
    const report = await runYouTubeOperationalSync({
      env: approvedEnv(),
      execute: true,
      approval: APPROVAL_TOKEN,
      lockPath: file,
      fetchImpl: async () => {
        const error = new Error('timed out');
        error.name = 'TimeoutError';
        throw error;
      },
    });
    const lock = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(report.code, 'ambiguous_submission');
    assert.equal(lock.status, 'ambiguous');
    assert.equal(lock.quota.confirmedUnits, 0);
    assert.equal(lock.quota.potentiallyConsumedUnits, 1);
    const repeat = await runYouTubeOperationalSync({
      env: approvedEnv(),
      execute: true,
      approval: APPROVAL_TOKEN,
      lockPath: file,
      fetchImpl: async () => { throw new Error('ambiguous request was repeated'); },
    });
    assert.equal(repeat.code, 'duplicate_execution');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).quota.potentiallyConsumedUnits, 1);
  });

  test('rejects an unexpected method or endpoint before a network call', async () => {
    const transport = createOneShotTransport({
      env: approvedEnv(),
      fetchImpl: async () => { throw new Error('rejected request reached the network'); },
    });
    await assert.rejects(transport({ method: 'POST', path: '/youtube/v3/channels', query: { id: CHANNEL_ID } }), { code: 'unauthorized_operation' });
    await assert.rejects(transport({ method: 'GET', path: '/youtube/v3/search', query: {} }), { code: 'unauthorized_operation' });
    await assert.rejects(transport({ method: 'GET', path: '/youtube/v3/channels', query: { pageToken: 'next' } }), { code: 'unauthorized_operation' });
  });

  test('the production YouTube adapter stays disabled', () => {
    assert.throws(
      () => createLiveYouTubeAdapter({
        UGC_ENABLED: 'true',
        UGC_PROVIDER_EXECUTION_ENABLED: 'true',
        YOUTUBE_API_KEY: `synthetic-secret-marker-${APPROVED_KEY_SUFFIX}`,
      }),
      (error) => error.code === 'provider_execution_disabled'
    );
  });
});
