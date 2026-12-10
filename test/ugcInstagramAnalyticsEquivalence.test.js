'use strict';

// Instagram analytics now reads posts as sets instead of joining every association row with correlated lookups. The
// report must not change: each case is compared with a frozen copy of the previous implementation on an irregular
// library (numbers may differ only in their last bits; see test/helpers/sameReport.js).

process.env.UGC_ENABLED = 'true';

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');
const { seedIrregularLibrary, DAY } = require('./helpers/ugcIrregularLibrary');
const { assertSameReport } = require('./helpers/sameReport');
const legacy = require('./helpers/ugcLegacy/instagram');
const { readInstagram, listInstagramAccounts } = require('../services/ugc/analytics/instagram');

describe('Instagram analytics returns the same report', { timeout: 300000 }, () => {
  let mongo;
  let library;
  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_instagram_equivalence', monitorCommands: true });
    library = await seedIrregularLibrary(mongoose.connection.db, { seed: 13, posts: 320 });
    // Three posts tied at the top of the likes leaderboard, created in an order that differs from their ids on the
    // platform: the ranking must break the tie by platform id, then by post id, as the previous $sort did.
    const db = mongoose.connection.db;
    const account = library.accounts.find((row) => row.platform === 'instagram' && row.status === 'active' && !row.deletionStatus
      && row.verification?.publicAccessibility !== 'restricted');
    for (const platformContentId of ['tie-c', 'tie-a', 'tie-b']) {
      const contentId = new mongoose.Types.ObjectId();
      const publishedAt = new Date(library.now.getTime() - 3 * DAY);
      await db.collection('ugc_content').insertOne({ _id: contentId, platform: 'instagram', platformContentId, publishedAt, createdAt: publishedAt,
        lastObservedAt: library.now, contentType: 'reel', contentTypeAvailability: 'present', caption: { value: platformContentId, availability: 'present' } });
      await db.collection('ugc_content_associations').insertOne({ _id: new mongoose.Types.ObjectId(), contentId, accountId: account._id,
        creatorId: account.creatorId, platform: 'instagram', relationship: 'owned', publishedAt, firstObservedAt: publishedAt });
      await db.collection('ugc_content_metric_snapshots').insertOne({ _id: new mongoose.Types.ObjectId(), contentId, accountId: account._id,
        observedAt: new Date(library.now.getTime() - DAY), sourceExecutionId: new mongoose.Types.ObjectId(),
        likeCount: { value: 999999, availability: 'present' }, commentCount: { value: 10, availability: 'present' }, viewCount: { value: 5000000, availability: 'present' } });
    }
  });
  after(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  function cases() {
    const instagram = library.accounts.filter((row) => row.platform === 'instagram' && row.status === 'active' && !row.deletionStatus
      && row.verification?.publicAccessibility !== 'restricted');
    const pair = instagram.slice(0, 2).map((row) => String(row._id)).join(',');
    const base = { range: '30d', ownership: 'associated', page: 1, pageSize: 10, sort: 'likes', timezone: 'Asia/Kolkata' };
    return [
      base, { ...base, range: '7d' }, { ...base, range: '90d' }, { ...base, range: 'month' }, { ...base, range: 'all' },
      { ...base, range: 'custom', publishedFrom: '2026-11-01', publishedTo: '2026-11-30' }, { ...base, range: 'custom', publishedFrom: '2026-11-20' },
      ...['comments', 'views', 'viewEngagement'].map((sort) => ({ ...base, sort })),
      { ...base, ownership: 'owned' }, { ...base, ownership: 'collaborator' },
      ...['reel', 'carousel', 'unknown'].map((format) => ({ ...base, format })),
      { ...base, accountIds: pair }, { ...base, accountIds: pair, sort: 'viewEngagement', range: 'all' },
      { ...base, accountSort: 'followersDesc' }, { ...base, accountSort: 'followersAsc', page: 2, pageSize: 3 },
      { ...base, topPage: '2' }, { ...base, topPage: '9' }, { ...base, range: 'all', topPage: '3', sort: 'views' },
      { ...base, observedAt: new Date(library.now.getTime() - 10 * DAY).toISOString(), range: 'all' },
      { ...base, timezone: 'America/Los_Angeles' }, { ...base, timezone: 'UTC', range: 'month' },
      { range: 'all' }, {},
    ];
  }

  test('every period, sort, scope and page matches the previous aggregation', async () => {
    let posts = 0;
    for (const input of cases()) {
      const args = { ...input, now: () => library.now };
      const actual = await readInstagram(args);
      assertSameReport(actual, await legacy.readInstagram(args), JSON.stringify(input));
      if (actual.ok) posts += actual.summary.collected;
    }
    assert.ok(posts > 1000, `the fixture should give the cases posts to summarize (${posts})`);
  });

  test('invalid scopes are refused the same way', async () => {
    const youtube = String(library.accounts.find((row) => row.platform === 'youtube')._id);
    for (const input of [{ range: 'year' }, { accountIds: 'nope' }, { accountIds: youtube }, { platform: 'youtube' }, { topPage: '0' },
      { accountSort: 'name' }, { range: 'custom', publishedFrom: '2026-12-01', publishedTo: '2026-11-01' }]) {
      const args = { ...input, now: () => library.now };
      assert.deepEqual(await readInstagram(args), await legacy.readInstagram(args), JSON.stringify(input));
    }
  });

  test('the account picker is unchanged', async () => {
    for (const input of [{}, { q: 'asha' }, { page: 2 }]) {
      const args = { ...input, now: () => library.now };
      assert.deepEqual(await listInstagramAccounts(args), await legacy.listInstagramAccounts(args));
    }
  });

  test('no per-post $lookup runs', async () => {
    const client = mongoose.connection.getClient();
    const pipelines = [];
    const listener = (event) => { if (event.commandName === 'aggregate') pipelines.push(JSON.stringify(event.command.pipeline)); };
    client.on('commandStarted', listener);
    try {
      await readInstagram({ range: '30d', now: () => library.now });
    } finally {
      client.off('commandStarted', listener);
    }
    const perPost = pipelines.filter((pipeline) => pipeline.includes('"from":"ugc_content"') || pipeline.includes('"from":"ugc_content_metric_snapshots"'));
    assert.deepEqual(perPost, []);
  });
});
