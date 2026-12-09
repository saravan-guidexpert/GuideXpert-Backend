'use strict';

const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');

const UgcHistoricalCollection = require('../models/UgcHistoricalCollection');
const UgcSyncPolicy = require('../models/UgcSyncPolicy');
const { claimJob } = require('../services/ugc/historical/worker');
const { reserveDueOccurrences } = require('../services/ugc/sync/scheduledOccurrence');

const oid = () => new mongoose.Types.ObjectId();
const NOW = new Date('2026-12-09T10:00:00.000Z');
const at = (minutes) => new Date(NOW.getTime() + minutes * 60000);

describe('synchronization fairness', { timeout: 120000 }, () => {
  let mongod;
  before(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri(), { dbName: 'ugc_sync_fairness' });
  });
  after(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });
  beforeEach(async () => {
    await UgcHistoricalCollection.collection.deleteMany({});
    await UgcSyncPolicy.collection.deleteMany({});
  });

  const job = (extra) => ({
    _id: oid(), accountId: oid(), creatorId: oid(), platform: 'instagram', status: 'collecting',
    leaseExpiresAt: null, nextRunAt: null, createdAt: NOW, ...extra,
  });

  test('historical jobs are taken least-recently-served first, so a large account cannot starve small ones', async () => {
    const big = job({ updatedAt: at(-1) });          // just stepped (has many batches left)
    const smallA = job({ updatedAt: at(-30) });
    const smallB = job({ updatedAt: at(-20) });
    await UgcHistoricalCollection.collection.insertMany([big, smallA, smallB]);
    const order = [];
    for (let i = 0; i < 3; i += 1) {
      const claimed = await claimJob(() => NOW, {});
      order.push(String(claimed._id));
      // The step that follows a claim bumps updatedAt and releases the lease, as release() does.
      await UgcHistoricalCollection.collection.updateOne({ _id: claimed._id }, { $set: { leaseExpiresAt: null, updatedAt: at(i + 1) } });
    }
    assert.deepEqual(order, [smallA._id, smallB._id, big._id].map(String));
  });

  test('a leased or not-yet-due job is not claimed, and an expired lease is recovered', async () => {
    const leased = job({ updatedAt: at(-50), leaseExpiresAt: at(5) });
    const waiting = job({ updatedAt: at(-40), nextRunAt: at(10) });
    const stale = job({ updatedAt: at(-10), leaseExpiresAt: at(-1) });
    await UgcHistoricalCollection.collection.insertMany([leased, waiting, stale]);
    const claimed = await claimJob(() => NOW, {});
    assert.equal(String(claimed._id), String(stale._id));
    assert.equal(await claimJob(() => NOW, {}), null);
  });

  test('scheduled occurrences are reserved oldest-due first within a bounded batch', async () => {
    const rows = Array.from({ length: 8 }, (_, i) => ({
      _id: oid(), accountId: oid(), platform: 'instagram', enabled: true, paused: false, nextEligibleAt: at(-(i + 1) * 10),
      createdAt: NOW, updatedAt: NOW,
    }));
    await UgcSyncPolicy.collection.insertMany(rows);
    const result = await reserveDueOccurrences({ now: NOW, batchSize: 3 });
    assert.equal(result.considered, 3);
    const expected = rows.slice().sort((a, b) => a.nextEligibleAt - b.nextEligibleAt).slice(0, 3).map((r) => String(r.accountId));
    assert.deepEqual(result.results.map((r) => String(r.accountId)), expected);
    assert.equal(result.providerRequests, 0);
  });
});
