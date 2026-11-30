'use strict';

const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');
const UgcCreator = require('../models/UgcCreator');
const UgcCreatorAccount = require('../models/UgcCreatorAccount');
const UgcProviderExecution = require('../models/UgcProviderExecution');
const UgcContent = require('../models/UgcContent');
const UgcContentAssociation = require('../models/UgcContentAssociation');
const UgcAccountMetricSnapshot = require('../models/UgcAccountMetricSnapshot');
const UgcContentMetricSnapshot = require('../models/UgcContentMetricSnapshot');
const UgcIngestion = require('../models/UgcIngestion');
const UgcBudgetDay = require('../models/UgcBudgetDay');
const UgcSyncPolicy = require('../models/UgcSyncPolicy');
const UgcSynchronization = require('../models/UgcSynchronization');
const { createInstagramAdapter } = require('../services/ugc/providers/instagram/adapter');
const { createYouTubeAdapter } = require('../services/ugc/providers/youtube/adapter');
const { createExecutionEngine } = require('../services/ugc/execution/engine');
const { createBudgetPolicy } = require('../services/ugc/execution/policy');
const { ensureDisabledPolicy, authorizePolicy } = require('../services/ugc/sync/policy');
const { requestManualRefresh } = require('../services/ugc/sync/manual');
const { runSchedulerOnce } = require('../services/ugc/sync/scheduler');
const { runSynchronization, cancelPendingSynchronization } = require('../services/ugc/sync/run');

const INSTAGRAM_ID = '44314487500';
const CHANNEL_ID = 'UCNApqoVYJbYSrni4YsbXzyQ';
const PLAYLIST_ID = 'UUNApqoVYJbYSrni4YsbXzyQ';

