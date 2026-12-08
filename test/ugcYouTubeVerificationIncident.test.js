'use strict';

process.env.ADMIN_JWT_SECRET = 'ugc-youtube-incident-secret';
process.env.UGC_ENABLED = 'true';
process.env.UGC_DISPATCHER_ENABLED = 'true';
process.env.UGC_SCHEDULED_SIMULATION = 'fixture';

const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
require('../config/mongooseSafety');
const Admin = require('../models/Admin');
const Account = require('../models/UgcCreatorAccount');
const Content = require('../models/UgcContent');
const Execution = require('../models/UgcProviderExecution');
const Snapshot = require('../models/UgcContentMetricSnapshot');
const Grant = require('../models/UgcOperatorGrant');
const { createYouTubeAdapter } = require('../services/ugc/providers/youtube/adapter');
const { createExecutionEngine } = require('../services/ugc/execution/engine');
const http = require('../services/ugc/sync/scheduledHttp');

const admin = { _id: new mongoose.Types.ObjectId(), isSuperAdmin: true, sectionAccess: ['ugc'] };
const originalFindById = Admin.findById;
Admin.findById = () => Promise.resolve(admin);

describe('YouTube verification incident', { timeout: 180000, concurrency: 1 }, () => {
  let mongo;
  let server;
  let base;
  let provider;
  let channelCalls;
  let clock;
  let serial = 0;

  const error = (status, reason, message = '') => ({ status, body: { error: { message, errors: [{ reason }] } } });
  const channelId = () => `UC${String(serial).padStart(22, 'a')}`;
  function healthy({ path, query }) {
    const id = channelId();
    if (path.endsWith('/channels')) {
      // A channel with no description: the production failure.
      return { status: 200, body: { items: [{ id, snippet: { title: 'Fixture', customUrl: '@fixture', description: '' },
        statistics: { viewCount: '10', videoCount: '2', subscriberCount: '1' },
        contentDetails: { relatedPlaylists: { uploads: `UU${id.slice(2)}` } } }] } };
    }
    if (path.endsWith('/playlistItems')) return { status: 200, body: { items: ['v1', 'v2'].map((v) => ({ contentDetails: { videoId: `${v}-${serial}` } })) } };
    if (path.endsWith('/videoCategories')) return { status: 200, body: { items: [{ id: '27', snippet: { title: 'Education' } }] } };
    return { status: 200, body: { items: query.id.split(',').map((videoId, index) => ({ id: videoId,
      snippet: { title: 'Video', description: '', channelId: id, publishedAt: '2026-12-01T00:00:00Z', ...(index ? {} : { categoryId: '27', tags: ['algebra', ' algebra ', 'exam tips'] }) },
      ...(index ? {} : { topicDetails: { topicCategories: ['https://en.wikipedia.org/wiki/Knowledge'] } }),
      contentDetails: { duration: 'PT10S' }, statistics: { viewCount: '7', likeCount: '0', commentCount: '2' },
      status: { privacyStatus: 'public', uploadStatus: 'processed' } })) } };
  }

  function engine(options = {}) {
    const youtube = createYouTubeAdapter({ resolveCategories: true, request: async (input) => {
      if (input.path.endsWith('/channels')) channelCalls += 1;
      return provider(input);
    } });
    const built = createExecutionEngine({ youtube, unrestricted: true, now: () => clock, ...options });
    built.youtubePublicCollection = true;
    return built;
  }

  async function api(method, path, body) {
    const response = await fetch(`${base}/api/admin/ugc${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${jwt.sign({ adminId: String(admin._id) }, process.env.ADMIN_JWT_SECRET)}` },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: await response.json() };
  }

  async function register() {
    serial += 1;
    const creator = await api('POST', '/creators', { displayName: `Creator ${serial}` });
    const account = await api('POST', `/creators/${creator.body.creator?.id || creator.body.data?.id}/accounts`,
      { profileUrl: `https://www.youtube.com/@fixture${serial}`, deferYouTubeVerification: true });
    return (account.body.account || account.body.data).id;
  }

  const verify = (id) => api('POST', `/influencers/${id}/verification`, {});
  const status = async (id) => (await api('GET', `/influencers/${id}/status`)).body;
  async function dispatch(at) {
    clock = at;
    http.setScheduledSimulation({ engine: engine(), now: () => at });
    return (await http.handleDispatchRequest({ env: process.env, migrate: false, invocationBudgetMs: 20000, functionBudgetMs: 55000 })).body;
  }
  const later = (minutes) => new Date(Date.now() + minutes * 60000);

  before(async () => {
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_youtube_incident' });
    await Promise.all([Account.init(), Execution.init()]);
    await Grant.collection.insertOne({ adminId: admin._id, permissions: ['verify_accounts', 'manage_creators'] });
    const app = express();
    app.use(express.json());
    app.set('ugcYouTubeEngine', () => engine({ requestTimeoutMs: 300, invocationBudgetMs: 2000 }));
    app.use('/api/admin/ugc', require('../routes/ugcAdminRoutes'));
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  beforeEach(async () => {
    provider = healthy;
    channelCalls = 0;
    clock = new Date();
    await Account.deleteMany({});
  });

  after(async () => {
    Admin.findById = originalFindById;
    http.setScheduledSimulation(null);
    server.close();
    await mongoose.disconnect();
    await mongo.stop();
  });

  test('verifies inside the request, then the dispatcher collects videos and categories', async () => {
    const id = await register();
    const response = await verify(id);
    assert.equal(response.body.stage, 'verified', JSON.stringify(response.body));
    assert.equal((await status(id)).identity.verified, true);
    assert.equal((await Account.findById(id).lean()).youtubeCollection.phase, 'uploads');
    assert.equal(await Content.countDocuments(), 0);
    const body = await dispatch(later(1));
    assert.equal(body.youtubeCollection.code, 'youtube_collection_completed', JSON.stringify(body));
    const videos = await Content.find({ ownerPlatformAccountId: channelId() }).lean();
    assert.deepEqual(videos.map((v) => v.officialCategory.label).sort(), ['Education', null].sort());
    const snapshot = await Snapshot.findOne({ contentId: videos[0]._id }).lean();
    assert.deepEqual([snapshot.viewCount.value, snapshot.likeCount.value, snapshot.commentCount.value], [7, 0, 2]);
    assert.ok((await Account.findById(id).lean()).youtubeCollection.nextAt > new Date());
    const tagged = videos.find((v) => v.officialCategory.label === 'Education');
    assert.deepEqual([tagged.nativeMetadata.tags, tagged.nativeMetadata.topics], [['algebra', 'exam tips'], ['Knowledge']]);
    const { readContentStudio } = require('../services/ugc/analytics/contentStudio');
    const library = await readContentStudio({ accountId: id, platform: 'youtube', officialCategory: 'Education' });
    assert.deepEqual(library.content.items[0].nativeMetadata, { tags: ['algebra', 'exam tips'], topics: ['Knowledge'] });
    assert.equal((await readContentStudio({ accountId: id, platform: 'youtube', officialCategory: 'Category unavailable' })).content.total, 1);
    // Without recorded approval nothing is queued for AI.
    assert.equal(await require('../models/UgcClassificationAttempt').countDocuments(), 0);
  });

  test('duplicate clicks send one provider request', async () => {
    const id = await register();
    provider = async (input) => { await new Promise((r) => setTimeout(r, 100)); return healthy(input); };
    await Promise.all([verify(id), verify(id), verify(id)]);
    await verify(id);
    assert.equal(channelCalls, 1);
    assert.equal(await Execution.countDocuments({ accountId: id }), 1);
  });

  for (const [name, reply, title] of [
    ['an invalid API key', () => error(400, 'badRequest', 'API key not valid. Please pass a valid API key.'), 'Invalid API credentials'],
    ['a disabled API', () => error(403, 'accessNotConfigured'), 'Administrator action required'],
    ['an unknown handle', () => ({ status: 200, body: { items: [] } }), 'Channel not found'],
  ]) {
    test(`reports ${name} and recovers by retry`, async () => {
      const id = await register();
      provider = reply;
      const failed = await verify(id);
      assert.equal(failed.body.stage, 'failed', JSON.stringify([failed.body, (await Account.findById(id).lean()).youtubeCollection]));
      assert.equal(failed.body.failure.title, title);
      assert.equal(failed.body.failure.nextRetryAt, null);
      assert.equal((await status(id)).operation.retryable, true);
      provider = healthy;
      assert.equal((await verify(id)).body.stage, 'verified');
    });
  }

  test('waits out an exhausted quota, even when clicked, then recovers through the dispatcher', async () => {
    const id = await register();
    provider = () => error(403, 'quotaExceeded');
    const failed = await verify(id);
    assert.equal(failed.body.failure.title, 'Quota exhausted');
    assert.ok(failed.body.failure.nextRetryAt);
    provider = healthy;
    await verify(id);
    assert.equal(channelCalls, 1);
    await dispatch(later(61));
    assert.equal((await status(id)).identity.verified, true);
  });

  test('keeps a checkpoint after a timeout and the dispatcher finishes it', async () => {
    const id = await register();
    provider = () => new Promise(() => {});
    const failed = await verify(id);
    assert.equal(failed.body.stage, 'queued');
    assert.equal(failed.body.failure.title, 'Temporary provider failure');
    provider = healthy;
    await dispatch(later(2));
    assert.equal((await status(id)).identity.verified, true);
  });

  test('reports a persistence failure and never replays the rejected result', async (t) => {
    const Metrics = require('../models/UgcAccountMetricSnapshot');
    const id = await register();
    Metrics.create = async () => { throw new Error('write failed'); };
    t.after(() => { delete Metrics.create; });
    const failed = await verify(id);
    assert.equal(failed.body.failure.title, 'Database persistence failed', JSON.stringify(failed.body));
    assert.equal((await status(id)).identity.verified, false);
    delete Metrics.create;
    await dispatch(later(2));
    assert.equal((await status(id)).identity.verified, true);
    assert.equal(await Execution.countDocuments({ accountId: id, operation: 'youtube_channel' }), 2);
  });

  test('recovers accounts left stuck by the previous release', async () => {
    const id = await register();
    const account = await Account.findById(id).lean();
    // Exactly what production held: a succeeded result with an empty description, replayed every 15 minutes.
    await Account.updateOne({ _id: id }, { $set: { youtubeCollection: { verificationRequested: true, phase: 'profile', cycle: 'old',
      page: 0, retry: 0, status: 'blocked', code: 'invalid_metric', nextAt: new Date(0) } } });
    await dispatch(later(1));
    assert.equal((await status(id)).identity.verified, true);
    // A collection frozen by one timeout: blocked, with an ambiguous execution holding the active slot.
    const key = `youtube:${id}:stuck:youtube_uploads:0:0`;
    await Execution.collection.insertOne({ accountId: account._id, operation: 'youtube_uploads', platform: 'youtube',
      status: 'ambiguous_submission', idempotencyKey: key, chargeState: 'unknown', createdAt: new Date() });
    await Account.updateOne({ _id: id }, { $set: { 'youtubeCollection.cycle': 'stuck', 'youtubeCollection.blocked': true,
      'youtubeCollection.code': 'ambiguous_submission', 'youtubeCollection.nextAt': new Date(0) },
      $unset: { 'youtubeCollection.failures': 1 } });
    await dispatch(later(2));
    await dispatch(later(10));
    assert.equal((await Account.findById(id).lean()).youtubeCollection.status, 'completed');
  });

  test('does not touch deleted, deleting, archived or paused accounts', async () => {
    for (const patch of [{ deletionStatus: 'pending' }, { status: 'archived' }, { onboardingStage: 'archived' }]) {
      const id = await register();
      await Account.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: patch });
      assert.equal((await verify(id)).status, 404);
    }
    assert.equal(channelCalls, 0);
  });

  test('persists nothing when deletion starts during the provider request', async () => {
    const id = await register();
    provider = async (input) => {
      await Account.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: { deletionStatus: 'pending' } });
      return healthy(input);
    };
    assert.equal((await verify(id)).status, 404);
    const account = await Account.findById(id).lean();
    assert.equal(account.identityStatus, 'pending_verification');
    assert.ok(!account.platformAccountId);
  });

  test('verifies a new account ahead of historical collection and heavy Instagram work', async () => {
    const first = await register();
    await verify(first);
    const second = await register();
    await Account.updateOne({ _id: second }, { $set: { 'youtubeCollection.verificationRequested': true } });
    await Execution.collection.insertMany(Array.from({ length: 40 }, (_, index) => ({ accountId: new mongoose.Types.ObjectId(),
      platform: 'instagram', operation: 'instagram_profile', status: 'queued', idempotencyKey: `ig-${index}`, budgetStatus: 'none', createdAt: new Date() })));
    const body = await dispatch(later(1));
    assert.equal(body.youtubeCollection.code, 'youtube_verified');
  });

  test('does not let an account verified by an older release starve a newly verified one', async () => {
    const old = await register();
    await verify(old);
    const fresh = await register();
    await verify(fresh);
    // Verified before verificationCompletedAt existed, still collecting, and stepped more recently.
    await Account.updateOne({ _id: old }, { $unset: { 'youtubeCollection.verificationCompletedAt': 1 },
      $set: { 'youtubeCollection.lastStepAt': later(0) } });
    await Account.updateOne({ _id: fresh }, { $set: { 'youtubeCollection.lastStepAt': later(-5) } });
    await dispatch(later(1));
    assert.equal((await Account.findById(fresh).lean()).youtubeCollection.status, 'completed');
  });

  test('builds the interactive engine only behind the production gates', async () => {
    const env = { VERCEL: '1', VERCEL_ENV: 'production', UGC_ENABLED: 'true', UGC_DISPATCHER_ENABLED: 'true',
      UGC_WATCHER_HANDOVER: 'released', UGC_SCOPED_VALIDATION_DB: 'true', UGC_PROVIDER_EXECUTION_ENABLED: 'true',
      UGC_PRODUCTION_DB_HOST: 'x.abc.mongodb.net', UGC_PRODUCTION_DB_NAME: 'ugc_validation',
      UGC_YOUTUBE_PUBLIC_COLLECTION_ENABLED: 'true', UGC_YOUTUBE_PROJECT_QUOTA_VERIFIED: 'true', YOUTUBE_API_KEY: 'fixture',
      APIFY_API_TOKEN: 'fixture', UGC_INSTAGRAM_PRIMARY_ACTOR: require('../services/ugc/providers/instagram/adapter').PRIMARY_ACTOR };
    const identity = { host: 'x.abc.mongodb.net', name: 'ugc_validation' };
    const saved = { VERCEL: process.env.VERCEL, VERCEL_ENV: process.env.VERCEL_ENV };
    try {
      Object.assign(process.env, { VERCEL: '1', VERCEL_ENV: 'production' });
      const built = await http.createInteractiveYouTubeEngine({ env, identity });
      assert.equal(built?.youtubePublicCollection, true);
      assert.equal(await http.createInteractiveYouTubeEngine({ env: { ...env, VERCEL_ENV: 'preview' }, identity }), null);
      assert.equal(await http.createInteractiveYouTubeEngine({ env: { ...env, UGC_DISPATCHER_ENABLED: 'false' }, identity }), null);
      assert.equal(await http.createInteractiveYouTubeEngine({ env, identity: { ...identity, name: 'test' } }), null);
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    }
  });
});
