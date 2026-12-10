'use strict';

// The batched Content Studio engine must answer exactly as the aggregation it replaces. Every case runs the current
// studio (batched engine by default) and a frozen copy of the studio from before the performance work
// (test/helpers/ugcLegacy/contentStudio.js) on an irregular library, with YouTube categorization off and on.

process.env.UGC_ENABLED = 'true';

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');
const { seedIrregularLibrary, DAY } = require('./helpers/ugcIrregularLibrary');
const { withYouTubeCapability } = require('./helpers/ugcCapability');
const legacyStudio = require('./helpers/ugcLegacy/contentStudio');
const { readContentStudio, studioEngine } = require('../services/ugc/analytics/contentStudio');
const { mapInChunks, chunk } = require('../services/ugc/analytics/chunks');

const day = (date) => date.toISOString().slice(0, 10);
const oid = () => new mongoose.Types.ObjectId();
const TIE_DAY = '2026-03-15';
const UNDATED_DAY = '2026-05-01';

// Ties the random library rarely produces: a post shared by two non-owning accounts, a post owned by two accounts,
// three posts published at the same instant, and two undated posts collected on the same day. The engines must pick
// the same representative account and the same calendar preview.
async function seedTies(db, now) {
  const creators = ['Tie Creator One', 'Tie Creator Two'].map((displayName) => ({ _id: oid(), displayName, status: 'active', createdAt: now, updatedAt: now }));
  const accounts = [0, 0, 1].map((owner, index) => ({
    _id: oid(), creatorId: creators[owner]._id, platform: 'instagram', status: 'active', deletionStatus: null, identityStatus: 'verified',
    platformAccountId: `tie-${index}`, handle: `tie_handle_${index}`, normalizedAccountKey: `tie-${index}`,
    verification: { publicAccessibility: 'public' }, createdAt: now, updatedAt: now,
  }));
  const posts = [
    { links: [[1, 'collaborator'], [2, 'appeared']], publishedAt: new Date('2026-11-02T08:00:00Z') },
    { links: [[2, 'owned'], [0, 'owned']], publishedAt: new Date('2026-11-03T08:00:00Z') },
    ...[0, 1, 2].map((owner) => ({ links: [[owner, 'owned']], publishedAt: new Date(`${TIE_DAY}T12:00:00Z`) })),
    ...[2, 0].map((owner) => ({ links: [[owner, 'owned']], publishedAt: null, createdAt: new Date(`${UNDATED_DAY}T10:00:00Z`) })),
  ];
  await db.collection('ugc_creators').insertMany(creators);
  await db.collection('ugc_creator_accounts').insertMany(accounts);
  for (const [index, post] of posts.entries()) {
    const contentId = oid();
    await db.collection('ugc_content').insertOne({
      _id: contentId, platform: 'instagram', platformContentId: `tie-post-${index}`, caption: { value: `tiebreak post ${index}`, availability: 'present' },
      title: { value: `Tiebreak ${index}`, availability: 'present' }, publishedAt: post.publishedAt, createdAt: post.createdAt || post.publishedAt,
      lastObservedAt: now, contentType: 'reel', contentTypeAvailability: 'present',
    });
    await db.collection('ugc_content_associations').insertMany(post.links.map(([owner, relationship]) => ({
      _id: oid(), contentId, accountId: accounts[owner]._id, creatorId: accounts[owner].creatorId, platform: 'instagram', relationship, publishedAt: post.publishedAt,
    })));
    await db.collection('ugc_content_metric_snapshots').insertMany([3, 1].map((daysAgo) => ({
      _id: oid(), contentId, platform: 'instagram', sourceExecutionId: oid(), observedAt: new Date(now.getTime() - daysAgo * DAY),
      likeCount: { value: 10 + daysAgo, availability: 'present' }, commentCount: { value: 1, availability: 'present' }, viewCount: { value: 100, availability: 'present' },
    })));
  }
  return { creatorId: String(creators[0]._id) };
}

