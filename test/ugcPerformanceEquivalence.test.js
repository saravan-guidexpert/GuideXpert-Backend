'use strict';

// The performance rewrites must not change any answer. Each optimized read is compared with a frozen copy of the
// query it replaced (test/helpers/ugcLegacy, main @ eac27be) on a deliberately irregular library, across filters,
// platforms, observation cut-offs and the YouTube capability switch. The last block pins the two accuracy bugs the
// rewrites fixed, and the database round trips that must no longer grow with the number of creators.

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');
const UgcCreatorAccount = require('../models/UgcCreatorAccount');
const UgcContent = require('../models/UgcContent');
const { STANDARD_RETENTION_DAYS, addCalendarDays } = require('../services/ugc/policy/retention');
const { seedIrregularLibrary, DAY } = require('./helpers/ugcIrregularLibrary');
const { withYouTubeCapability } = require('./helpers/ugcCapability');
const legacyDirectory = require('./helpers/ugcLegacy/directory');
const legacyYouTube = require('./helpers/ugcLegacy/youtubeOverview');
const legacyIntelligence = require('./helpers/ugcLegacy/intelligence');
const { readAnalyticsOverview, readAnalyticsDirectory } = require('../services/ugc/analytics/directory');
const { readYouTubeOverview } = require('../services/ugc/analytics/youtubeOverview');
const { readAccountAnalytics } = require('../services/ugc/analytics/index');
const { readYouTubeCategories } = require('../services/ugc/classification/youtubeDiscovery');
const intelligence = require('../services/ugc/classification/intelligence');

const oid = () => new mongoose.Types.ObjectId();

// Queries issued, not counting the extra cursor batches (getMore) that a larger result needs.
function countCommands() {
  const client = mongoose.connection.getClient();
  const seen = [];
  const listener = (event) => { if (!['getMore', 'killCursors'].includes(event.commandName)) seen.push(event.commandName); };
  client.on('commandStarted', listener);
  return { stop: () => { client.off('commandStarted', listener); return seen.length; } };
}

describe('optimized analytics reads return what the previous queries returned', () => {
  let mongo;
  let library;
  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_performance_equivalence', monitorCommands: true });
    library = await seedIrregularLibrary(mongoose.connection.db, { seed: 7, posts: 180 });
  });
  after(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  test('overview statistics match for the default and the operational view', async () => {
    for (const input of [{ now: () => library.now }, { now: () => library.now, operational: true }]) {
      assert.deepEqual(await readAnalyticsOverview(input), await legacyDirectory.readAnalyticsOverview(input));
    }
  });

  test('YouTube overview matches across retention windows', async () => {
    for (const offset of [0, -12, -40, 25]) {
      const now = new Date(library.now.getTime() + offset * DAY);
      assert.deepEqual(await readYouTubeOverview({ now }), await legacyYouTube.readYouTubeOverview({ now }), `offset ${offset}`);
    }
  });

  test('creator directory rows match the per-creator analytics they replaced', async () => {
    const inputs = [
      {}, { platform: 'instagram' }, { platform: 'youtube' }, { operational: true }, { operational: true, platform: 'youtube' },
      { observedAt: new Date(library.now.getTime() - 12 * DAY).toISOString() }, { page: 2, pageSize: 2 }, { pageSize: 25 },
      { q: 'a' }, { q: 'farah', operational: true },
    ];
    for (const input of inputs) {
      const args = { ...input, now: () => library.now };
      assert.deepEqual(await readAnalyticsDirectory(args), await legacyDirectory.readAnalyticsDirectory(args), JSON.stringify(input));
    }
  });

  test('the directory needs the same number of database round trips for 2 creators as for 6', async () => {
    const small = countCommands();
    const two = await readAnalyticsDirectory({ pageSize: 2, now: () => library.now });
    const forTwo = small.stop();
    const large = countCommands();
    const six = await readAnalyticsDirectory({ pageSize: 6, now: () => library.now });
    const forSix = large.stop();
    assert.equal(two.creators.length, 2);
    assert.ok(six.creators.length >= 5, 'the fixture has at least five listed creators with accounts');
    assert.equal(forSix, forTwo, `commands for 2 creators: ${forTwo}, for 6: ${forSix}`);
  });

  test('the YouTube category list matches what the studio reported, without running the studio', async () => {
    const legacyCategories = async (creatorId) => {
      if (creatorId && !mongoose.isObjectIdOrHexString(creatorId)) return [];
      const retained = addCalendarDays(new Date(), -STANDARD_RETENTION_DAYS);
      const owners = creatorId ? await UgcCreatorAccount.distinct('platformAccountId', { platform: 'youtube', status: 'active', creatorId }) : null;
      return (await UgcContent.distinct('officialCategory.label', {
        ...(owners ? { ownerPlatformAccountId: { $in: owners.filter(Boolean) } } : {}),
        platform: 'youtube', lastObservedAt: { $gt: retained },
        'officialCategory.source': 'youtube', 'officialCategory.retrievedAt': { $gt: retained },
      })).filter(Boolean).sort((left, right) => left.localeCompare(right));
    };
    for (const creatorId of [undefined, ...library.creators.map((row) => String(row._id)), 'not-an-id', String(oid())]) {
      const counter = countCommands();
      const actual = await readYouTubeCategories({ creatorId });
      const commands = counter.stop();
      assert.deepEqual(actual, await legacyCategories(creatorId), String(creatorId));
      assert.ok(commands <= 2, `at most two distinct reads, saw ${commands}`);
    }
  });

  test('the genre workspace matches across filters, with YouTube categorization off and on', async () => {
    const asha = String(library.creators.find((row) => row.displayName === 'Asha')._id);
    const esha = String(library.creators.find((row) => row.displayName === 'Esha')._id);
    const filters = [
      {}, { platform: 'instagram' }, { platform: 'youtube' }, { creatorId: asha }, { creatorId: esha },
      { genre: 'education_learning' }, { status: 'classified' }, { status: 'pending' }, { status: 'queued' }, { status: 'failed' },
      { status: 'unclassified' }, { status: 'review_required' }, { evidenceLevel: 'visual' }, { officialCategory: 'Education' },
      { publishedFrom: new Date(library.now.getTime() - 30 * DAY).toISOString(), publishedTo: library.now.toISOString() },
    ];
    await withYouTubeCapability(async (label) => {
      for (const filter of filters) {
        assert.deepEqual(await intelligence.readGenreWorkspace(filter), await legacyIntelligence.readGenreWorkspace(filter), `${label} ${JSON.stringify(filter)}`);
      }
    });
  });
});

