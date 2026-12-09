'use strict';

process.env.UGC_ENABLED = 'true';

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');

const Creator = require('../models/UgcCreator');
const Account = require('../models/UgcCreatorAccount');
const Content = require('../models/UgcContent');
const Association = require('../models/UgcContentAssociation');
const Snapshot = require('../models/UgcContentMetricSnapshot');
const { readContentStudio } = require('../services/ugc/analytics/contentStudio');

const oid = () => new mongoose.Types.ObjectId();

describe('content studio platform paths agree with each other', { timeout: 120000 }, () => {
  let mongod;
  const now = new Date();
  before(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri(), { dbName: 'ugc_studio_paths' });
    for (const platform of ['instagram', 'youtube']) {
      const creatorId = oid();
      const accountId = oid();
      await Creator.collection.insertOne({ _id: creatorId, displayName: `C-${platform}`, status: 'active', createdAt: now, updatedAt: now });
      await Account.collection.insertOne({ _id: accountId, creatorId, platform, status: 'active', deletionStatus: null, normalizedAccountKey: platform, handle: platform, verification: {}, createdAt: now, updatedAt: now });
      for (let i = 0; i < 4; i += 1) {
        const id = oid();
        const published = new Date(now.getTime() - (i + 1) * 3600000);
        await Content.collection.insertOne({ _id: id, platform, platformContentId: `${platform}${i}`, publishedAt: published, createdAt: published, lastObservedAt: now, contentType: 'reel', contentTypeAvailability: 'present' });
        await Association.collection.insertOne({ _id: oid(), contentId: id, accountId, creatorId, platform, relationship: 'owned', publishedAt: published });
        for (let k = 0; k < 3; k += 1) {
          await Snapshot.collection.insertOne({ _id: oid(), contentId: id, platform, observedAt: new Date(now.getTime() - k * 86400000 - 1000), sourceExecutionId: oid(),
            likeCount: { value: 100 - k, availability: 'present' }, viewCount: { value: 1000 - k, availability: 'present' }, commentCount: { value: 5, availability: 'present' } });
        }
      }
    }
  });
  after(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  const total = async (input) => (await readContentStudio(input)).content.total;

  test('all platforms equals Instagram plus YouTube', async () => {
    const all = await total({});
    const instagram = await total({ platform: 'instagram' });
    const youtube = await total({ platform: 'youtube' });
    assert.equal(instagram, 4);
    assert.equal(youtube, 4);
    assert.equal(all, instagram + youtube);
  });

  test('a YouTube card keeps its latest and previous observation', async () => {
    const result = await readContentStudio({ platform: 'youtube' });
    const card = result.content.items[0];
    assert.equal(card.platform, 'youtube');
    assert.equal(card.likes.value, 100);
    assert.equal(card.views.value, 1000);
    assert.equal(card.observations.length, 0, 'YouTube cards carry no observation list');
  });

  test('the platform counts in the summary agree with the totals', async () => {
    const { studio } = await readContentStudio({});
    assert.equal(studio.summary.instagram, 4);
    assert.equal(studio.summary.youtube, 4);
  });
});
