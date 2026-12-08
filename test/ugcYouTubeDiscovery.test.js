'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { discoverInfluencers, readGenreWorkspace } = require('../services/ugc/classification/intelligence');

test('discovery lists stored YouTube videos by official category without AI records', async (t) => {
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { dbName: 'ugc_youtube_discovery' });
  t.after(async () => { await mongoose.disconnect(); await mongo.stop(); });
  const db = mongoose.connection.db;
  const id = () => new mongoose.Types.ObjectId();
  const [creator, instagram, youtube, reel, tagged, bare, expired] = Array.from({ length: 7 }, id);
  const now = new Date();
  const old = new Date(now.getTime() - 60 * 86400000);
  await db.collection('ugc_creators').insertOne({ _id: creator, displayName: 'Manu', status: 'active' });
  await db.collection('ugc_creator_accounts').insertMany([[instagram, 'instagram'], [youtube, 'youtube']].map(([_id, platform]) => ({
    _id, creatorId: creator, platform, status: 'active', normalizedAccountKey: String(_id),
    ...(platform === 'youtube' ? { handle: 'manu.crea8', platformAccountId: 'UCmanu' } : {}),
  })));
  const content = (_id, platform, lastObservedAt, extra = {}) => ({
    _id, platform, lastObservedAt, publishedAt: lastObservedAt, createdAt: lastObservedAt, platformContentId: String(_id),
    contentType: platform === 'youtube' ? 'video' : 'reel', contentTypeAvailability: 'present',
    title: { availability: 'present', value: `Title ${_id}` }, ...(platform === 'youtube' ? { ownerPlatformAccountId: 'UCmanu' } : {}), ...extra,
  });
  const category = { id: '27', label: 'Education', source: 'youtube', status: 'available', retrievedAt: now };
  await db.collection('ugc_content').insertMany([
    content(reel, 'instagram', now),
    content(tagged, 'youtube', now, { officialCategory: category, nativeMetadata: { tags: ['jee'], topics: ['Knowledge'], retrievedAt: now } }),
    content(bare, 'youtube', now),
    content(expired, 'youtube', old, { officialCategory: { ...category, retrievedAt: old } }),
  ]);
  await db.collection('ugc_content_associations').insertMany([[reel, instagram, 'instagram'], [tagged, youtube, 'youtube'], [bare, youtube, 'youtube'], [expired, youtube, 'youtube']]
    .map(([contentId, accountId, platform]) => ({ contentId, accountId, creatorId: creator, platform, relationship: 'owned' })));
  await db.collection('ugc_content_metric_snapshots').insertMany([[reel, now], [tagged, now], [bare, now], [expired, old]]
    .map(([contentId, observedAt]) => ({ contentId, observedAt, sourceExecutionId: id(), viewCount: { availability: 'present', value: 7 } })));

  const of = async (filters) => (await discoverInfluencers(filters)).influencers;
  const platforms = (rows) => rows.map((row) => row.platform).sort();

  const mixed = await of({});
  assert.deepEqual(platforms(mixed), ['instagram', 'youtube']);
  const channel = mixed.find((row) => row.platform === 'youtube');
  assert.equal(channel.matchedPosts, 2);
  for (const derived of ['fit', 'engagement', 'averageViews', 'dominant']) assert.equal(derived in channel, false);
  assert.deepEqual(channel.matchedContent.map((row) => row.youtube.category).sort(), ['Education', null].sort());

  assert.deepEqual(platforms(await of({ platform: 'instagram' })), ['instagram']);
  assert.deepEqual(platforms(await of({ platform: 'youtube' })), ['youtube']);

  for (const keyword of ['education', 'jee', 'knowledge']) {
    const [match] = await of({ platform: 'youtube', keyword });
    assert.deepEqual(match.matchedContent.map((row) => row.contentId), [String(tagged)], keyword);
  }
  assert.deepEqual(await of({ platform: 'youtube', keyword: 'gaming' }), []);
  // AI-only filters cannot be answered from stored YouTube metadata.
  assert.deepEqual(await of({ platform: 'youtube', genre: 'education_learning' }), []);

  const workspace = await readGenreWorkspace({});
  assert.deepEqual(workspace.content.map((row) => row.platform), ['instagram']);
  assert.equal(workspace.youtubeContent.length, 2);
  assert.deepEqual((await readGenreWorkspace({ platform: 'instagram' })).youtubeContent, []);
  assert.deepEqual(workspace.youtubeCategories, ['Education']);
  assert.equal(channel.matchedContent[0].youtube.handle, 'manu.crea8');

  // The category filter applies to creator matches and stored cards alike, on All platforms too.
  for (const [officialCategory, contentId] of [['Education', tagged], ['Category unavailable', bare]]) {
    const matches = await of({ officialCategory });
    assert.deepEqual(platforms(matches), ['youtube']);
    assert.deepEqual(matches[0].matchedContent.map((row) => row.contentId), [String(contentId)]);
    const view = await readGenreWorkspace({ officialCategory });
    assert.deepEqual(view.content, []);
    assert.deepEqual(view.youtubeContent.map((row) => row.contentId), [String(contentId)]);
  }
  assert.deepEqual(await of({ platform: 'instagram', officialCategory: 'Education' }), []);
});
