'use strict';

// Regression tests for the production incident of 8 December 2026: a timed-out provider job kept its
// account slot forever, so every later synchronization failed with duplicate_operation.
const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');
const UgcCreator = require('../models/UgcCreator');
const UgcCreatorAccount = require('../models/UgcCreatorAccount');
const UgcProviderExecution = require('../models/UgcProviderExecution');
const { createInstagramAdapter } = require('../services/ugc/providers/instagram/adapter');
const { createYouTubeAdapter } = require('../services/ugc/providers/youtube/adapter');
const { createExecutionEngine } = require('../services/ugc/execution/engine');

const HOUR = 60 * 60 * 1000;

describe('UGC stuck provider job recovery', { timeout: 180000, concurrency: 1 }, () => {
  let mongo;
  let adminId;
  let current;
  let runStatus;
  let posts;
  let statusFails;
  let datasetFails;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_stuck_job_test' });
    await UgcProviderExecution.init();
    adminId = new mongoose.Types.ObjectId();
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  beforeEach(async () => {
    current = new Date();
    runStatus = 'RUNNING';
    posts = 0;
    statusFails = false;
    datasetFails = false;
    await Promise.all([
      UgcCreator.deleteMany({}),
      UgcCreatorAccount.deleteMany({}),
      UgcProviderExecution.deleteMany({}),
      mongoose.connection.collection('ugc_budget_days').deleteMany({}),
    ]);
  });

  const advance = (ms) => { current = new Date(current.getTime() + ms); };

  async function seed(platform = 'instagram') {
    const creator = await UgcCreator.create({ displayName: 'Creator', createdBy: adminId, updatedBy: adminId });
    return UgcCreatorAccount.create({
      creatorId: creator._id,
      platform,
      canonicalProfileUrl: platform === 'instagram' ? 'https://www.instagram.com/example/' : 'https://www.youtube.com/@example',
      normalizedAccountKey: `${platform}:handle:example`,
      handle: 'example',
      createdBy: adminId,
      updatedBy: adminId,
    });
  }

  async function request(options) {
    if (options.method === 'POST') {
      posts += 1;
      return { status: 201, body: { data: { id: `run-${posts}`, status: 'RUNNING', defaultDatasetId: 'data' } } };
    }
    if (options.path.startsWith('/datasets/')) {
      return datasetFails ? { status: 404, body: {} } : { status: 200, body: [] };
    }
    if (statusFails) return { status: 500, body: {} };
    return { status: 200, body: { data: { id: 'run-1', status: runStatus, defaultDatasetId: 'data' } } };
  }

  function engine(extra = {}) {
    return createExecutionEngine({
      unrestricted: true,
      now: () => current,
      leaseMs: 1000,
      pollIntervalMs: 1000,
      maxBackoffMs: 4000,
      maxPollDurationMs: 10000,
      instagram: createInstagramAdapter({ request }),
      ...extra,
    });
  }

  function create(target, account, key, operation = 'instagram_content') {
    return target.createExecution({
      creatorId: account.creatorId,
      accountId: account._id,
      operation,
      idempotencyKey: key,
      unrestricted: true,
      resultsLimit: 5,
      actorId: adminId,
    });
  }

  async function submitted(account, key = 'first') {
    const target = engine();
    const created = await create(target, account, key);
    await target.submitExecution(created.execution._id, 'worker');
    return { target, id: created.execution._id };
  }

  const read = (id) => UgcProviderExecution.findById(id).lean();

  test('a late poll asks the provider and keeps a successful run', async () => {
    const account = await seed();
    const { target, id } = await submitted(account);
    runStatus = 'SUCCEEDED';
    advance(10 * HOUR);
    await target.pollDue({ workerId: 'worker' });
    assert.equal((await read(id)).status, 'succeeded');
  });

  test('a finished run whose results cannot be read does not hold the slot', async () => {
    const account = await seed();
    const { target, id } = await submitted(account);
    runStatus = 'SUCCEEDED';
    datasetFails = true;
    advance(HOUR);
    await target.pollDue({ workerId: 'worker' });
    assert.equal((await read(id)).status, 'failed');
    assert.equal((await create(target, account, 'next')).ok, true);
  });

  test('a timed-out run still working at the provider keeps blocking a duplicate', async () => {
    const account = await seed();
    const { target, id } = await submitted(account);
    advance(HOUR);
    await target.pollDue({ workerId: 'worker' });
    assert.equal((await read(id)).status, 'timed_out');
    const next = await create(target, account, 'next');
    assert.equal(next.code, 'duplicate_operation');
    assert.equal(posts, 1);
  });

  test('a timed-out run is released once the provider reports it ended', async () => {
    const account = await seed();
    const { target, id } = await submitted(account);
    advance(HOUR);
    await target.pollDue({ workerId: 'worker' });
    runStatus = 'SUCCEEDED';
    const next = await create(target, account, 'next');
    assert.equal(next.ok, true);
    const old = await read(id);
    assert.equal(old.status, 'failed');
    assert.equal(old.chargeState, 'unknown', 'an unreported charge is not invented');
  });

  test('a timed-out run that cannot be checked is released only after a day', async () => {
    const account = await seed();
    const { target, id } = await submitted(account);
    statusFails = true;
    advance(HOUR);
    await target.pollDue({ workerId: 'worker' });
    assert.equal((await read(id)).status, 'timed_out');
    assert.equal((await create(target, account, 'next')).code, 'duplicate_operation');
    advance(24 * HOUR);
    assert.equal((await create(target, account, 'later')).ok, true);
  });

  test('an ambiguous submission stays quarantined for a day, then releases', async () => {
    const account = await seed();
    const broken = engine({
      instagram: createInstagramAdapter({ request: async () => { const error = new Error('socket timeout'); error.code = 'timeout'; throw error; } }),
    });
    const created = await create(broken, account, 'first');
    await broken.submitExecution(created.execution._id, 'worker');
    advance(23 * HOUR);
    assert.equal((await create(engine(), account, 'soon')).code, 'duplicate_operation');
    advance(2 * HOUR);
    assert.equal((await create(engine(), account, 'later')).ok, true);
  });

  test('a job abandoned during submission or before it is recovered', async () => {
    const account = await seed();
    const crashed = engine({ hooks: { afterIntent: async () => { throw new Error('process stopped'); } } });
    const stuck = await create(crashed, account, 'first');
    await assert.rejects(() => crashed.submitExecution(stuck.execution._id, 'worker'));
    advance(25 * HOUR);
    assert.equal((await create(engine(), account, 'next')).ok, true);

    // The new job is never submitted; an hour later it gives up its slot.
    advance(HOUR);
    assert.equal((await create(engine(), account, 'third')).ok, true);
    assert.equal(posts, 0);
  });

  test('replaying the same key returns the same job and releases nothing', async () => {
    const account = await seed();
    const { target, id } = await submitted(account);
    advance(HOUR);
    await target.pollDue({ workerId: 'worker' });
    runStatus = 'SUCCEEDED';
    const replay = await create(target, account, 'first');
    assert.equal(String(replay.execution._id), String(id));
    assert.equal((await read(id)).status, 'timed_out');
  });

  test('a YouTube channel blocked by a held slot is picked up again', async () => {
    const { advanceYouTubeCollection } = require('../services/ugc/onboarding/youtubeWorkflow');
    const account = await seed('youtube');
    await UgcCreatorAccount.collection.updateOne({ _id: account._id }, { $set: {
      identityStatus: 'verified', onboardingStage: 'active',
      youtubeCollection: { code: 'duplicate_operation', blocked: true, status: 'blocked', failures: 6, nextAt: null, cycle: 'c', phase: 'profile', page: 0 },
    } });
    const youtube = createYouTubeAdapter({ request: async () => ({ status: 200, body: { items: [] } }), apiKey: 'test' });
    const target = engine({ youtube, instagram: null });
    target.youtubePublicCollection = true;
    const result = await advanceYouTubeCollection({ engine: target, now: current });
    assert.notEqual(result.code, 'no_youtube_work');
    assert.notEqual(result.code, 'duplicate_operation');
  });

  test('an interrupted YouTube read gives up its slot', async () => {
    const account = await seed('youtube');
    const youtube = createYouTubeAdapter({ request: async () => ({ status: 200, body: { items: [] } }), apiKey: 'test' });
    const target = engine({ youtube, instagram: null });
    const first = await create(target, account, 'first', 'youtube_channel');
    for (const status of ['timed_out', 'submitted', 'running']) {
      await UgcProviderExecution.updateMany({ status: { $in: ['queued', 'timed_out', 'submitted', 'running'] } }, { $set: { status } });
      advance(HOUR);
      const next = await create(target, account, `after-${status}`, 'youtube_channel');
      assert.equal(next.ok, true, status);
    }
    assert.equal((await read(first.execution._id)).status, 'failed');
  });
});
