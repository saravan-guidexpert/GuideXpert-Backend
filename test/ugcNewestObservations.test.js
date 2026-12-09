'use strict';

// Reads of an observation history must return its newest observations once the history is longer than the read's
// bound. These reads used to take the oldest rows (sorted ascending, then limited) and present the last of them as the
// current value: with two collections a day, the account changes view compared observations about two months old,
// and a post's detail showed its 50th observation as its latest metrics.

process.env.UGC_ENABLED = 'true';

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');
const UgcCreator = require('../models/UgcCreator');
const UgcCreatorAccount = require('../models/UgcCreatorAccount');
const UgcContent = require('../models/UgcContent');
const UgcContentAssociation = require('../models/UgcContentAssociation');
const UgcContentMetricSnapshot = require('../models/UgcContentMetricSnapshot');
const UgcAccountMetricSnapshot = require('../models/UgcAccountMetricSnapshot');
const performance = require('../services/ugc/analytics/performanceRead');
const { readContentAnalytics } = require('../services/ugc/analytics');

const NOW = new Date('2026-12-01T12:00:00.000Z');
const HOUR = 3600000;
const OBSERVATIONS = 300;
const metric = (value) => ({ value, availability: 'present' });
const oid = () => new mongoose.Types.ObjectId();

describe('long observation histories', { timeout: 120000 }, () => {
  let mongo;
  const creatorId = oid();
  const accounts = [oid(), oid()];
  const contentId = oid();
  // Observation i of OBSERVATIONS, twelve hours apart, the last one an hour before now.
  const at = (index) => new Date(NOW.getTime() - HOUR - (OBSERVATIONS - 1 - index) * 12 * HOUR);

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_newest_observations' });
    await UgcCreator.collection.insertOne({ _id: creatorId, displayName: 'Long History', status: 'active', createdAt: at(0), updatedAt: at(0) });
    await UgcCreatorAccount.collection.insertMany(accounts.map((_id, index) => ({
      _id, creatorId, platform: 'instagram', status: 'active', deletionStatus: null, handle: `long.history.${index}`,
      platformAccountId: `long-${index}`, normalizedAccountKey: `long.history.${index}`, identityStatus: 'verified', createdAt: at(0), updatedAt: at(0),
    })));
    await UgcContent.collection.insertOne({
      _id: contentId, platform: 'instagram', platformContentId: 'long-post', publishedAt: at(0), contentType: 'reel',
      contentTypeAvailability: 'present', caption: metric('A long-lived post'), lastObservedAt: at(OBSERVATIONS - 1), createdAt: at(0), updatedAt: at(0),
    });
    await UgcContentAssociation.collection.insertOne({
      _id: oid(), contentId, accountId: accounts[0], creatorId, platform: 'instagram', relationship: 'owned',
      publishedAt: at(0), firstObservedAt: at(0), lastObservedAt: at(OBSERVATIONS - 1),
    });
    const accountRows = [];
    const contentRows = [];
    for (let index = 0; index < OBSERVATIONS; index += 1) {
      for (const [position, accountId] of accounts.entries()) {
        accountRows.push({
          _id: oid(), accountId, creatorId, platform: 'instagram', observedAt: at(index), sourceExecutionId: oid(),
          followerCount: metric(1000 * (position + 1) + index), followingCount: metric(10), contentCount: metric(100 + index), createdAt: at(index),
        });
      }
      const observedAt = new Date(at(index).getTime() + 60000);
      contentRows.push({
        _id: oid(), contentId, accountId: accounts[0], creatorId, observedAt, sourceExecutionId: oid(),
        likeCount: metric(10 + index), commentCount: metric(index), viewCount: metric(1000 + 10 * index), playCount: metric(1000 + 10 * index), createdAt: observedAt,
      });
    }
    await UgcAccountMetricSnapshot.collection.insertMany(accountRows);
    await UgcContentMetricSnapshot.collection.insertMany(contentRows);
  });

  after(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  const last = OBSERVATIONS - 1;

  test('account changes compare the two newest collections', async () => {
    const changes = await performance.readAccountChanges({ accountId: String(accounts[0]), now: NOW });
    assert.equal(changes.status, 'present');
    assert.equal(+changes.boundaries.to, +at(last));
    assert.equal(+changes.boundaries.from, +at(last - 1));
    assert.equal(changes.account.followers.to.value, 1000 + last);
    const [row] = changes.content;
    assert.equal(row.likes.to.value, 10 + last);
    assert.equal(row.likes.from.value, 10 + last - 1);
    assert.equal(row.discovery.classification, 'matched');
    assert.equal(row.momentum.state, 'stable');
    for (const comparison of ['previous_day', 'seven_days', 'thirty_days']) {
      const other = await performance.readAccountChanges({ accountId: String(accounts[0]), now: NOW, comparison });
      assert.equal(+other.boundaries.to, +at(last), comparison);
      assert.equal(other.content[0].likes.to.value, 10 + last, comparison);
    }
    const thirty = await performance.readAccountChanges({ accountId: String(accounts[0]), now: NOW, comparison: 'thirty_days' });
    assert.equal(+thirty.boundaries.from, +at(last - 60));
    assert.equal(thirty.content[0].likes.from.value, 10 + last - 60);
  });

  test('a custom range compares its first and last collections', async () => {
    const from = at(10).toISOString();
    const to = at(last - 5).toISOString();
    const changes = await performance.readAccountChanges({ accountId: String(accounts[0]), now: NOW, comparison: 'custom', from, to });
    assert.equal(+changes.boundaries.from, +at(10));
    assert.equal(+changes.boundaries.to, +at(last - 5));
    assert.equal(changes.content[0].likes.from.value, 20);
    assert.equal(changes.content[0].likes.to.value, 10 + last - 5);
  });

  test('a post performance ends at its newest observation', async () => {
    const result = await performance.readContentPerformance({ contentId: String(contentId), now: NOW });
    assert.equal(+result.boundaries.to, +at(last) + 60000);
    assert.equal(result.series.at(-1).likes.value, 10 + last);
    assert.equal(result.deltas.likes.to.value, 10 + last);
    assert.equal(result.deltas.likes.from.value, 10 + last - 1);
  });

  test('a creator performance lists every account in order with its newest pair', async () => {
    const result = await performance.readCreatorPerformance({ creatorId: String(creatorId), now: NOW });
    assert.equal(result.accounts.length, 2);
    const ordered = (await UgcCreatorAccount.find({ creatorId }).sort({ platform: 1 }).lean()).map((row) => String(row._id));
    assert.deepEqual(result.accounts.map((row) => row.accountId), ordered);
    for (const row of result.accounts) assert.equal(+row.boundaries.to, +at(last));
  });

  test('a post detail shows its newest metrics and audience', async () => {
    const detail = await readContentAnalytics({ contentId: String(contentId), now: () => NOW });
    assert.ok(detail.ok, JSON.stringify(detail).slice(0, 200));
    const points = detail.history.likes;
    assert.equal(points.length, 50);
    assert.equal(points.at(-1).value, 10 + last);
    assert.equal(points[0].value, 10 + last - 49);
    assert.equal(+new Date(detail.content.observedAt), +at(last) + 60000);
    const ratio = detail.engagement.followerBased.aggregateRatio;
    assert.equal(ratio.numerator, (10 + last) + last);
    assert.equal(ratio.denominator, 1000 + last);
  });
});
