'use strict';

// The content library (the overview's recent and top content) reads only each account's newest observation now, not
// a history it never shows. Its answer must not change: compared with a frozen copy of the previous code on an
// irregular library small enough that the previous read (the oldest 200 observations of all accounts) was complete,
// and checked for the newest audience on an account with a long history, where the previous read went stale.

process.env.UGC_ENABLED = 'true';

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');
const UgcAccountMetricSnapshot = require('../models/UgcAccountMetricSnapshot');
const { seedIrregularLibrary, DAY } = require('./helpers/ugcIrregularLibrary');
const { withYouTubeCapability } = require('./helpers/ugcCapability');
const legacy = require('./helpers/ugcLegacy/analyticsIndex');
const { readContentLibrary } = require('../services/ugc/analytics');

describe('the content library returns the same listing', { timeout: 300000 }, () => {
  let mongo;
  let library;
  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_content_library_equivalence' });
    library = await seedIrregularLibrary(mongoose.connection.db, { seed: 21, posts: 260 });
  });
  after(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  test('every sort, platform, scope and filter matches the previous code', async () => {
    assert.ok(await UgcAccountMetricSnapshot.countDocuments() < 200, 'precondition: the previous read saw every observation');
    const creator = library.creators.find((row) => row.status === 'active');
    const account = library.accounts.find((row) => row.status === 'active' && !row.deletionStatus && String(row.creatorId) === String(creator._id))
      || library.accounts.find((row) => row.status === 'active' && !row.deletionStatus);
    const inputs = [
      { sort: 'publishedAt', page: 1, pageSize: 5 }, { platform: 'instagram', sort: 'likes', page: 1, pageSize: 5 },
      { platform: 'youtube', sort: 'likes', page: 1, pageSize: 5 }, { sort: 'views', page: 2, pageSize: 7 }, { sort: 'comments' },
      { sort: 'publishedAt', ownership: 'owned', pageSize: 20 }, { q: 'a' }, { creatorId: String(creator._id) }, { accountId: String(account._id) },
      { primaryGenre: 'education' }, { classificationStatus: 'classified' }, { reviewStatus: 'approved' }, { topic: 'study' }, { language: 'en' },
      { observedAt: new Date(library.now.getTime() - 12 * DAY).toISOString() }, { platform: 'youtube', sort: 'publishedAt', pageSize: 20 },
    ];
    let items = 0;
    await withYouTubeCapability(async (label) => {
      for (const input of inputs) {
        const args = { ...input, operational: true, now: () => library.now };
        const actual = await readContentLibrary(args);
        assert.ok(actual.ok, `${label} ${JSON.stringify(input)} should be a valid request`);
        assert.deepEqual(actual, await legacy.readContentLibrary(args), `${label} ${JSON.stringify(input)}`);
        items += actual.content?.items?.length || 0;
      }
    });
    assert.ok(items > 100, `the cases should list content (${items})`);
  });

  test('a long account history still shows the newest audience', async () => {
    const activeCreators = new Set(library.creators.filter((row) => row.status === 'active').map((row) => String(row._id)));
    const linked = new Set(library.associations.map((row) => String(row.accountId)));
    const account = library.accounts.find((row) => row.platform === 'instagram' && row.status === 'active' && !row.deletionStatus
      && activeCreators.has(String(row.creatorId)) && linked.has(String(row._id)));
    const old = (index) => new Date(library.now.getTime() - (400 - index) * 3600000);
    const metric = (value) => ({ value, availability: 'present' });
    await UgcAccountMetricSnapshot.collection.insertMany([...Array(230).keys()].map((index) => ({
      _id: new mongoose.Types.ObjectId(), accountId: account._id, creatorId: account.creatorId, platform: 'instagram', observedAt: old(index),
      sourceExecutionId: new mongoose.Types.ObjectId(), followerCount: metric(1000 + index), handle: metric('stale.handle'), createdAt: old(index),
    })));
    const newest = new Date(library.now.getTime() - 3600000);
    await UgcAccountMetricSnapshot.collection.insertOne({
      _id: new mongoose.Types.ObjectId(), accountId: account._id, creatorId: account.creatorId, platform: 'instagram', observedAt: newest,
      sourceExecutionId: new mongoose.Types.ObjectId(), followerCount: metric(98765), handle: metric('current.handle'), createdAt: newest,
    });
    const args = { accountId: String(account._id), operational: true, pageSize: 20, now: () => library.now };
    const result = await readContentLibrary(args);
    assert.ok(result.ok && result.content.items.length > 0, JSON.stringify(result).slice(0, 300));
    for (const item of result.content.items) assert.equal(item.account.handle.value, 'current.handle');
    const before = await legacy.readContentLibrary(args);
    assert.ok(before.content.items.every((item) => item.account.handle.value !== 'current.handle'), 'the previous read showed a stale handle');
  });
});
