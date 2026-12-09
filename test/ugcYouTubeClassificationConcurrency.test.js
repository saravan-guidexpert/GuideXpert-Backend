'use strict';

process.env.UGC_ENABLED = 'true';

const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');

const UgcContent = require('../models/UgcContent');
const UgcClassificationAttempt = require('../models/UgcClassificationAttempt');
const UgcContentClassification = require('../models/UgcContentClassification');
const UgcAutomationSettings = require('../models/UgcAutomationSettings');
const { DERIVED_POLICY_VERSION, PROJECT_ID, API_CLIENT } = require('../services/ugc/policy/capabilities');
const { runYouTubeClassification } = require('../services/ugc/classification/youtubeQueue');
const { recoverExpiredLeases, claimAttempt } = require('../services/ugc/classification/lifecycle');
const { seedEligibleContent, clearEligibleContent } = require('./helpers/ugcEligibleContent');

const NOW = new Date();

describe('YouTube classification queue: eligibility, idempotency, concurrency (mock provider only)', { timeout: 120000 }, () => {
  let mongod;
  const previous = process.env.UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED;
  before(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri(), { dbName: 'ugc_youtube_class_concurrency' });
  });
  after(async () => {
    await mongoose.disconnect();
    await mongod.stop();
    if (previous === undefined) delete process.env.UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED;
    else process.env.UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED = previous;
  });
  beforeEach(async () => {
    await clearEligibleContent();
    for (const model of [UgcClassificationAttempt, UgcContentClassification, UgcAutomationSettings]) await model.collection.deleteMany({});
    process.env.UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED = 'true';
  });

  async function approve() {
    await UgcAutomationSettings.create({
      key: 'global',
      youtubeApproval: {
        source: 'youtube_written_approval', evidenceRef: 'fixture-only', approvedOn: '2020-01-01T00:00:00.000Z',
        policyVersion: DERIVED_POLICY_VERSION, projectId: PROJECT_ID, apiClient: API_CLIENT,
        derivedAnalytics: true, useCases: ['content_categorization'],
      },
    });
  }
  async function newVideo() {
    const seeded = await seedEligibleContent({ platform: 'youtube' });
    await UgcContent.collection.updateOne({ _id: seeded.contentId }, { $set: { lastObservedAt: NOW, publishedAt: NOW } });
    return seeded;
  }

  test('a newly collected eligible video is queued automatically, exactly once, even under concurrent runs', async () => {
    await approve();
    const { contentId } = await newVideo();
    await Promise.all([1, 2, 3].map(() => runYouTubeClassification({ env: process.env, now: NOW, provider: 'mock', limit: 1 })));
    assert.equal(await UgcClassificationAttempt.countDocuments({ contentId }), 1, 'one attempt per video');
    assert.ok(await UgcContentClassification.countDocuments({ contentId }) <= 1, 'never classified twice');
  });

  test('without the recorded approval nothing is queued, even for new eligible videos', async () => {
    const { contentId } = await newVideo();
    const result = await runYouTubeClassification({ env: process.env, now: NOW, provider: 'mock' });
    assert.equal(result.code, 'youtube_categorization_unavailable');
    assert.equal(await UgcClassificationAttempt.countDocuments({ contentId }), 0);
  });

  test('an attempt is claimed by exactly one of many concurrent workers', async () => {
    const { contentId } = await newVideo();
    await UgcClassificationAttempt.collection.insertOne({
      _id: new mongoose.Types.ObjectId(), contentId, platform: 'youtube', idempotencyKey: `k-${contentId}`, status: 'pending',
      submissionStarted: false, ambiguous: false, leaseExpiresAt: null, createdAt: NOW, updatedAt: NOW,
    });
    const claims = await Promise.all([1, 2, 3, 4].map((n) => claimAttempt({ owner: `w${n}`, now: NOW, platform: 'youtube' })));
    assert.equal(claims.filter(Boolean).length, 1);
  });

  test('an expired lease before any submission returns the attempt to the queue; after submission it is never repeated', async () => {
    const a = await newVideo();
    const b = await newVideo();
    const base = { platform: 'youtube', status: 'processing', leaseToken: 't', leaseExpiresAt: new Date(NOW.getTime() - 1000), createdAt: NOW, updatedAt: NOW };
    await UgcClassificationAttempt.collection.insertMany([
      { _id: new mongoose.Types.ObjectId(), contentId: a.contentId, idempotencyKey: `k-${a.contentId}`, submissionStarted: false, ...base },
      { _id: new mongoose.Types.ObjectId(), contentId: b.contentId, idempotencyKey: `k-${b.contentId}`, submissionStarted: true, ...base },
    ]);
    await recoverExpiredLeases({ now: NOW });
    const first = await UgcClassificationAttempt.findOne({ contentId: a.contentId }).lean();
    const second = await UgcClassificationAttempt.findOne({ contentId: b.contentId }).lean();
    assert.equal(first.status, 'pending');
    assert.equal(second.status, 'submission_unknown');
    assert.equal(second.ambiguous, true);
  });
});
