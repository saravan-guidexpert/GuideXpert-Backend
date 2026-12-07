'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { readYouTubeOverview } = require('../services/ugc/analytics/youtubeOverview');

test('YouTube scope deduplicates active samples and suppresses expired statistics and metadata', async (t) => {
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { dbName: 'ugc_youtube_overview' });
  t.after(async () => { await mongoose.disconnect(); await mongo.stop(); });
  const db = mongoose.connection.db;
  const id = () => new mongoose.Types.ObjectId();
  const now = new Date('2026-12-07T09:00:00Z');
  const retained = new Date('2026-12-04T09:00:00Z');
  const expired = new Date('2026-11-07T09:00:00Z');
  const [creator, archivedCreator, first, second, third, instagram, archived, inactiveOwner, video, oldVideo, unavailableViews, outsideScope] = Array.from({ length: 12 }, id);
  await db.collection('ugc_creators').insertMany([{ _id: creator, status: 'active' }, { _id: archivedCreator, status: 'archived' }]);
  await db.collection('ugc_creator_accounts').insertMany([first, second, third, instagram, archived, inactiveOwner].map((_id, index) => ({
    _id, creatorId: index === 5 ? archivedCreator : creator, status: index === 4 ? 'archived' : 'active',
    platform: index === 3 ? 'instagram' : 'youtube', identityStatus: index === 1 ? 'pending_verification' : 'verified',
    normalizedAccountKey: String(_id),
  })));
  await db.collection('ugc_account_metric_snapshots').insertMany([
    [first, retained, 125], [first, expired, 100], [second, retained, null], [third, expired, 56],
    [instagram, retained, 500], [archived, retained, 99], [inactiveOwner, retained, 99],
  ].map(([accountId, observedAt, value]) => ({
    accountId, observedAt, sourceExecutionId: id(), platform: accountId === instagram ? 'instagram' : 'youtube',
    contentCount: { value, availability: value == null ? 'missing' : 'present' },
  })));
  await db.collection('ugc_content').insertMany([video, oldVideo, unavailableViews, outsideScope].map((_id) => ({
    _id, platform: 'youtube', platformContentId: String(_id), publishedAt: retained, lastObservedAt: _id === oldVideo ? expired : retained,
  })));
  await db.collection('ugc_content_associations').insertMany([
    [first, video], [second, video], [first, oldVideo], [second, unavailableViews], [archived, outsideScope],
  ].map(([accountId, contentId]) => ({ accountId, contentId, platform: 'youtube' })));
  await db.collection('ugc_content_metric_snapshots').insertMany([
    [video, retained, 'zero', 0], [video, expired, 'present', 44], [oldVideo, retained, 'present', 20],
    [unavailableViews, retained, 'missing', null], [outsideScope, retained, 'present', 5],
  ].map(([contentId, observedAt, availability, value]) => ({
    contentId, observedAt, sourceExecutionId: id(), viewCount: { availability, value },
  })));

  const actual = await readYouTubeOverview({ now });
  assert.deepEqual(actual.youtubeOverview, {
    connectedChannels: 3, verifiedChannels: 2, reportedVideos: 125, reportingChannels: 1,
    collectedVideos: 2, videosWithViews: 1, channelsWithSamples: 2, channelsWithViews: 2,
    latestObservedAt: retained, latestPublishedAt: retained,
  });
  assert.equal(actual.youtubePolicy.derivedAnalytics, 'approval_pending');
  assert.equal(actual.youtubePolicy.ingestionPerformed, false);
});
