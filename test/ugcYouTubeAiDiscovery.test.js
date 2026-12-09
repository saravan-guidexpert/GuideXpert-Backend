'use strict';

process.env.UGC_ENABLED = 'true';

const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');

const UgcCreator = require('../models/UgcCreator');
const UgcCreatorAccount = require('../models/UgcCreatorAccount');
const UgcContent = require('../models/UgcContent');
const UgcContentAssociation = require('../models/UgcContentAssociation');
const UgcContentClassification = require('../models/UgcContentClassification');
const UgcAutomationSettings = require('../models/UgcAutomationSettings');
const { DERIVED_POLICY_VERSION, PROJECT_ID, API_CLIENT } = require('../services/ugc/policy/capabilities');
const { discoverInfluencers } = require('../services/ugc/classification/intelligence');

let mongod;
const oid = () => new mongoose.Types.ObjectId();
const NOW = new Date();

async function seedYouTube({ deletionStatus = null, genre = 'technology_ai', category = 'Education' } = {}) {
  const creatorId = oid();
  const accountId = oid();
  const contentId = oid();
  await UgcCreator.collection.insertOne({ _id: creatorId, displayName: 'Channel Owner', status: 'active', createdAt: NOW, updatedAt: NOW });
  await UgcCreatorAccount.collection.insertOne({
    _id: accountId, creatorId, platform: 'youtube', status: 'active', deletionStatus, handle: '@owner',
    normalizedAccountKey: String(accountId), verification: {}, createdAt: NOW, updatedAt: NOW,
  });
  await UgcContent.collection.insertOne({
    _id: contentId, platform: 'youtube', platformContentId: `vid-${contentId}`, publishedAt: NOW, lastObservedAt: NOW, createdAt: NOW,
    officialCategory: { source: 'youtube', label: category, retrievedAt: NOW },
  });
  await UgcContentAssociation.collection.insertOne({ _id: oid(), contentId, accountId, creatorId, platform: 'youtube', publishedAt: NOW });
  await UgcContentClassification.collection.insertOne({
    _id: oid(), contentId, platform: 'youtube', active: true, primaryGenre: genre, secondaryGenres: [],
    status: 'classified', reviewStatus: 'approved', evidenceMode: 'metadata_only', version: 1, createdAt: NOW,
  });
  return { creatorId, accountId, contentId };
}

async function approve() {
  await UgcAutomationSettings.deleteMany({});
  await UgcAutomationSettings.create({
    key: 'global',
    youtubeApproval: {
      source: 'youtube_written_approval', evidenceRef: 'fixture-only', approvedOn: '2020-01-01T00:00:00.000Z',
      policyVersion: DERIVED_POLICY_VERSION, projectId: PROJECT_ID, apiClient: API_CLIENT,
      derivedAnalytics: true, useCases: ['content_categorization'],
    },
  });
}

describe('YouTube AI genre discovery', () => {
  const previous = process.env.UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED;
  before(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri(), { dbName: 'ugc_youtube_ai_discovery' });
  });
  after(async () => {
    await mongoose.disconnect();
    await mongod.stop();
    if (previous === undefined) delete process.env.UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED;
    else process.env.UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED = previous;
  });
  beforeEach(async () => {
    for (const model of [UgcCreator, UgcCreatorAccount, UgcContent, UgcContentAssociation, UgcContentClassification, UgcAutomationSettings]) {
      await model.collection.deleteMany({});
    }
    process.env.UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED = 'true';
  });

  test('an approved YouTube channel is discoverable by AI genre, and a different genre does not match', async () => {
    await approve();
    const { accountId } = await seedYouTube();
    const hit = await discoverInfluencers({ platform: 'youtube', genre: 'technology_ai' });
    const row = hit.influencers.find((item) => item.accountId === String(accountId));
    assert.ok(row, 'the YouTube account is returned for its AI genre');
    assert.equal(row.platform, 'youtube');
    assert.equal(row.matchedPosts, 1);
    const miss = await discoverInfluencers({ platform: 'youtube', genre: 'sports' });
    assert.equal(miss.influencers.some((item) => item.accountId === String(accountId)), false);
  });

  test('the official YouTube category narrows the set but is never the genre', async () => {
    await approve();
    const { accountId } = await seedYouTube({ category: 'Music', genre: 'technology_ai' });
    const sameCategory = await discoverInfluencers({ platform: 'youtube', genre: 'technology_ai', officialCategory: 'Music' });
    assert.equal(sameCategory.influencers.some((item) => item.accountId === String(accountId)), true);
    const otherCategory = await discoverInfluencers({ platform: 'youtube', genre: 'technology_ai', officialCategory: 'Gaming' });
    assert.equal(otherCategory.influencers.some((item) => item.accountId === String(accountId)), false);
    // The official category label is not an AI genre: filtering by it as a genre matches nothing.
    const asGenre = await discoverInfluencers({ platform: 'youtube', genre: 'Music' });
    assert.equal(asGenre.influencers.some((item) => item.accountId === String(accountId)), false);
  });

  test('without the recorded approval, AI-genre filters return no YouTube results', async () => {
    const { accountId } = await seedYouTube();
    const result = await discoverInfluencers({ platform: 'youtube', genre: 'technology_ai' });
    assert.equal(result.influencers.some((item) => item.accountId === String(accountId)), false);
  });

  test('YouTube channels with a deletion in any state are never discoverable', async () => {
    await approve();
    for (const state of ['requested', 'processing', 'blocked', 'failed', 'completed']) {
      await seedYouTube({ deletionStatus: state });
    }
    const result = await discoverInfluencers({ platform: 'youtube', genre: 'technology_ai' });
    assert.equal(result.influencers.length, 0);
  });
});
