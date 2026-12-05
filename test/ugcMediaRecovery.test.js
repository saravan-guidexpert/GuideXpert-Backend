'use strict';

/**
 * Deduplicated media recovery for queued posts whose media references expired.
 * Tiers: ready handoff, the post's own earlier dataset, at most one new provider run. Every provider response is a
 * deterministic mock: no Apify request leaves this process.
 */

process.env.ADMIN_JWT_SECRET = 'media-recovery-test-secret';

const assert = require('node:assert/strict');
const { after, before, beforeEach, describe, test } = require('node:test');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

const UgcContent = require('../models/UgcContent');
const UgcMediaHandoff = require('../models/UgcMediaHandoff');
const UgcMediaRecovery = require('../models/UgcMediaRecovery');
const UgcProviderExecution = require('../models/UgcProviderExecution');
const UgcBudgetDay = require('../models/UgcBudgetDay');
const { recoverMedia, markMediaExpired, RECOVERY_LEDGER } = require('../services/ugc/media/recovery');
const { resetMediaHandoffsForTests, captureMediaHandoffFromRaw } = require('../services/ugc/media');

const ENV = {
  ADMIN_JWT_SECRET: 'media-recovery-test-secret',
  UGC_ENABLED: 'true',
  UGC_CLASSIFICATION_ENABLED: 'true',
  UGC_MEDIA_DOWNLOAD_ENABLED: 'true',
};
const lookup = async () => [{ address: '157.240.0.1' }];
const FUTURE = '2031-06-01T12:00:00.000Z';
const PAST = '2020-06-01T12:00:00.000Z';
const EXEC_ID = new mongoose.Types.ObjectId();

