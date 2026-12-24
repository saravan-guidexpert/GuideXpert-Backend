'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { readContentStudio } = require('../services/ugc/analytics/contentStudio');

const NOW = new Date('2026-12-07T15:00Z');
const id = () => new mongoose.Types.ObjectId();

test('likes, comments and views order YouTube and Instagram across every page, in both engines', async (t) => {
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { dbName: 'ugc_studio_sort' });
  t.after(async () => { delete process.env.UGC_STUDIO_ENGINE; await mongoose.disconnect(); await mongo.stop(); });
  const db = mongoose.connection.db;
  const creator = id(); const ig = id(); const yt = id();
  await db.collection('ugc_creators').insertOne({ _id: creator, displayName: 'Alpha', status: 'active' });
  await db.collection('ugc_creator_accounts').insertMany([[ig, 'instagram'], [yt, 'youtube']]
    .map(([_id, platform]) => ({ _id, creatorId: creator, platform, status: 'active', normalizedAccountKey: String(_id) })));
  // Newest first is deliberately not the order of any count. The last YouTube video has no like count.
  const posts = [['youtube', 546, 10], ['instagram', 700, 5], ['youtube', 4602, 30], ['youtube', 309, 20],
    ['instagram', 50, 40], ['youtube', 918, 1], ['youtube', null, 2]].map(([platform, likes, views], index) => ({
    _id: id(), platform, likes, views, at: new Date(NOW.getTime() - (index * 3600000)),
  }));
  await db.collection('ugc_content').insertMany(posts.map((p) => ({ _id: p._id, platform: p.platform, platformContentId: String(p._id),
    publishedAt: p.at, createdAt: p.at, lastObservedAt: p.at, contentType: 'video', contentTypeAvailability: 'present' })));
  await db.collection('ugc_content_associations').insertMany(posts.map((p) => ({ contentId: p._id,
    accountId: p.platform === 'youtube' ? yt : ig, platform: p.platform, relationship: 'owned' })));
  const metric = (value) => (value === null ? { availability: 'hidden', value: null } : { availability: 'present', value });
  await db.collection('ugc_content_metric_snapshots').insertMany(posts.map((p) => ({ contentId: p._id, observedAt: p.at,
    sourceExecutionId: id(), likeCount: metric(p.likes), commentCount: metric(p.likes), viewCount: metric(p.views) })));

  const readAll = async (input, field) => {
    const out = [];
    for (let page = 1; page <= 4; page += 1) {
      const result = await readContentStudio({ ...input, page, pageSize: 2, now: () => NOW });
      out.push(...result.content.items.map((item) => item[field].value));
    }
    return out;
  };
  for (const engine of ['batched', 'aggregate']) {
    process.env.UGC_STUDIO_ENGINE = engine;
    assert.deepEqual(await readAll({ platform: 'youtube', sort: 'likes' }, 'likes'), [4602, 918, 546, 309, null], engine);
    assert.deepEqual(await readAll({ platform: 'youtube', sort: 'comments' }, 'comments'), [4602, 918, 546, 309, null], engine);
    assert.deepEqual(await readAll({ platform: 'youtube', sort: 'views' }, 'views'), [30, 20, 10, 2, 1], engine);
    assert.deepEqual(await readAll({ sort: 'likes' }, 'likes'), [4602, 918, 700, 546, 309, 50, null], engine);
    assert.deepEqual(await readAll({ sort: 'views' }, 'views'), [40, 30, 20, 10, 5, 2, 1], engine);
  }
});