describe('batched creator discovery returns what the per-account discovery returned', () => {
  let mongo;
  let library;
  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_discovery_equivalence', monitorCommands: true });
    library = await seedIrregularLibrary(mongoose.connection.db, { seed: 5, posts: 240 });
  });
  after(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  function filterSets() {
    const { now } = library;
    const asha = String(library.creators.find((row) => row.displayName === 'Asha')._id);
    const active = library.classifications.filter((row) => row.active);
    const sample = active.find((row) => row.status === 'classified') || active[0];
    const withSecondary = active.find((row) => row.secondaryGenres.length);
    const range = { publishedFrom: new Date(now.getTime() - 30 * DAY).toISOString(), publishedTo: now.toISOString() };
    return [
      {}, { platform: 'instagram' }, { platform: 'youtube' }, { creatorId: asha }, { creatorId: 'not-an-id' },
      { genre: sample.primaryGenre }, { genre: sample.primaryGenre, platform: 'youtube' }, { dominantGenre: sample.primaryGenre },
      { secondaryGenre: withSecondary.secondaryGenres[0] },
      ...['classified', 'pending', 'queued', 'failed', 'review_required', 'unclassified'].map((status) => ({ status })),
      { evidenceLevel: sample.evidenceMode }, { topic: 'jee' }, { keyword: 'campus' }, { language: 'hi' }, { contentFormat: 'reel' },
      { contentIntent: sample.contentIntent }, { detailedGenre: 'exam' }, range, { ...range, genre: sample.primaryGenre },
      { officialCategory: 'Education' }, { officialCategory: 'Category unavailable' }, { keyword: 'jee', platform: 'youtube' },
      { topic: 'coding' }, { contentFormat: 'video', platform: 'youtube' },
      { followerMin: '1000' }, { followerMax: '50000' }, { engagementMin: '0.01' }, { coverageMin: '0.5' }, { freshnessHours: '48' },
      { avgViewsMin: '100' }, { avgViewsMax: '100000' }, { postsPerDayMin: '0.1' },
      { genre: sample.primaryGenre, topic: 'jee', followerMin: '10' },
    ].map((filters) => ({ ...filters, now: now.toISOString() }));
  }

  test('every filter combination matches, with YouTube categorization off and on', async () => {
    let listed = 0;
    await withYouTubeCapability(async (label) => {
      for (const filters of filterSets()) {
        const actual = await intelligence.discoverInfluencers(filters);
        assert.deepEqual(actual, await legacyIntelligence.discoverInfluencers(filters), `${label} ${JSON.stringify(filters)}`);
        listed += actual.influencers.length;
      }
    });
    assert.ok(listed > 100, `the fixture lists creators for most filters (${listed})`);
  });

  test('discovery needs a fixed number of database round trips, not about ten per account', async () => {
    const run = async (read) => {
      const counter = countCommands();
      const result = await read({ now: library.now.toISOString() });
      return { commands: counter.stop(), listed: result.influencers.length };
    };
    const batched = await run(intelligence.discoverInfluencers);
    const previous = await run(legacyIntelligence.discoverInfluencers);
    assert.equal(batched.listed, previous.listed);
    assert.ok(batched.commands <= 30, `batched discovery used ${batched.commands} commands`);
    assert.ok(previous.commands > 3 * batched.commands, `previous ${previous.commands} vs batched ${batched.commands}`);
  });
});

