'use strict';

const assert = require('node:assert/strict');
const { after, before, beforeEach, describe, test } = require('node:test');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

const UgcContent = require('../models/UgcContent');
const UgcClassificationAttempt = require('../models/UgcClassificationAttempt');
const UgcBudgetDay = require('../models/UgcBudgetDay');
const Policy = require('../models/UgcRecurringClassificationPolicy');
const { PROMPT_VERSION } = require('../services/ugc/classification/prompt');
const { TAXONOMY_VERSION } = require('../services/ugc/classification/taxonomy');
const {
  enqueueHistoricalClassification,
  backfillHistoricalClassificationQueue,
  processQueuedHistoricalClassification,
} = require('../services/ugc/classification/historicalQueue');
const svc = require('../services/ugc/media/recurringPolicy');

const EXEC_ID = new mongoose.Types.ObjectId();

function contentFields(platformContentId) {
  const now = new Date();
  return {
    schemaVersion: 1,
    platform: 'instagram',
    platformContentId,
    contentType: 'reel',
    contentTypeAvailability: 'present',
    shortsClassification: { value: null, availability: 'unsupported' },
    title: { value: null, availability: 'missing' },
    caption: { value: `Reel ${platformContentId} about college admissions`, availability: 'present' },
    description: { value: null, availability: 'missing' },
    permalink: { value: `https://www.instagram.com/reel/${platformContentId}/`, availability: 'present' },
    publishedAt: now,
    publishedAtAvailability: 'present',
    durationSeconds: { value: 20, availability: 'present' },
    firstDiscoveredAt: now,
    lastObservedAt: now,
    provider: 'apify/instagram-scraper',
    collectionSource: 'historical_backfill',
    firstSourceExecutionId: EXEC_ID,
    lastSourceExecutionId: EXEC_ID,
    fieldAvailability: {},
    ownerPlatformAccountId: '80086680755',
  };
}

describe('historical posts queue for video genre classification', () => {
  let mongo;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_historical_queue_test' });
    await Promise.all([
      UgcContent.createIndexes(),
      UgcClassificationAttempt.createIndexes(),
      Policy.createIndexes(),
      UgcBudgetDay.createIndexes(),
    ]);
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  beforeEach(async () => {
    await Promise.all([
      UgcContent.deleteMany({}),
      UgcClassificationAttempt.deleteMany({}),
      Policy.deleteMany({}),
      UgcBudgetDay.deleteMany({}),
    ]);
  });

  async function activatePolicy() {
    await Policy.create({
      code: svc.DEFAULT_CODE,
      status: 'prepared_inactive',
      promptVersion: PROMPT_VERSION,
      taxonomyVersion: TAXONOMY_VERSION,
      monthlyCeilingUsd: 1,
      dailyCeilingUsd: 0.05,
      maxPerContentUsd: 0.05,
      maxClassificationRequestsPerDay: 8,
      maxTranscriptionRequestsPerDay: 8,
      maxConcurrentJobs: 1,
      maxDurationSeconds: 60,
      historicalBackfill: false,
    });
    const activated = await svc.activatePolicy({ explicitOwnerApproval: true });
    assert.equal(activated.ok, true, activated.code);
    const policy = await Policy.findOne({}).lean();
    assert.equal(policy.historicalBackfill, false);
  }

  test('stores a queued attempt without calling a model, and backfill picks up posts already stored', async () => {
    const first = await UgcContent.create(contentFields('reel-a'));
    const queued = await enqueueHistoricalClassification(first);
    assert.equal(queued.recorded, true);
    assert.equal(queued.state, 'queued');
    assert.equal(queued.liveSubmission, 'disabled');
    const again = await enqueueHistoricalClassification(first);
    assert.equal(again.duplicate, true);
    assert.equal(await UgcClassificationAttempt.countDocuments({}), 1);
    const attempt = await UgcClassificationAttempt.findOne({ contentId: first._id }).lean();
    assert.equal(attempt.status, 'awaiting_evidence');
    assert.equal(attempt.submissionStarted, false);
    assert.equal(attempt.modelCalled, null);

    await UgcContent.create(contentFields('reel-b'));
    const backfill = await backfillHistoricalClassificationQueue();
    assert.equal(backfill.queued, 1);
    assert.equal(await UgcClassificationAttempt.countDocuments({ status: 'awaiting_evidence' }), 2);
    const second = await backfillHistoricalClassificationQueue();
    assert.equal(second.queued, 0);
  });

  test('processes a queued post that an earlier fetch stored, instead of skipping it', async () => {
    await activatePolicy();
    const stored = await UgcContent.create({ ...contentFields('reel-earlier'), collectionSource: null });
    await enqueueHistoricalClassification(stored);
    let calls = 0;
    const result = await processQueuedHistoricalClassification({
      runMultimedia: async (content) => {
        calls += 1;
        await UgcClassificationAttempt.updateOne({ contentId: content._id }, { $set: { status: 'classified', modelCalled: true, submissionStarted: true } });
        return { ok: true, processed: true, code: 'historical_video_classified' };
      },
    });
    assert.equal(calls, 1);
    assert.equal(result.processed, 1);
    const attempt = await UgcClassificationAttempt.findOne({ contentId: stored._id }).lean();
    assert.equal(attempt.status, 'classified');
  });

  test('classifies one queued reel when the cap allows and leaves the next one waiting when the daily cap is exhausted', async () => {
    await activatePolicy();
    const first = await UgcContent.create(contentFields('reel-open'));
    const second = await UgcContent.create(contentFields('reel-waiting'));
    await enqueueHistoricalClassification(first);
    await enqueueHistoricalClassification(await UgcContent.findById(second._id));
    let calls = 0;
    const runMultimedia = async (content) => {
      calls += 1;
      await UgcClassificationAttempt.updateOne(
        { contentId: content._id },
        { $set: { status: 'classified', modelCalled: true, submissionStarted: true } }
      );
      return { ok: true, processed: true, code: 'historical_video_classified' };
    };

    const allowed = await processQueuedHistoricalClassification({ runMultimedia });
    assert.equal(allowed.processed, 1);
    assert.equal(calls, 1);
    const open = await UgcClassificationAttempt.findOne({ platformContentId: 'reel-open' }).lean();
    const waiting = await UgcClassificationAttempt.findOne({ platformContentId: 'reel-waiting' }).lean();
    assert.equal(open.status, 'classified');
    assert.equal(waiting.status, 'awaiting_evidence');

    await UgcBudgetDay.create({
      dayKey: new Date().toISOString().slice(0, 10),
      provider: 'openai-multimedia-classification',
      limitUsd: 0.05,
      limitQuota: 8,
      settledUsd: 0.05,
      consumedQuota: 1,
    });
    const blocked = await processQueuedHistoricalClassification({
      runMultimedia: async () => {
        calls += 1;
        return { ok: true, processed: true };
      },
    });
    assert.equal(blocked.processed, 0);
    assert.equal(blocked.budgetBlocked, true);
    assert.equal(calls, 1);
    const stillWaiting = await UgcClassificationAttempt.findOne({ platformContentId: 'reel-waiting' }).lean();
    assert.equal(stillWaiting.status, 'budget_blocked');
    assert.equal(stillWaiting.submissionStarted, false);
    assert.notEqual(stillWaiting.modelCalled, true);
  });
});