describe('media recovery for queued posts', { timeout: 120000 }, () => {
  let mongo;
  let sequence = 0;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_media_recovery_test' });
    await Promise.all([UgcContent.createIndexes(), UgcMediaHandoff.createIndexes(), UgcMediaRecovery.createIndexes(), UgcBudgetDay.createIndexes()]);
    Object.assign(process.env, ENV);
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  beforeEach(async () => {
    await Promise.all([UgcContent.deleteMany({}), UgcMediaHandoff.deleteMany({}), UgcMediaRecovery.deleteMany({}), UgcProviderExecution.deleteMany({}), UgcBudgetDay.deleteMany({})]);
    await resetMediaHandoffsForTests();
  });

  async function seedContent() {
    sequence += 1;
    const id = `rec-${sequence}`;
    const _id = new mongoose.Types.ObjectId();
    await UgcContent.collection.insertOne({
      _id,
      schemaVersion: 1,
      platform: 'instagram',
      platformContentId: id,
      contentType: 'reel',
      contentTypeAvailability: 'present',
      shortsClassification: { value: null, availability: 'unsupported' },
      title: { value: null, availability: 'unsupported' },
      caption: { value: 'A reel', availability: 'present' },
      description: { value: null, availability: 'missing' },
      permalink: { value: `https://www.instagram.com/reel/${id}/`, availability: 'present' },
      publishedAt: new Date(),
      publishedAtAvailability: 'present',
      durationSeconds: { value: 20, availability: 'present' },
      firstDiscoveredAt: new Date(),
      lastObservedAt: new Date(),
      provider: 'apify',
      firstSourceExecutionId: EXEC_ID,
      lastSourceExecutionId: EXEC_ID,
      fieldAvailability: {},
      ownerPlatformAccountId: '1',
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    return UgcContent.findById(_id).lean();
  }

  function rawItem(content, expiresAt = FUTURE) {
    return { id: content.platformContentId, shortCode: content.platformContentId, videoUrl: `https://scontent.cdninstagram.com/v/t50-${content.platformContentId}.mp4?oh=1`, mediaUrlsExpireAt: expiresAt };
  }

  function adapterFor(content, overrides = {}) {
    const state = { submitted: 0, runs: 0, datasetReads: 0 };
    const adapter = {
      state,
      async submitRun() {
        state.submitted += 1;
        return { outcome: 'succeeded', runId: 'run-1', datasetId: 'ds-1', estimatedUsd: 0.0023, actualChargedUsd: 0.0021 };
      },
      async getRun(runId) {
        state.runs += 1;
        return { outcome: 'succeeded', runId, datasetId: `ds-of-${runId}`, actualChargedUsd: runId === 'run-1' ? 0.0021 : null };
      },
      async getDatasetItems() {
        state.datasetReads += 1;
        return [rawItem(content)];
      },
      ...overrides,
    };
    return adapter;
  }

  const recoverOptions = (adapter, extra = {}) => ({ env: ENV, lookup, adapter, ...extra });

  test('a ready handoff is used as it is, with no provider call and no recovery row', async () => {
    const content = await seedContent();
    await captureMediaHandoffFromRaw(rawItem(content), { platform: 'instagram', platformContentId: content.platformContentId, contentType: 'reel', contentId: content._id }, { env: ENV, lookup });
    const adapter = adapterFor(content);
    const result = await recoverMedia(content, null, recoverOptions(adapter));
    assert.equal(result.ok, true);
    assert.equal(result.tier, 'handoff');
    assert.deepEqual(adapter.state, { submitted: 0, runs: 0, datasetReads: 0 });
    assert.equal(await UgcMediaRecovery.countDocuments({}), 0);
  });

  test('without a ready handoff the post\'s own earlier dataset is read first and no run is started', async () => {
    const content = await seedContent();
    await UgcProviderExecution.collection.insertOne({ _id: EXEC_ID, providerRunId: 'earlier-run', createdAt: new Date(), updatedAt: new Date() });
    const adapter = adapterFor(content, {
      async getRun(runId) { return { outcome: 'succeeded', runId, datasetId: 'earlier-ds' }; },
    });
    const result = await recoverMedia(content, null, recoverOptions(adapter));
    assert.equal(result.ok, true);
    assert.equal(result.tier, 'execution_dataset');
    assert.equal(adapter.state.submitted, 0, 'no actor run');
    const row = await UgcMediaRecovery.findOne({ contentId: content._id }).lean();
    assert.equal(row.state, 'recovered');
    assert.equal(row.tier, 'execution_dataset');
    assert.equal(row.datasetReads, 1);
  });

  test('when the earlier dataset is gone exactly one provider run is started, its id is stored and the cost is recorded', async () => {
    const content = await seedContent();
    const adapter = adapterFor(content);
    const result = await recoverMedia(content, null, recoverOptions(adapter));
    assert.equal(result.ok, true);
    assert.equal(result.tier, 'apify_run');
    assert.equal(adapter.state.submitted, 1);
    const row = await UgcMediaRecovery.findOne({ contentId: content._id }).lean();
    assert.equal(row.runId, 'run-1');
    assert.equal(row.state, 'recovered');
    assert.equal(row.attempts, 1);
    assert.equal(row.confirmedUsd, 0.0021);
    const day = await UgcBudgetDay.findOne({ provider: RECOVERY_LEDGER }).lean();
    assert.equal(day.settledUsd, 0.0021, 'recorded for monitoring, never used to refuse the run');
  });

  test('recovering the same post again never starts a second run', async () => {
    const content = await seedContent();
    const adapter = adapterFor(content);
    await recoverMedia(content, null, recoverOptions(adapter));
    await UgcMediaHandoff.deleteMany({});
    await resetMediaHandoffsForTests();
    const again = await recoverMedia(content, null, recoverOptions(adapter));
    assert.equal(again.ok, true);
    assert.equal(adapter.state.submitted, 1, 'the stored run is read again');
  });

  test('two workers recovering one post start only one run', async () => {
    const content = await seedContent();
    const adapter = adapterFor(content);
    const results = await Promise.all([recoverMedia(content, null, recoverOptions(adapter)), recoverMedia(content, null, recoverOptions(adapter))]);
    assert.equal(adapter.state.submitted, 1);
    assert.equal(results.filter((row) => row.ok === true).length >= 1, true);
  });

  test('a rate limited or rejected submission returns the claim and waits; it is not a failure and not a started run', async () => {
    const content = await seedContent();
    const adapter = adapterFor(content, {
      async submitRun() { throw Object.assign(new Error('limited'), { code: 'rate_limited', retryAfterMs: 120000, submission: 'rejected' }); },
    });
    const result = await recoverMedia(content, null, recoverOptions(adapter));
    assert.equal(result.ok, false);
    assert.equal(result.deferred, true);
    assert.equal(result.rateLimited, true);
    assert.equal(result.retryAfterMs, 120000);
    const row = await UgcMediaRecovery.findOne({ contentId: content._id }).lean();
    assert.equal(row.attempts, 0, 'the claim was returned');
    assert.equal(row.runId, null);
    assert.equal(row.state, 'none');
  });

  test('an ambiguous submission is claimed once and never repeated, and a stale one ends as expired', async () => {
    const content = await seedContent();
    const adapter = adapterFor(content, { async submitRun() { return { outcome: 'ambiguous_submission' }; } });
    const first = await recoverMedia(content, null, recoverOptions(adapter));
    assert.equal(first.code, 'media_run_pending');
    const waiting = await recoverMedia(content, null, recoverOptions(adapter));
    assert.equal(waiting.code, 'media_run_pending', 'within the grace period the run is not repeated');
    const later = await recoverMedia(content, null, recoverOptions(adapter, { now: new Date(Date.now() + 60 * 60 * 1000) }));
    assert.equal(later.code, 'media_expired');
    assert.equal(later.terminal, true);
    const row = await UgcMediaRecovery.findOne({ contentId: content._id }).lean();
    assert.equal(row.attempts, 1, 'only one run was ever claimed');
  });

  test('media whose references are all expired ends as media expired without a second run', async () => {
    const content = await seedContent();
    const adapter = adapterFor(content, { async getDatasetItems() { return [rawItem(content, PAST)]; } });
    const result = await recoverMedia(content, null, recoverOptions(adapter));
    assert.equal(result.ok, false);
    assert.equal(result.code, 'media_expired');
    assert.equal(result.terminal, true);
    assert.equal(adapter.state.submitted, 1);
    const row = await UgcMediaRecovery.findOne({ contentId: content._id }).lean();
    assert.equal(row.state, 'expired');
    const again = await recoverMedia(content, null, recoverOptions(adapter));
    assert.equal(again.code, 'media_expired');
    assert.equal(adapter.state.submitted, 1, 'a post that already expired is never retried');
  });

  test('markMediaExpired finishes only a post that already used its recovery run', async () => {
    const content = await seedContent();
    assert.equal((await markMediaExpired(content._id, 'media_reference_expired')).expired, false);
    await UgcMediaRecovery.create({ contentId: content._id, platformContentId: content.platformContentId, attempts: 1, state: 'recovered' });
    assert.equal((await markMediaExpired(content._id, 'media_reference_expired')).expired, true);
    assert.equal((await UgcMediaRecovery.findOne({ contentId: content._id }).lean()).state, 'expired');
  });

  test('without a provider adapter nothing is requested and the post keeps waiting', async () => {
    const content = await seedContent();
    const result = await recoverMedia(content, null, { env: ENV, lookup });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'media_provider_unavailable');
  });
});
