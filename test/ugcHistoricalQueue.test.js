'use strict';

const assert = require('node:assert/strict');
const { after, before, beforeEach, describe, test } = require('node:test');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

const UgcContent = require('../models/UgcContent');
const UgcClassificationAttempt = require('../models/UgcClassificationAttempt');
const UgcBudgetDay = require('../models/UgcBudgetDay');
const {
  enqueueHistoricalClassification,
  backfillHistoricalClassificationQueue,
  processQueuedHistoricalClassification,
  processClassificationQueue,
  MAX_QUEUE_FAILURES,
} = require('../services/ugc/classification/historicalQueue');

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
      UgcBudgetDay.deleteMany({}),
    ]);
  });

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

  test('a fully spent daily ledger never holds a queued post back', async () => {
    const first = await UgcContent.create(contentFields('reel-open'));
    const second = await UgcContent.create(contentFields('reel-also-open'));
    await enqueueHistoricalClassification(first);
    await enqueueHistoricalClassification(await UgcContent.findById(second._id));
    await UgcBudgetDay.create({
      dayKey: new Date().toISOString().slice(0, 10),
      provider: 'openai-multimedia-classification',
      limitUsd: 0.05,
      limitQuota: 8,
      settledUsd: 5,
      consumedQuota: 800,
    });
    let calls = 0;
    const runMultimedia = async (content) => {
      calls += 1;
      await UgcClassificationAttempt.updateOne(
        { contentId: content._id },
        { $set: { status: 'classified', modelCalled: true, submissionStarted: true } }
      );
      return { ok: true, processed: true, code: 'historical_video_classified' };
    };
    const one = await processQueuedHistoricalClassification({ runMultimedia });
    const two = await processQueuedHistoricalClassification({ runMultimedia });
    assert.equal(one.processed, 1);
    assert.equal(two.processed, 1);
    assert.equal(calls, 2);
    assert.equal(await UgcClassificationAttempt.countDocuments({ status: 'classified' }), 2);
    assert.equal(await UgcClassificationAttempt.countDocuments({ status: 'budget_blocked' }), 0);
  });

  test('a legacy budget_blocked row is an ordinary queued post', async () => {
    const stored = await UgcContent.create(contentFields('reel-legacy'));
    await enqueueHistoricalClassification(stored);
    await UgcClassificationAttempt.updateOne({ contentId: stored._id }, { $set: { status: 'budget_blocked' } });
    const result = await processQueuedHistoricalClassification({
      runMultimedia: async (content) => {
        await UgcClassificationAttempt.updateOne({ contentId: content._id }, { $set: { status: 'classified', modelCalled: true, submissionStarted: true } });
        return { ok: true, processed: true };
      },
    });
    assert.equal(result.processed, 1);
  });

  test('the queue loop works through several posts in one run and stops when the queue is empty', async () => {
    for (const id of ['q1', 'q2', 'q3', 'q4']) await queuePost(id);
    const seen = [];
    const run = () => processClassificationQueue({
      maxPosts: 3,
      runMultimedia: async (content) => {
        seen.push(content.platformContentId);
        await markClassified(content);
        return { ok: true, processed: true, code: 'historical_video_classified' };
      },
    });
    const first = await run();
    assert.equal(first.processed, 3);
    assert.equal(first.attempted, 3);
    const second = await run();
    assert.equal(second.processed, 1);
    assert.equal(second.code, 'queue_drained');
    assert.deepEqual(seen.sort(), ['q1', 'q2', 'q3', 'q4']);
  });

  test('posts found by a sync are classified before older historical posts', async () => {
    const older = await queuePost('older-historical');
    const fresh = await UgcContent.create({ ...contentFields('fresh-post'), collectionSource: null });
    await enqueueHistoricalClassification(fresh, { queueSource: 'new_post' });
    assert.ok(older);
    const seen = [];
    await processClassificationQueue({
      maxPosts: 2,
      runMultimedia: async (content) => {
        seen.push(content.platformContentId);
        await markClassified(content);
        return { ok: true, processed: true };
      },
    });
    assert.deepEqual(seen, ['fresh-post', 'older-historical']);
  });

  test('a provider rate limit stops the loop, keeps the post and counts no failure', async () => {
    const head = await queuePost('limited');
    await queuePost('behind');
    const now = new Date('2026-12-05T04:00:00.000Z');
    let calls = 0;
    const result = await processClassificationQueue({
      now,
      maxPosts: 3,
      runMultimedia: async () => {
        calls += 1;
        return { ok: false, processed: false, code: 'openai_rate_limited', rateLimited: true, retryAfterMs: 90 * 1000 };
      },
    });
    assert.equal(calls, 1, 'the loop does not hammer a limited provider');
    assert.equal(result.processed, 0);
    const row = await UgcClassificationAttempt.findOne({ contentId: head._id }).lean();
    assert.equal(row.status, 'awaiting_evidence');
    assert.equal(row.queueAttempts, 0);
    assert.equal(row.rateLimitedCount, 1);
    assert.equal(row.queueNextAt.getTime(), now.getTime() + 90 * 1000);
  });

  test('an administrator pause stops the loop before the next post', async () => {
    await queuePost('p1');
    await queuePost('p2');
    let calls = 0;
    const result = await processClassificationQueue({
      maxPosts: 3,
      shouldContinue: async () => calls === 0,
      runMultimedia: async (content) => {
        calls += 1;
        await markClassified(content);
        return { ok: true, processed: true };
      },
    });
    assert.equal(calls, 1);
    assert.equal(result.code, 'automation_stopped');
  });

  test('media that cannot be recovered ends the post as media expired and is never classified', async () => {
    const head = await queuePost('gone');
    const result = await processClassificationQueue({
      maxPosts: 1,
      runMultimedia: async () => ({ ok: false, processed: false, code: 'media_expired', terminal: true }),
    });
    assert.equal(result.processed, 0);
    const row = await UgcClassificationAttempt.findOne({ contentId: head._id }).lean();
    assert.equal(row.status, 'skipped');
    assert.equal(row.error.code, 'media_expired');
    assert.equal(row.modelCalled, null);
  });

  async function queuePost(id) {
    const stored = await UgcContent.create(contentFields(id));
    await enqueueHistoricalClassification(stored);
    return stored;
  }

  function markClassified(content) {
    return UgcClassificationAttempt.updateOne(
      { contentId: content._id },
      { $set: { status: 'classified', modelCalled: true, submissionStarted: true } }
    );
  }

  test('a failing post at the head of the queue is paced and the next post is processed', async () => {
    const head = await queuePost('reel-bad');
    const next = await queuePost('reel-good');
    const now = new Date('2026-12-05T04:00:00.000Z');
    const seen = [];
    const run = (at) => processQueuedHistoricalClassification({
      now: at,
      runMultimedia: async (content) => {
        seen.push(String(content.platformContentId));
        if (content.platformContentId === 'reel-bad') return { ok: false, processed: false, code: 'media_handoff_capture_failed' };
        await markClassified(content);
        return { ok: true, processed: true, code: 'historical_video_classified' };
      },
    });

    const first = await run(now);
    assert.equal(first.processed, 0);
    const paced = await UgcClassificationAttempt.findOne({ contentId: head._id }).lean();
    assert.equal(paced.queueAttempts, 1);
    assert.equal(paced.queueLastCode, 'media_handoff_capture_failed');
    assert.equal(paced.queueNextAt.getTime(), now.getTime() + 15 * 60 * 1000);
    assert.equal(paced.status, 'awaiting_evidence');

    const second = await run(new Date(now.getTime() + 5 * 60 * 1000));
    assert.equal(second.processed, 1);
    assert.deepEqual(seen, ['reel-bad', 'reel-good']);
    assert.equal((await UgcClassificationAttempt.findOne({ contentId: next._id }).lean()).status, 'classified');

    const third = await run(new Date(now.getTime() + 20 * 60 * 1000));
    assert.equal(third.processed, 0);
    assert.deepEqual(seen, ['reel-bad', 'reel-good', 'reel-bad']);
  });

  test('a thrown error counts as one failed try for that post only', async () => {
    const head = await queuePost('reel-throws');
    const result = await processQueuedHistoricalClassification({
      now: new Date('2026-12-05T04:00:00.000Z'),
      runMultimedia: async () => { throw new Error('boom'); },
    });
    assert.equal(result.processed, 0);
    const row = await UgcClassificationAttempt.findOne({ contentId: head._id }).lean();
    assert.equal(row.queueAttempts, 1);
    assert.equal(row.queueLastCode, 'historical_classification_error');
  });

  test('a post that cannot be fixed by retrying leaves the queue with a reason', async () => {
    const head = await queuePost('reel-no-media');
    const result = await processQueuedHistoricalClassification({
      now: new Date('2026-12-05T04:00:00.000Z'),
      runMultimedia: async () => ({ ok: false, processed: false, code: 'historical_video_url_missing' }),
    });
    assert.equal(result.processed, 0);
    const row = await UgcClassificationAttempt.findOne({ contentId: head._id }).lean();
    assert.equal(row.status, 'skipped');
    assert.equal(row.error.retryable, false);
    assert.equal(row.queueNextAt, null);
  });

  test('a post that keeps failing leaves the queue after the last allowed try', async () => {
    const head = await queuePost('reel-keeps-failing');
    let at = new Date('2026-12-05T04:00:00.000Z');
    for (let i = 0; i < MAX_QUEUE_FAILURES; i += 1) {
      await processQueuedHistoricalClassification({
        now: at,
        runMultimedia: async () => ({ ok: false, processed: false, code: 'media_handoff_capture_failed' }),
      });
      at = new Date(at.getTime() + 7 * 60 * 60 * 1000);
    }
    const row = await UgcClassificationAttempt.findOne({ contentId: head._id }).lean();
    assert.equal(row.status, 'skipped');
    assert.equal(row.queueAttempts, MAX_QUEUE_FAILURES);
  });

  test('a pending media run is rechecked soon and does not use up the failure allowance', async () => {
    const head = await queuePost('reel-pending');
    const now = new Date('2026-12-05T04:00:00.000Z');
    await processQueuedHistoricalClassification({
      now,
      runMultimedia: async () => ({ ok: false, processed: false, code: 'media_run_pending', deferred: true }),
    });
    const row = await UgcClassificationAttempt.findOne({ contentId: head._id }).lean();
    assert.equal(row.status, 'awaiting_evidence');
    assert.equal(row.queueNextAt.getTime(), now.getTime() + 4 * 60 * 1000);
  });
});
