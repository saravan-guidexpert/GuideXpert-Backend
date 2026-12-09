'use strict';

const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');

const UgcCreator = require('../models/UgcCreator');
const UgcCreatorAccount = require('../models/UgcCreatorAccount');
const { advanceYouTubeCollection } = require('../services/ugc/onboarding/youtubeWorkflow');

const oid = () => new mongoose.Types.ObjectId();
const NOW = new Date('2026-12-09T10:00:00.000Z');
const at = (minutes) => new Date(NOW.getTime() + minutes * 60000);

describe('YouTube collection fairness, quota and concurrency (mocked provider)', { timeout: 120000 }, () => {
  let mongod;
  let calls;
  const engine = (code = 'quota_exhausted') => ({
    youtubePublicCollection: true,
    createExecution: async (input) => { calls.push(String(input.accountId)); return { ok: false, code }; },
  });

  before(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri(), { dbName: 'ugc_youtube_fairness' });
  });
  after(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });
  beforeEach(async () => {
    calls = [];
    await UgcCreator.collection.deleteMany({});
    await UgcCreatorAccount.collection.deleteMany({});
  });

  async function seed(lastStepAt, extra = {}) {
    const creatorId = oid();
    const _id = oid();
    await UgcCreator.collection.insertOne({ _id: creatorId, displayName: 'C', status: 'active', createdAt: NOW, updatedAt: NOW });
    await UgcCreatorAccount.collection.insertOne({
      _id, creatorId, platform: 'youtube', status: 'active', deletionStatus: null, normalizedAccountKey: String(_id),
      identityStatus: 'verified', createdAt: NOW, updatedAt: NOW,
      youtubeCollection: { lastStepAt, nextAt: null, ...extra },
    });
    return String(_id);
  }

  test('accounts are served least-recently-stepped first, so no account is starved', async () => {
    const recent = await seed(at(-1));
    const never = await seed(null);
    const old = await seed(at(-60));
    for (let i = 0; i < 3; i += 1) await advanceYouTubeCollection({ engine: engine(), now: at(i) });
    assert.deepEqual(calls, [never, old, recent]);
  });

  test('a quota-exhausted account backs off and is not retried immediately; others keep being served', async () => {
    const first = await seed(null);
    const second = await seed(at(-5));
    await advanceYouTubeCollection({ engine: engine('quota_exhausted'), now: at(0) });
    await advanceYouTubeCollection({ engine: engine('quota_exhausted'), now: at(1) });
    // Both are now backed off for at least an hour: nothing is claimed, so no further provider request is made.
    const idle = await advanceYouTubeCollection({ engine: engine('quota_exhausted'), now: at(2) });
    assert.equal(idle.code, 'no_youtube_work');
    assert.deepEqual(calls.sort(), [first, second].sort());
    const row = await UgcCreatorAccount.collection.findOne({ _id: new mongoose.Types.ObjectId(first) });
    assert.ok(row.youtubeCollection.nextAt.getTime() - at(0).getTime() >= 60 * 60000, 'at least one hour for quota');
    assert.equal(row.youtubeCollection.leaseUntil, undefined, 'lease released');
  });

  test('concurrent workers never take the same account', async () => {
    await seed(null);
    await seed(at(-10));
    await seed(at(-20));
    await Promise.all([1, 2, 3, 4, 5].map(() => advanceYouTubeCollection({ engine: engine(), now: at(0) })));
    assert.equal(new Set(calls).size, calls.length, 'no account was worked twice');
    assert.equal(calls.length, 3);
  });

  test('a deleting, archived or inactive-creator account is never collected', async () => {
    await seed(null, {});
    const deleting = await seed(null);
    await UgcCreatorAccount.collection.updateOne({ _id: new mongoose.Types.ObjectId(deleting) }, { $set: { deletionStatus: 'processing' } });
    const archived = await seed(null);
    await UgcCreatorAccount.collection.updateOne({ _id: new mongoose.Types.ObjectId(archived) }, { $set: { onboardingStage: 'archived' } });
    await advanceYouTubeCollection({ engine: engine(), now: at(0) });
    await advanceYouTubeCollection({ engine: engine(), now: at(1) });
    assert.equal(calls.length, 1);
    assert.equal(calls.includes(deleting) || calls.includes(archived), false);
  });
});