describe('content studio engines return the same studio', { timeout: 300000 }, () => {
  let mongo;
  let library;
  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_studio_engines', monitorCommands: true });
    library = await seedIrregularLibrary(mongoose.connection.db, { seed: 11, posts: 260 });
    library.ties = await seedTies(mongoose.connection.db, library.now);
  });
  after(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  function cases() {
    const { now } = library;
    const creator = (name) => String(library.creators.find((row) => row.displayName === name)._id);
    const account = (predicate) => String(library.accounts.find(predicate)._id);
    const active = library.classifications.filter((row) => row.active && row.platform === 'instagram');
    const withSecondary = active.find((row) => row.secondaryGenres.length);
    const published = library.content.filter((row) => row.publishedAt && row.publishedAt < now).map((row) => row.publishedAt);
    const busyDay = day(published[Math.floor(published.length / 2)]);
    const calendar = { calendarFrom: day(new Date(now.getTime() - 30 * DAY)), calendarTo: day(now) };
    const activity = { activityFrom: new Date(now.getTime() - 20 * DAY).toISOString(), activityTo: now.toISOString() };
    const sorts = ['publishedAt', 'oldest', 'observed', 'likes', 'comments', 'views', 'growthLikes', 'growthViews', 'growthComments', 'growthViewsPercent'];
    return [
      {}, { platform: 'instagram' }, { platform: 'youtube' }, { pageSize: 5, page: 2 }, { pageSize: 50 }, { page: 40 },
      { ownership: 'owned' }, { ownership: 'collaborator' }, { ownership: 'collaborator', platform: 'youtube' },
      ...sorts.map((sort) => ({ sort })), { sort: 'oldest', platform: 'youtube' }, { sort: 'views', platform: 'youtube' },
      { sort: 'growthViews', platform: 'youtube' }, { sort: 'likes', pageSize: 7, page: 3 },
      { q: 'jee' }, { q: 'campus', platform: 'instagram' }, { q: 'Asha' }, { q: 'asha_', platform: 'instagram' }, { q: 'asha_' },
      { q: 'name' }, { q: 'Comedy sketch' }, { q: 'no such words' }, { q: 'coding', platform: 'youtube' },
      { creatorId: creator('Asha') }, { creatorId: creator('Esha') }, { creatorId: creator('Chitra') }, { creatorId: creator('Gopal') },
      { accountId: account((row) => row.platform === 'instagram' && row.status === 'active' && !row.deletionStatus) },
      { accountId: account((row) => row.platform === 'youtube' && row.status === 'active' && !row.deletionStatus) },
      { accountId: account((row) => row.verification && row.verification.publicAccessibility === 'restricted') },
      { officialCategory: 'Education' }, { officialCategory: 'Category unavailable' }, { officialCategory: 'Comedy', platform: 'youtube' },
      { primaryGenre: active[0].primaryGenre }, { secondaryGenre: withSecondary.secondaryGenres[0] }, { detailedGenre: 'exam_prep' },
      { topic: 'jee' }, { topic: 'place' }, { language: 'hi' }, { language: 'en', platform: 'youtube' },
      { classificationStatus: 'classified' }, { classificationStatus: 'not_classified' }, { classificationStatus: 'review_required' },
      { reviewStatus: 'approved' }, { evidenceMode: active[0].evidenceMode }, { contentIntent: active[0].contentIntent },
      { primaryGenre: active[0].primaryGenre, q: 'jee', sort: 'likes' },
      { minLikes: '100' }, { maxLikes: '500' }, { minViews: '1000' }, { minComments: '5' }, { minLikes: '0', maxLikes: '0' },
      { undated: 'true' }, { format: 'reel' }, { format: 'unknown' }, { format: 'video', platform: 'youtube' },
      { publishedFrom: new Date(now.getTime() - 25 * DAY).toISOString(), publishedTo: new Date(now.getTime() - 5 * DAY).toISOString() },
      { observedAt: new Date(now.getTime() - 12 * DAY).toISOString() }, { observedAt: new Date(now.getTime() - 12 * DAY).toISOString(), sort: 'growthLikes' },
      ...['published', 'collected', 'updated', 'classified', 'awaiting'].map((name) => ({ activity: name, ...activity })),
      { activity: 'updated' }, { activity: 'awaiting', platform: 'instagram' },
      ...['published', 'collected', 'updated', 'classified'].map((mode) => ({ mode, ...calendar, timezone: 'Asia/Kolkata' })),
      { mode: 'updated', ...calendar, timezone: 'America/Los_Angeles' }, { mode: 'published', ...calendar, timezone: 'UTC', platform: 'youtube' },
      { day: busyDay, timezone: 'Asia/Kolkata' }, { day: busyDay, mode: 'collected' }, { day: busyDay, mode: 'updated', activity: 'updated' },
      { day: busyDay, mode: 'classified' }, { ...calendar, activity: 'published', ...activity, sort: 'likes' },
      { q: 'jee', sort: 'growthViews', ...calendar }, { ...calendar, mode: 'updated', observedAt: new Date(now.getTime() - 3 * DAY).toISOString() },
      { q: 'tiebreak' }, { q: 'tiebreak', platform: 'instagram', ownership: 'collaborator' }, { creatorId: library.ties.creatorId },
      { day: TIE_DAY, timezone: 'UTC' }, { day: TIE_DAY, timezone: 'Asia/Kolkata', mode: 'collected' }, { day: UNDATED_DAY, mode: 'collected', timezone: 'UTC' },
    ];
  }

  test('every filter, sort, page and calendar combination matches the previous aggregation', async () => {
    let answered = 0;
    let withItems = 0;
    await withYouTubeCapability(async (label) => {
      for (const input of cases()) {
        const args = { ...input, now: () => library.now };
        const actual = await readContentStudio(args);
        assert.deepEqual(actual, await legacyStudio.readContentStudio(args), `${label} ${JSON.stringify(input)}`);
        answered += 1;
        if (actual.ok && actual.content.items.length) withItems += 1;
      }
    });
    assert.ok(withItems > answered * 0.7, `${withItems} of ${answered} cases returned posts; the fixture should exercise most filters`);
  });

  test('stored-metadata discovery terms match the previous aggregation', async () => {
    await withYouTubeCapability(async (label) => {
      for (const [input, terms] of [
        [{ platform: 'youtube', pageSize: 5 }, ['jee']], [{ platform: 'youtube' }, ['education', 'jee']], [{}, ['coding']],
        [{ platform: 'youtube', creatorId: String(library.creators[0]._id) }, ['campus']], [{ platform: 'youtube' }, ['nothing-matches']],
      ]) {
        const args = { ...input, now: () => library.now };
        assert.deepEqual(await readContentStudio(args, { terms }), await legacyStudio.readContentStudio(args, { terms }), `${label} ${terms}`);
      }
    });
  });

  test('invalid requests are refused the same way', async () => {
    for (const input of [{ sort: 'random' }, { day: '2026-02-30' }, { calendarFrom: '2026-01-01', calendarTo: '2026-03-01' },
      { activity: 'deleted' }, { minLikes: '-1' }, { creatorId: 'nope' }, { pageSize: '500' }]) {
      const args = { ...input, now: () => library.now };
      assert.deepEqual(await readContentStudio(args), await legacyStudio.readContentStudio(args), JSON.stringify(input));
    }
  });

  test('the default engine reads sets by id and runs no per-row $lookup; the aggregation remains available', async () => {
    const client = mongoose.connection.getClient();
    const pipelines = [];
    const listener = (event) => { if (event.commandName === 'aggregate') pipelines.push(JSON.stringify(event.command.pipeline)); };
    client.on('commandStarted', listener);
    try {
      await readContentStudio({ now: () => library.now, ...{ calendarFrom: day(new Date(library.now.getTime() - 10 * DAY)), calendarTo: day(library.now) } });
      assert.ok(pipelines.length > 0);
      assert.ok(pipelines.every((pipeline) => !pipeline.includes('"$lookup"') && !pipeline.includes('"$facet"')), 'no $lookup or $facet');
      pipelines.length = 0;
      process.env.UGC_STUDIO_ENGINE = 'aggregate';
      await readContentStudio({ now: () => library.now });
      assert.ok(pipelines.some((pipeline) => pipeline.includes('"$facet"')), 'UGC_STUDIO_ENGINE=aggregate runs the aggregation');
    } finally {
      delete process.env.UGC_STUDIO_ENGINE;
      client.off('commandStarted', listener);
    }
    assert.equal(studioEngine([{}]), 'batched');
    assert.equal(studioEngine(null), 'aggregate', 'too many accounts to resolve falls back to the aggregation');
    assert.equal(studioEngine([{}], { UGC_STUDIO_ENGINE: 'aggregate' }), 'aggregate');
  });
});

test('mapInChunks keeps input order across chunks and bounded concurrency', async () => {
  const items = Array.from({ length: 23 }, (_, index) => index);
  assert.deepEqual(chunk(items, 10).map((part) => part.length), [10, 10, 3]);
  let running = 0;
  let peak = 0;
  const result = await mapInChunks(items, async (part) => {
    running += 1;
    peak = Math.max(peak, running);
    await new Promise((resolve) => setTimeout(resolve, (5 - part[0] % 5) * 2));
    running -= 1;
    return part.map((value) => value * 2);
  }, { size: 4, concurrency: 2 });
  assert.deepEqual(result, items.map((value) => value * 2));
  assert.ok(peak <= 2, `at most two chunks at once, saw ${peak}`);
  assert.deepEqual(await mapInChunks([], async () => { throw new Error('not called'); }), []);
});
