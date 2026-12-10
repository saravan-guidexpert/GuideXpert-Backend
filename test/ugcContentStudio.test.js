'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { readContentStudio } = require('../services/ugc/analytics/contentStudio');

test('studio keeps calendar, activity, and distinct totals independent of page', async (t) => {
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { dbName: 'ugc_content_studio', monitorCommands: true });
  t.after(async () => { await mongoose.disconnect(); await mongo.stop(); });
  const db = mongoose.connection.db;
  const id = () => new mongoose.Types.ObjectId();
  const [creator, other, a, b, c, yt, active, historical, updated, youtube, expired, undated] = Array.from({ length: 12 }, id);
  const now = new Date('2026-12-07T15:00Z');
  const today = new Date('2026-12-06T19:00Z');
  const beforeMidnight = new Date('2026-12-06T18:20Z');
  const older = new Date('2026-12-01T12:00Z');
  const old = new Date('2026-10-01T12:00Z');
  await db.collection('ugc_creators').insertMany([
    { _id: creator, displayName: 'Alpha', status: 'active' }, { _id: other, displayName: 'Beta', status: 'active' },
  ]);
  await db.collection('ugc_creator_accounts').insertMany([a, b, c, yt].map((_id, index) => ({
    _id, creatorId: index < 2 ? creator : other, platform: index === 3 ? 'youtube' : 'instagram', status: 'active', normalizedAccountKey: String(_id),
  })));
  await db.collection('ugc_content').insertMany([
    [active, today, today, now], [historical, older, today, now], [updated, beforeMidnight, older, now],
    [youtube, today, today, now], [expired, old, old, old], [undated, null, older, now],
  ].map(([_id, publishedAt, createdAt, lastObservedAt]) => ({
    _id, publishedAt, createdAt, lastObservedAt, platformContentId: String(_id),
    platform: [youtube, expired].includes(_id) ? 'youtube' : 'instagram',
    contentType: 'video', contentTypeAvailability: 'present', title: { availability: 'present', value: 'Stored title' },
  })));
  await db.collection('ugc_content_associations').insertMany([[active, a], [active, b], [historical, c], [updated, a], [youtube, yt], [expired, yt], [undated, a]]
    .map(([contentId, accountId]) => ({ contentId, accountId, relationship: 'owned', platform: accountId === yt ? 'youtube' : 'instagram' })));
  await db.collection('ugc_content_metric_snapshots').insertMany([
    [active, today, 40], [historical, today, 2], [updated, older, 12], [updated, now, 9], [youtube, now, 88], [expired, old, 90], [undated, older, 0],
  ].map(([contentId, observedAt, value]) => ({
    contentId, observedAt, sourceExecutionId: id(), likeCount: { availability: value ? 'present' : 'zero', value },
  })));
  await db.collection('ugc_content_classifications').insertOne({
    contentId: active, active: true, platform: 'instagram', status: 'classified', primaryGenre: 'education_learning', classifiedAt: now,
  });
  const input = { now: () => now, pageSize: 1, calendarFrom: '2026-12-01', calendarTo: '2026-12-31',
    activityFrom: '2026-12-06T18:30Z', activityTo: '2026-12-07T18:29:59.999Z' };
  const first = await readContentStudio(input);
  assert.equal(first.content.total, 5);
  assert.equal(first.content.items.length, 1);
  assert.equal(first.studio.summary.instagram, 4);
  assert.equal(first.studio.summary.youtube, 1);
  assert.equal(first.studio.summary.publishingCreators, 2);
  assert.deepEqual(first.studio.activity, { published: 1, collected: 2, updated: 1, classified: 1, awaiting: 1, creators: 1 });
  assert.equal(first.studio.days.find(({ date }) => date === '2026-12-07').count, 1);
  assert.equal(first.studio.days.find(({ date }) => date === '2026-12-06').count, 1);
  assert.deepEqual((await readContentStudio({ ...input, page: 2 })).studio, first.studio);
  const collected = await readContentStudio({ ...input, mode: 'collected', day: '2026-12-07' });
  assert.equal(collected.content.total, 2);
  const sameDay = await readContentStudio({ ...input, mode: 'updated', day: '2026-12-07', sort: 'growthLikes' });
  assert.equal(sameDay.content.total, 1);
  assert.equal(sameDay.content.items[0].contentId, String(updated));
  assert.deepEqual(sameDay.content.items[0].observations.map((row) => row.likeCount.value), [12, 9]);
  assert.equal((await readContentStudio({ ...input, creatorId: String(creator), activity: 'classified', primaryGenre: 'education_learning' })).content.total, 1);
  assert.equal((await readContentStudio({ ...input, undated: 'true' })).content.total, 1);
  const retainedYouTube = await readContentStudio({ ...input, platform: 'youtube' });
  assert.equal(retainedYouTube.content.total, 1);
  assert.equal(retainedYouTube.studio.restrictions.youtubeCalendar, 'withheld');
  assert.deepEqual(retainedYouTube.studio.days, []);
  assert.deepEqual(retainedYouTube.content.items[0].observations, []);
  const pick = (officialCategory) => readContentStudio({ ...input, officialCategory });
  assert.equal((await pick('Category unavailable')).content.total, 1);
  assert.equal((await pick('Category unavailable')).content.items[0].platform, 'youtube');
  await db.collection('ugc_content').updateOne({ _id: youtube },
    { $set: { officialCategory: { id: '27', label: 'Education', source: 'youtube', status: 'available', retrievedAt: now } } });
  const education = await pick('Education');
  assert.equal(education.content.total, 1);
  assert.equal(education.content.items[0].officialCategory.label, 'Education');
  assert.equal(education.content.items[0].likes.value, 88);
  assert.deepEqual(education.studio.officialCategories, ['Education']);
  // Another channel's category is listed globally, but not for the selected creator or account.
  const own = await db.collection('ugc_content').findOne({ _id: youtube });
  await db.collection('ugc_content').insertOne({ platform: 'youtube', platformContentId: 'other-channel-video',
    ownerPlatformAccountId: 'UCsomeoneelse', lastObservedAt: now,
    officialCategory: { id: '10', label: 'Music', source: 'youtube', status: 'available', retrievedAt: now } });
  const link = await db.collection('ugc_content_associations').findOne({ contentId: youtube });
  const owner = await db.collection('ugc_creator_accounts').findOne({ _id: link.accountId });
  await db.collection('ugc_creator_accounts').updateOne({ _id: owner._id }, { $set: { platformAccountId: own.ownerPlatformAccountId || 'UCowner' } });
  await db.collection('ugc_content').updateOne({ _id: youtube }, { $set: { ownerPlatformAccountId: own.ownerPlatformAccountId || 'UCowner' } });
  assert.deepEqual((await pick('Education')).studio.officialCategories, ['Education', 'Music']);
  for (const scope of [{ creatorId: String(owner.creatorId) }, { accountId: String(owner._id) }]) {
    assert.deepEqual((await readContentStudio({ ...input, ...scope })).studio.officialCategories, ['Education']);
  }
  assert.equal((await pick('Educ')).content.total, 0);
  assert.equal((await pick('Category unavailable')).content.total, 0);

  const { buildGenrePortfolio } = require('../services/ugc/analytics/genrePortfolio');
  const portfolio = await buildGenrePortfolio(
    [{ _id: a, platform: 'instagram' }, { _id: yt, platform: 'youtube' }],
    { now, observedAt: now, timezone: 'Asia/Kolkata', ownership: 'associated' },
  );
  assert.deepEqual(portfolio.youtube, { source: 'youtube', collected: 1, categories: [{ label: 'Education', count: 1 }] });
  assert.equal(portfolio.aiScope, true);
  assert.equal(portfolio.collected, 3);
  assert.equal(portfolio.classified, 1);
  const clients = mongoose.connection.getClient();
  let command;
  let snapshotRead;
  const capture = (event) => {
    if (event.commandName !== 'aggregate') return;
    const read = { aggregate: event.command.aggregate, pipeline: event.command.pipeline, cursor: {}, allowDiskUse: true };
    if (event.command.aggregate === 'ugc_content_associations') command = read;
    if (event.command.aggregate === 'ugc_content_metric_snapshots' && JSON.stringify(read.pipeline).includes('$topN')) snapshotRead = read;
  };
  clients.on('commandStarted', capture);
  t.after(() => clients.off('commandStarted', capture));
  let seeded = 0;
  let sampled;
  for (const scale of [100, 1000, 10000]) {
    const batch = Array.from({ length: scale - seeded }, id);
    await db.collection('ugc_content').insertMany(batch.map((_id) => ({
      _id, platform: 'instagram', platformContentId: String(_id), publishedAt: today, createdAt: today, lastObservedAt: today,
    })));
    await db.collection('ugc_content_associations').insertMany(batch.map((contentId) => ({
      contentId, accountId: a, platform: 'instagram', relationship: 'owned',
    })));
    await db.collection('ugc_content_metric_snapshots').insertMany(batch.map((contentId) => ({
      contentId, sourceExecutionId: id(), observedAt: today, likeCount: { availability: 'present', value: 1 },
    })));
    seeded = scale;
    const start = performance.now();
    sampled = await readContentStudio({ ...input, day: '2026-12-07' });
    assert.equal(sampled.content.total, scale + 1);
    assert.equal(sampled.content.items.length, 1);
    assert.equal(sampled.studio.days.find((row) => row.date === '2026-12-07').count, scale + 1);
    t.diagnostic(scale + ' additional posts: ' + Math.round(performance.now() - start) + ' ms');
  }
  // The batched engine reads the latest observations of the matching posts in bounded batches on the history index.
  assert.ok(snapshotRead);
  const batchedPlan = JSON.stringify(await db.command({ explain: snapshotRead, verbosity: 'queryPlanner' }));
  assert.ok(batchedPlan.includes('ugc_content_snapshots_history') && batchedPlan.includes('IXSCAN'));
  // The aggregation engine remains the fallback (UGC_STUDIO_ENGINE=aggregate, or too many accounts to resolve): it
  // returns the same studio, and its snapshot read is still a $lookup.
  process.env.UGC_STUDIO_ENGINE = 'aggregate';
  try {
    assert.deepEqual(await readContentStudio({ ...input, day: '2026-12-07' }), sampled);
  } finally {
    delete process.env.UGC_STUDIO_ENGINE;
  }
  assert.ok(command);
  const plan = await db.command({ explain: command, verbosity: 'queryPlanner' });
  assert.ok(plan.stages.some((stage) => stage.$lookup?.from === 'ugc_content_metric_snapshots'));

});
