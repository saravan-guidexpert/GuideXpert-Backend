'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { readOperationsOverview } = require('../services/ugc/operations/readiness');

const NOW = new Date('2026-12-07T15:00Z');
const id = () => new mongoose.Types.ObjectId();

test('a large account does not take the counts away from the others', async (t) => {
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { dbName: 'ugc_operations_counts' });
  t.after(async () => { await mongoose.disconnect(); await mongo.stop(); });
  const db = mongoose.connection.db;
  const creator = id(); const large = id(); const small = id();
  await db.collection('ugc_creators').insertOne({ _id: creator, displayName: 'Alpha', status: 'active' });
  await db.collection('ugc_creator_accounts').insertMany([large, small].map((_id, index) => ({ _id, creatorId: creator,
    platform: 'instagram', status: 'active', normalizedAccountKey: String(_id), createdAt: new Date(NOW.getTime() - (10 - index)) })));
  const posts = [...Array(1200).fill(large), ...Array(7).fill(small)].map((accountId) => ({ _id: id(), accountId }));
  await db.collection('ugc_content').insertMany(posts.map((p) => ({ _id: p._id, platform: 'instagram', platformContentId: String(p._id),
    publishedAt: NOW, lastObservedAt: NOW })));
  await db.collection('ugc_content_associations').insertMany(posts.map((p) => ({ contentId: p._id, accountId: p.accountId,
    platform: 'instagram', relationship: 'owned' })));
  await db.collection('ugc_content_metric_snapshots').insertMany(posts.map((p) => ({ contentId: p._id, observedAt: NOW,
    sourceExecutionId: id(), likeCount: { availability: 'present', value: 1 } })));

  const result = await readOperationsOverview({}, NOW);
  assert.deepEqual(result.accounts.map((row) => row.collectedCount), [1200, 7]);
});
