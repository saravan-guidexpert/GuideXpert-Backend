'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { readCreatorDirectoryReports } = require('../services/ugc/analytics');

const NOW = new Date('2026-12-07T15:00Z');
const id = () => new mongoose.Types.ObjectId();

test('an account with more posts than the sample holds reports how many it really has', async (t) => {
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { dbName: 'ugc_directory_counts' });
  t.after(async () => { await mongoose.disconnect(); await mongo.stop(); });
  const db = mongoose.connection.db;
  const creator = id(); const account = id();
  await db.collection('ugc_creators').insertOne({ _id: creator, displayName: 'Alpha', status: 'active' });
  await db.collection('ugc_creator_accounts').insertOne({ _id: account, creatorId: creator, platform: 'instagram', status: 'active', normalizedAccountKey: 'a' });
  const posts = Array.from({ length: 7 }, (_, index) => ({ _id: id(), at: new Date(NOW.getTime() - (index * 3600000)) }));
  await db.collection('ugc_content').insertMany(posts.map((p) => ({ _id: p._id, platform: 'instagram', platformContentId: String(p._id),
    publishedAt: p.at, lastObservedAt: p.at })));
  await db.collection('ugc_content_associations').insertMany(posts.map((p, index) => ({ contentId: p._id, accountId: account,
    platform: 'instagram', relationship: index === 6 ? 'collaborator' : 'owned', publishedAt: p.at })));
  // One post has no observation, so it is not counted, exactly as in a sample that holds every post.
  await db.collection('ugc_content_metric_snapshots').insertMany(posts.slice(0, 6).concat(posts[6]).filter((_, i) => i !== 5)
    .map((p) => ({ contentId: p._id, observedAt: p.at, sourceExecutionId: id(), likeCount: { availability: 'present', value: 1 } })));

  const read = async (sampleLimit) => (await readCreatorDirectoryReports([{ id: String(creator), displayName: 'Alpha', status: 'active' }],
    { now: () => NOW, sampleLimit })).get(String(creator));
  const full = await read();
  const sampled = await read(2);
  assert.equal(full.accounts[0].accountOverview.collected.tracked, 6);
  assert.equal(sampled.truncated, true);
  for (const report of [full, sampled]) {
    const { tracked, owned, collaboratorAssociated } = report.collected;
    assert.deepEqual({ tracked, owned, collaboratorAssociated }, { tracked: 6, owned: 5, collaboratorAssociated: 1 });
    assert.equal(report.accounts[0].accountOverview.collected.tracked, 6);
  }
});