describe('accuracy fixes found during the performance audit', () => {
  let mongo;
  let db;
  const now = new Date('2026-12-07T09:00:00Z');
  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_performance_regressions' });
    db = mongoose.connection.db;
  });
  after(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  async function seedAccount(platform = 'instagram') {
    const creatorId = oid();
    const accountId = oid();
    await db.collection('ugc_creators').insertOne({ _id: creatorId, displayName: `Creator ${creatorId}`, status: 'active', createdAt: now, updatedAt: now });
    await db.collection('ugc_creator_accounts').insertOne({
      _id: accountId, creatorId, platform, status: 'active', deletionStatus: null, identityStatus: 'verified',
      platformAccountId: `p-${accountId}`, handle: `h${accountId}`, normalizedAccountKey: String(accountId),
      verification: { publicAccessibility: 'public' }, createdAt: now, updatedAt: now,
    });
    return { creatorId, accountId };
  }

  test('an account with more than 200 observations reports its newest audience, not its 200th', async () => {
    const { creatorId, accountId } = await seedAccount();
    await db.collection('ugc_account_metric_snapshots').insertMany(Array.from({ length: 230 }, (_, index) => ({
      _id: oid(), accountId, creatorId, platform: 'instagram', sourceExecutionId: oid(),
      observedAt: new Date(now.getTime() - (230 - index) * 3600000),
      followerCount: { value: 1000 + index, availability: 'present' },
      contentCount: { value: 10, availability: 'present' },
    })));
    const report = await readAccountAnalytics({ accountId: String(accountId), now: () => now });
    assert.equal(report.ok, true);
    assert.equal(report.accountOverview.providerReported.followers.value, 1229);
    assert.equal(report.growth.account.followers.to.value, 1229);
    const directory = await readAnalyticsDirectory({ q: `Creator ${creatorId}`, now: () => now });
    assert.equal(directory.creators[0].accounts[0].followers.value, 1229);
  });

  test('genre coverage uses the latest metrics of every classified post, not the newest 500 observations overall', async () => {
    const { creatorId, accountId } = await seedAccount();
    const content = [];
    const snapshots = [];
    const classifications = [];
    let expectedLikes = 0;
    for (let index = 0; index < 300; index += 1) {
      const contentId = oid();
      // 200 posts observed three times this week and 100 posts observed once a fortnight ago: 700 observations, and
      // the newest 500 of them all belong to the first 200 posts.
      const times = index < 200 ? [1, 2, 3] : [14];
      content.push({ _id: contentId, platform: 'instagram', platformContentId: `cov-${index}`, contentType: 'reel', contentTypeAvailability: 'present', publishedAt: new Date(now.getTime() - 20 * DAY), lastObservedAt: now, createdAt: now });
      await db.collection('ugc_content_associations').insertOne({ _id: oid(), accountId, creatorId, contentId, platform: 'instagram', relationship: 'owned', publishedAt: new Date(now.getTime() - 20 * DAY) });
      times.forEach((daysAgo, step) => {
        const likes = index * 10 + step;
        if (step === 0) expectedLikes += likes;
        snapshots.push({ _id: oid(), contentId, accountId, creatorId, sourceExecutionId: oid(), observedAt: new Date(now.getTime() - daysAgo * DAY), likeCount: { value: likes, availability: 'present' }, commentCount: { value: 1, availability: 'present' }, viewCount: { value: 100, availability: 'present' } });
      });
      classifications.push({ _id: oid(), contentId, platform: 'instagram', active: true, status: 'classified', reviewStatus: 'approved', primaryGenre: 'education_learning', secondaryGenres: [], topics: ['jee'], evidenceFingerprint: `cov-${index}`, taxonomyVersion: 'v1', promptVersion: 'p1', modelId: 'm', version: 1 });
    }
    await db.collection('ugc_content').insertMany(content);
    await db.collection('ugc_content_metric_snapshots').insertMany(snapshots);
    await db.collection('ugc_content_classifications').insertMany(classifications);
    const coverage = await intelligence.readAccountGenreCoverage(String(accountId));
    const genre = coverage.performance.find((row) => row.genre === 'education_learning');
    assert.equal(genre.content, 300);
    assert.equal(genre.likes.contributingCount, 300);
    assert.equal(genre.likes.sum, expectedLikes);
    // The previous query read the newest 500 observations overall and silently lost the 100 older posts.
    const before = (await legacyIntelligence.readAccountGenreCoverage(String(accountId))).performance.find((row) => row.genre === 'education_learning');
    assert.equal(before.likes.contributingCount, 200);
  });
});