describe('UGC synchronization', { timeout: 180000, concurrency: 1 }, () => {
  let mongo;
  let adminId;
  let current;
  let runSequence;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_sync_test' });
    adminId = new mongoose.Types.ObjectId();
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  beforeEach(async () => {
    current = new Date('2026-11-30T12:00:00.000Z');
    runSequence = 0;
    await Promise.all([
      UgcCreator.deleteMany({}),
      UgcCreatorAccount.deleteMany({}),
      UgcProviderExecution.deleteMany({}),
      UgcContent.deleteMany({}),
      UgcContentAssociation.deleteMany({}),
      UgcAccountMetricSnapshot.deleteMany({}),
      UgcContentMetricSnapshot.deleteMany({}),
      UgcIngestion.deleteMany({}),
      UgcBudgetDay.deleteMany({}),
      UgcSyncPolicy.deleteMany({}),
      UgcSynchronization.deleteMany({}),
    ]);
  });

  async function accountFor(platform, platformAccountId, key, extra = {}) {
    const creator = await UgcCreator.create({
      displayName: key,
      status: extra.creatorStatus || 'active',
      createdBy: adminId,
      updatedBy: adminId,
    });
    return UgcCreatorAccount.create({
      creatorId: creator._id,
      platform,
      platformAccountId,
      canonicalProfileUrl: platform === 'instagram'
        ? `https://www.instagram.com/${key}/`
        : `https://www.youtube.com/channel/${platformAccountId}`,
      normalizedAccountKey: `${platform}:id:${key}`,
      identityStatus: extra.identityStatus || 'verified',
      status: extra.accountStatus || 'active',
      createdBy: adminId,
      updatedBy: adminId,
    });
  }

  function budget() {
    return createBudgetPolicy({ dailyLimitUsd: 1, dailyQuotaUnits: 20 });
  }

  function engineFor(adapters, extra = {}) {
    return createExecutionEngine({
      dailyLimitUsd: extra.dailyLimitUsd == null ? 1 : extra.dailyLimitUsd,
      dailyQuotaUnits: extra.dailyQuotaUnits == null ? 20 : extra.dailyQuotaUnits,
      now: () => current,
      leaseMs: 30000,
      pollIntervalMs: extra.pollIntervalMs || 60000,
      invocationBudgetMs: 25000,
      instagram: adapters.instagram,
      youtube: adapters.youtube,
    });
  }

  async function enable(account, patch = {}) {
    return authorizePolicy(account._id, {
      enabled: true,
      cooldownMs: 0,
      profileIntervalMs: 86400000,
      contentIntervalMs: 86400000,
      maxContentItems: 5,
      now: () => current,
      ...patch,
    });
  }

  function refresh(account, engine, extra = {}) {
    return requestManualRefresh({
      accountId: account._id,
      engine,
      actorId: adminId,
      budget: budget(),
      now: () => current,
      workerId: extra.workerId || 'manual-worker',
      scope: extra.scope || 'full',
      invocationBudgetMs: extra.invocationBudgetMs,
      interruptAfter: extra.interruptAfter,
      leaseMs: extra.leaseMs,
    });
  }

  function instagramAdapter(state) {
    return createInstagramAdapter({
      request: async (options) => {
        state.calls.push(options);
        const mode = options.body && options.body.resultsType === 'posts' ? 'content' : 'profile';
        if (options.method === 'POST') {
          state.posts += 1;
          if (state.gate && state.posts === 1) await state.gate;
          if (state.fail === mode) return { status: 500, body: { error: { type: 'server', message: 'failed' } } };
          const status = state.hold === mode ? 'RUNNING' : 'SUCCEEDED';
          const runNumber = ++runSequence;
          return {
            status: 201,
            body: {
              data: {
                id: `run-${mode}-${runNumber}`,
                status,
                defaultDatasetId: `data-${mode}-${runNumber}`,
                usageTotalUsd: mode === 'profile' ? 0.001193 : 0.00204,
              },
            },
          };
        }
        if (String(options.path).includes('/actor-runs/')) {
          const runId = decodeURIComponent(String(options.path).split('/').filter(Boolean).pop());
          const runMode = runId.includes('content') ? 'content' : 'profile';
          return {
            status: 200,
            body: { data: { id: runId, status: 'SUCCEEDED', defaultDatasetId: runId.replace('run-', 'data-'), usageTotalUsd: runMode === 'profile' ? 0.001193 : 0.00204 } },
          };
        }
        const dataMode = String(options.path).includes('data-content') ? 'content' : 'profile';
        return { status: 200, body: dataMode === 'profile' ? [state.profile] : state.items };
      },
    });
  }

  function profileBody() {
    return {
      id: INSTAGRAM_ID,
      username: 'example',
      fullName: 'Example',
      followersCount: 12,
      followsCount: 3,
      postsCount: 2,
      biography: 'astrophile....',
      url: 'https://www.instagram.com/example/',
    };
  }

  function post(id, extra = {}) {
    return {
      id,
      type: 'Image',
      ownerId: INSTAGRAM_ID,
      caption: 'hello',
      likes: 5,
      comments: 1,
      timestamp: '2026-07-14T13:46:31.000Z',
      url: `https://www.instagram.com/p/${id}/`,
      ...extra,
    };
  }

  function youtubeAdapter(state) {
    return createYouTubeAdapter({
      request: async (options) => {
        state.calls.push(options.path);
        if (String(options.path).includes('/search')) throw new Error('search.list is not used');
        if (String(options.path).endsWith('/channels')) {
          if (state.fail === 'channel') {
            const error = new Error('channel failed');
            throw error;
          }
          return {
            status: 200,
            body: {
              items: [{
                id: CHANNEL_ID,
                snippet: { title: 'Aditya Music', customUrl: '@adityamusic', description: 'Channel' },
                statistics: { subscriberCount: '37100000', viewCount: '10', videoCount: '2', hiddenSubscriberCount: false },
                contentDetails: { relatedPlaylists: { uploads: PLAYLIST_ID } },
              }],
            },
          };
        }
        if (String(options.path).endsWith('/playlistItems')) {
          if (state.fail === 'uploads') throw new Error('playlist failed');
          return { status: 200, body: { items: state.videoIds.map((id) => ({ contentDetails: { videoId: id } })) } };
        }
        return {
          status: 200,
          body: {
            items: state.videoIds.map((id) => ({
              id,
              snippet: { title: id, channelId: CHANNEL_ID, publishedAt: '2026-11-30T13:00:19.000Z', description: 'Description' },
              contentDetails: { duration: 'PT36S' },
              statistics: { viewCount: String(state.views[id] || 0), likeCount: '1', commentCount: '0' },
              status: { privacyStatus: 'public' },
            })),
          },
        };
      },
    });
  }

  test('synchronizes Instagram from mocked profile and content results', async () => {
    const account = await accountFor('instagram', INSTAGRAM_ID, 'full');
    await enable(account);
    const state = {
      calls: [],
      posts: 0,
      profile: profileBody(),
      items: [
        post('post-owned'),
        post('post-shared', {
          type: 'Video',
          productType: 'clips',
          ownerId: '80086680755',
          caption: 'Besties beyond the office',
          likes: 432,
          comments: 10,
          videoViewCount: 14879,
          durationSec: 29.133,
          timestamp: '2026-06-29T13:18:34.000Z',
          url: 'https://www.instagram.com/reel/post-shared/',
        }),
      ],
    };
    const result = await refresh(account, engineFor({ instagram: instagramAdapter(state) }));
    const sync = await UgcSynchronization.findById(result.synchronization._id).lean();
    const reel = await UgcContent.findOne({ platformContentId: 'post-shared' }).lean();
    const association = await UgcContentAssociation.findOne({ contentId: reel._id }).lean();
    const owned = await UgcContentMetricSnapshot.findOne({ contentId: (await UgcContent.findOne({ platformContentId: 'post-owned' }).lean())._id }).lean();
    assert.equal(result.status, 'completed');
    assert.equal(sync.intent, 'manual');
    assert.equal(sync.executionIds.length, 2);
    assert.equal(sync.ingestionIds.length, 2);
    assert.deepEqual(sync.discoveredContentIds.sort(), ['post-owned', 'post-shared']);
    assert.equal(state.posts, 2);
    assert.equal(state.calls.filter((call) => call.method === 'POST').every((call) => call.path === '/acts/instagram-data-api~instagram-scraper/runs'), true);
    assert.equal(state.calls.some((call) => call.body && call.body.includeViews === true), false);
    assert.equal(await UgcAccountMetricSnapshot.countDocuments(), 1);
    assert.equal(owned.viewCount.availability, 'missing');
    assert.equal(reel.durationSeconds.value, 29.133);
    assert.equal(association.relationship, 'collaborator');
    assert.equal(association.relationshipEvidence, 'owner_id_differs_from_tracked_account');
    assert.equal((await UgcCreatorAccount.findById(account._id).lean()).platformAccountId, INSTAGRAM_ID);
  });

  test('supports profile-only and content-only refreshes and keeps historical observations', async () => {
    const account = await accountFor('instagram', INSTAGRAM_ID, 'scopes');
    await enable(account, { maxContentItems: 2, cooldownMs: 0 });
    const state = { calls: [], posts: 0, profile: profileBody(), items: [post('kept'), post('later')] };
    const engine = engineFor({ instagram: instagramAdapter(state) });
    const profile = await refresh(account, engine, { scope: 'profile' });
    current = new Date(current.getTime() + 60000);
    state.profile = { ...profileBody(), followersCount: 20 };
    const again = await refresh(account, engine, { scope: 'profile' });
    const snapshots = await UgcAccountMetricSnapshot.find().sort({ observedAt: 1 }).lean();
    assert.equal(profile.status, 'completed');
    assert.equal(again.status, 'completed');
    assert.equal(snapshots.length, 2);
    assert.equal(snapshots[0].followerCount.value, 12);
    assert.equal(snapshots[1].followerCount.value, 20);
    assert.equal(await UgcContent.countDocuments(), 0);
    const content = await refresh(account, engine, { scope: 'content' });
    const contentCalls = state.calls.filter((call) => call.method === 'POST' && call.body && call.body.resultsType === 'posts');
    assert.equal(content.status, 'completed');
    assert.equal(contentCalls[0].body.resultsLimit, 2);
    assert.equal(contentCalls[0].body.includeViews, false);
    assert.equal(contentCalls[0].query.maxItems, 2);
    assert.equal(await UgcContent.countDocuments(), 2);
    assert.equal(await UgcAccountMetricSnapshot.countDocuments(), 2);
  });

  test('discovers new content, refreshes known metrics, and does not delete items absent from a bounded page', async () => {
    const account = await accountFor('instagram', INSTAGRAM_ID, 'incremental');
    await enable(account);
    const state = { calls: [], posts: 0, profile: profileBody(), items: [post('kept', { likes: 5 }), post('older', { likes: 1 })] };
    const engine = engineFor({ instagram: instagramAdapter(state) });
    await refresh(account, engine, { scope: 'content' });
    current = new Date(current.getTime() + 60000);
    state.items = [post('kept', { likes: 8 }), post('fresh', { likes: 3 })];
    const second = await refresh(account, engine, { scope: 'content' });
    const sync = await UgcSynchronization.findById(second.synchronization._id).lean();
    const kept = await UgcContent.findOne({ platformContentId: 'kept' }).lean();
    const history = await UgcContentMetricSnapshot.find({ contentId: kept._id }).sort({ observedAt: 1 }).lean();
    assert.deepEqual(sync.discoveredContentIds, ['fresh']);
    assert.deepEqual(sync.refreshedContentIds, ['kept']);
    assert.equal(await UgcContent.countDocuments(), 3);
    assert.equal(await UgcContent.findOne({ platformContentId: 'older' }).lean() != null, true);
    assert.equal(history.length, 2);
    assert.equal(history[0].likeCount.value, 5);
    assert.equal(history[1].likeCount.value, 8);
  });

  test('prevents a second active synchronization and enforces cooldown and disabled policies', async () => {
    const account = await accountFor('instagram', INSTAGRAM_ID, 'guards');
    const disabled = await ensureDisabledPolicy(account._id);
    const engine = engineFor({ instagram: instagramAdapter({ calls: [], posts: 0, profile: profileBody(), items: [] }) });
    const blocked = await refresh(account, engine, { scope: 'profile' });
    assert.equal(disabled.policy.enabled, false);
    assert.equal(blocked.code, 'synchronization_disabled');
    await enable(account, { cooldownMs: 0 });
    let releaseGate;
    const gate = new Promise((resolve) => { releaseGate = resolve; });
    const state = { calls: [], posts: 0, profile: profileBody(), items: [], gate };
    const enabledEngine = engineFor({ instagram: instagramAdapter(state) });
    const firstPromise = refresh(account, enabledEngine, { scope: 'profile', workerId: 'worker-a' });
    while (state.posts < 1) await new Promise((resolve) => setTimeout(resolve, 10));
    const second = await refresh(account, enabledEngine, { scope: 'profile', workerId: 'worker-b' });
    releaseGate();
    const first = await firstPromise;
    assert.equal(second.code, 'duplicate_synchronization');
    assert.equal(first.status, 'completed');
    assert.equal(state.posts, 1);
    await UgcSyncPolicy.updateOne({ accountId: account._id }, { $set: { cooldownMs: 60000, lastAttemptedAt: current } });
    const cooled = await refresh(account, enabledEngine, { scope: 'profile' });
    assert.equal(cooled.code, 'cooldown');
    assert.equal(state.posts, 1);
  });

  test('recovers an interrupted synchronization without a second provider submission', async () => {
    const account = await accountFor('instagram', INSTAGRAM_ID, 'interrupt');
    await enable(account);
    const state = { calls: [], posts: 0, profile: profileBody(), items: [], hold: 'profile' };
    const engine = engineFor({ instagram: instagramAdapter(state) });
    await assert.rejects(
      () => refresh(account, engine, { scope: 'profile', interruptAfter: 'execution' }),
      (err) => err.code === 'interrupted'
    );
    assert.equal(state.posts, 0);
    const resumed = await refresh(account, engine, { scope: 'profile', invocationBudgetMs: 40 });
    assert.equal(resumed.code, 'invocation_budget');
    assert.equal(resumed.status, 'awaiting_provider');
    assert.equal(state.posts, 1);
    current = new Date(current.getTime() + 120000);
    state.hold = null;
    const completed = await refresh(account, engine, { scope: 'profile' });
    assert.equal(completed.status, 'completed');
    assert.equal(state.posts, 1);
    assert.equal(await UgcProviderExecution.countDocuments(), 1);
    assert.equal(await UgcAccountMetricSnapshot.countDocuments(), 1);
  });

  test('keeps a succeeded provider execution when ingestion fails and does not submit it again', async () => {
    const account = await accountFor('instagram', INSTAGRAM_ID, 'ingest-fail');
    await enable(account);
    const state = { calls: [], posts: 0, profile: profileBody(), items: [] };
    const engine = engineFor({ instagram: instagramAdapter(state) });
    await assert.rejects(
      () => refresh(account, engine, { scope: 'profile', interruptAfter: 'provider' }),
      (err) => err.code === 'interrupted'
    );
    await UgcCreator.updateOne({ _id: account.creatorId }, { $set: { status: 'archived' } });
    const failed = await refresh(account, engine, { scope: 'profile' });
    const again = await refresh(account, engine, { scope: 'profile' });
    const execution = await UgcProviderExecution.findOne().lean();
    assert.equal(failed.status, 'awaiting_ingestion');
    assert.equal(failed.code, 'creator_archived');
    assert.equal(again.code, 'creator_archived');
    assert.equal(state.posts, 1);
    assert.equal(execution.status, 'succeeded');
    assert.equal(await UgcProviderExecution.countDocuments(), 1);
    assert.equal(await UgcAccountMetricSnapshot.countDocuments(), 0);
  });

  test('records partial provider success and blocks another submission after an unknown charge', async () => {
    const account = await accountFor('instagram', INSTAGRAM_ID, 'partial');
    await enable(account);
    const state = { calls: [], posts: 0, profile: profileBody(), items: [post('post-1')], fail: 'content' };
    const engine = engineFor({ instagram: instagramAdapter(state) });
    const partial = await refresh(account, engine);
    const blocked = await refresh(account, engine);
    assert.equal(partial.status, 'partially_completed');
    assert.equal(blocked.code, 'unknown_charge');
    assert.equal(state.posts, 2);
    assert.equal(await UgcAccountMetricSnapshot.countDocuments(), 1);
    assert.equal(await UgcContent.countDocuments(), 0);
    const content = await UgcProviderExecution.findOne({ operation: 'instagram_content' }).lean();
    assert.equal(content.status, 'failed');
    assert.equal(content.actualUsd, null);
    assert.equal(content.chargeState, 'unknown');
  });

  test('protects archived creators, inactive accounts, spending limits, and unresolved charges', async () => {
    const archivedCreator = await accountFor('instagram', INSTAGRAM_ID, 'archived-creator', { creatorStatus: 'archived' });
    await enable(archivedCreator);
    const engine = engineFor({ instagram: instagramAdapter({ calls: [], posts: 0, profile: profileBody(), items: [] }) });
    const creatorResult = await refresh(archivedCreator, engine, { scope: 'profile' });
    assert.equal(creatorResult.status, 'skipped');
    assert.equal(creatorResult.code, 'creator_archived');

    const inactive = await accountFor('instagram', '1000000000000000001', 'inactive', { accountStatus: 'archived' });
    await enable(inactive);
    const accountResult = await refresh(inactive, engine, { scope: 'profile' });
    assert.equal(accountResult.code, 'account_unavailable');

    const restricted = await accountFor('instagram', '1000000000000000002', 'restricted');
    await enable(restricted);
    await UgcBudgetDay.create({
      dayKey: '2026-11-30',
      provider: 'instagram-data-api/instagram-scraper',
      limitUsd: 1,
      limitQuota: 20,
      spendingRestricted: true,
    });
    const spending = await refresh(restricted, engine, { scope: 'profile' });
    assert.equal(spending.code, 'spending_restricted');
    await UgcBudgetDay.updateOne({ provider: 'instagram-data-api/instagram-scraper' }, { $set: { spendingRestricted: false } });

    const unknown = await accountFor('instagram', '1000000000000000003', 'unknown');
    await enable(unknown);
    await UgcProviderExecution.create({
      creatorId: unknown.creatorId,
      accountId: unknown._id,
      platform: 'instagram',
      provider: 'instagram-data-api/instagram-scraper',
      operation: 'instagram_profile',
      idempotencyKey: 'existing-unknown',
      status: 'failed',
      estimatedUsd: 0.1,
      maxApprovedUsd: 0.1,
      estimatedQuotaUnits: 0,
      actualUsd: null,
      chargeState: 'unknown',
      budgetStatus: 'unsettled',
      request: { profileUrl: unknown.canonicalProfileUrl },
      createdBy: adminId,
      updatedBy: adminId,
    });
    const charge = await refresh(unknown, engine, { scope: 'profile' });
    assert.equal(charge.code, 'unknown_charge');
    assert.equal(await UgcProviderExecution.countDocuments({ accountId: unknown._id }), 1);
  });

  test('synchronizes YouTube metadata with bounded uploads and rejects content-only work without a stored playlist', async () => {
    const account = await accountFor('youtube', CHANNEL_ID, 'youtube');
    await enable(account, { maxContentItems: 5 });
    const state = { calls: [], videoIds: ['video-known'], views: { 'video-known': 5 }, fail: null };
    const engine = engineFor({ youtube: youtubeAdapter(state) });
    const missingPlaylist = await refresh(account, engine, { scope: 'content' });
    assert.equal(missingPlaylist.code, 'playlist_unavailable');
    assert.equal(state.calls.length, 0);
    const full = await refresh(account, engine, { scope: 'full' });
    const execution = await UgcProviderExecution.findOne({ operation: 'youtube_metadata' }).lean();
    const video = await UgcContent.findOne({ platformContentId: 'video-known' }).lean();
    assert.equal(full.status, 'completed');
    assert.equal(execution.consumedQuotaUnits, 3);
    assert.equal(execution.quotaProject, 'unverified');
    assert.equal(execution.actualUsd, 0);
    assert.equal(video.contentType, 'video');
    assert.equal(video.shortsClassification.availability, 'unsupported');
    assert.equal(video.durationSeconds.value, 36);
    assert.equal(state.calls.some((path) => path.includes('/search')), false);
    assert.equal((await UgcSyncPolicy.findOne({ accountId: account._id }).lean()).uploadsPlaylistId, PLAYLIST_ID);
    current = new Date(current.getTime() + 60000);
    state.videoIds = ['video-known', 'video-new'];
    state.views['video-known'] = 9;
    const content = await refresh(account, engine, { scope: 'content' });
    const contentExecution = await UgcProviderExecution.findOne({ operation: 'youtube_uploads' }).lean();
    const known = await UgcContentMetricSnapshot.find({ contentId: video._id }).sort({ observedAt: 1 }).lean();
    assert.equal(content.status, 'completed');
    assert.equal(contentExecution.consumedQuotaUnits, 2);
    assert.equal(await UgcContent.countDocuments(), 2);
    assert.equal(known.length, 2);
    assert.equal(known[0].viewCount.value, 5);
    assert.equal(known[1].viewCount.value, 9);
    assert.equal(state.calls.filter((path) => path.endsWith('/channels')).length, 1);
  });

  test('stops a YouTube metadata pass when the uploads page fails and does not submit it again', async () => {
    const account = await accountFor('youtube', CHANNEL_ID, 'youtube-partial');
    await enable(account);
    const state = { calls: [], videoIds: ['video-1'], views: {}, fail: 'uploads' };
    const engine = engineFor({ youtube: youtubeAdapter(state), dailyQuotaUnits: 10 });
    const failed = await refresh(account, engine);
    const retry = await refresh(account, engine);
    assert.equal(failed.status, 'failed');
    assert.equal(retry.code, 'unknown_charge');
    assert.equal(state.calls.length, 2);
    assert.equal(await UgcContent.countDocuments(), 0);
    assert.equal(await UgcProviderExecution.countDocuments(), 1);
  });

  test('claims due accounts once, recovers an expired lease, and honors an invocation budget', async () => {
    const due = await accountFor('instagram', INSTAGRAM_ID, 'scheduled');
    const idle = await accountFor('instagram', '1000000000000000004', 'idle');
    await enable(due);
    await ensureDisabledPolicy(idle._id);
    let releaseGate;
    const gate = new Promise((resolve) => { releaseGate = resolve; });
    const state = { calls: [], posts: 0, profile: profileBody(), items: [], gate };
    const engine = engineFor({ instagram: instagramAdapter(state) });
    const blocked = await runSchedulerOnce({
      engine,
      actorId: adminId,
      now: () => current,
      invocationBudgetMs: 0,
      workerId: 'budget-worker',
    });
    assert.equal(blocked.results[0].code, 'invocation_budget');
    assert.equal(await UgcSynchronization.countDocuments(), 0);
    const leftPromise = runSchedulerOnce({ engine, actorId: adminId, now: () => current, workerId: 'scheduler-a', scope: 'profile' });
    while (state.posts < 1) await new Promise((resolve) => setTimeout(resolve, 10));
    const right = await runSchedulerOnce({ engine, actorId: adminId, now: () => current, workerId: 'scheduler-b', scope: 'profile' });
    releaseGate();
    const left = await leftPromise;
    assert.equal(left.results.filter((item) => item.status === 'completed').length, 1);
    assert.equal(right.results.filter((item) => item.status === 'completed').length, 0);
    assert.equal(state.posts, 1);
    assert.equal(await UgcSynchronization.countDocuments({ accountId: idle._id }), 0);

    const leased = await accountFor('instagram', '1000000000000000005', 'leased');
    await enable(leased);
    const held = { calls: [], posts: 0, profile: { ...profileBody(), id: '1000000000000000005' }, items: [], hold: 'profile' };
    const leasedEngine = engineFor({ instagram: instagramAdapter(held) });
    await assert.rejects(
      () => refresh(leased, leasedEngine, { scope: 'profile', interruptAfter: 'execution', workerId: 'holder' }),
      (err) => err.code === 'interrupted'
    );
    await UgcSynchronization.updateOne({ accountId: leased._id }, { $set: { claimExpiresAt: new Date(0), claimOwner: 'holder' } });
    await UgcSyncPolicy.updateOne({ accountId: leased._id }, { $set: { claimExpiresAt: new Date(0), nextEligibleAt: current } });
    current = new Date(current.getTime() + 120000);
    held.hold = null;
    const recovered = await runSchedulerOnce({
      engine: leasedEngine,
      actorId: adminId,
      now: () => current,
      workerId: 'scheduler-recovery',
      scope: 'profile',
    });
    assert.equal(recovered.results[0].status, 'completed');
    assert.equal(held.posts, 1);
  });

  test('refuses a live refresh and can cancel only a pending synchronization', async () => {
    const account = await accountFor('instagram', INSTAGRAM_ID, 'cancel');
    await assert.rejects(
      () => requestManualRefresh({ live: true, accountId: account._id, actorId: adminId, budget: budget() }),
      (err) => err.code === 'provider_execution_disabled'
    );
    const pending = await UgcSynchronization.create({
      accountId: account._id,
      creatorId: account.creatorId,
      platform: 'instagram',
      intent: 'manual',
      scope: 'profile',
      status: 'pending',
    });
    const cancelled = await cancelPendingSynchronization(pending._id);
    const repeat = await cancelPendingSynchronization(pending._id);
    assert.equal(cancelled.synchronization.status, 'cancelled');
    assert.equal(repeat.code, 'cancel_unavailable');
  });

  test('a manual refresh without a trusted budget or actor is rejected', async () => {
    const account = await accountFor('instagram', INSTAGRAM_ID, 'auth');
    await enable(account);
    await assert.rejects(
      () => requestManualRefresh({ accountId: account._id, actorId: adminId, engine: engineFor({}) }),
      (err) => err.code === 'budget_restriction'
    );
    const unauthorized = await requestManualRefresh({ accountId: account._id, budget: budget(), engine: engineFor({}) });
    assert.equal(unauthorized.code, 'unauthorized');
  });
});
