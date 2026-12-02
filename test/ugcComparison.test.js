'use strict';

const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');
const UgcCreator = require('../models/UgcCreator');
const UgcCreatorAccount = require('../models/UgcCreatorAccount');
const UgcContent = require('../models/UgcContent');
const UgcContentAssociation = require('../models/UgcContentAssociation');
const UgcAccountMetricSnapshot = require('../models/UgcAccountMetricSnapshot');
const UgcContentMetricSnapshot = require('../models/UgcContentMetricSnapshot');
const UgcProviderExecution = require('../models/UgcProviderExecution');
const { compareSubjects } = require('../services/ugc/comparison');

const NOW = new Date('2026-11-30T18:00:00.000Z');

function metric(availability, value = null) {
  return { value, availability };
}

describe('UGC influencer comparison', { timeout: 180000, concurrency: 1 }, () => {
  let mongo;
  let adminId;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_comparison_test' });
    adminId = new mongoose.Types.ObjectId();
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  beforeEach(async () => {
    await Promise.all([
      UgcCreator.deleteMany({}),
      UgcCreatorAccount.deleteMany({}),
      UgcContent.deleteMany({}),
      UgcContentAssociation.deleteMany({}),
      UgcAccountMetricSnapshot.deleteMany({}),
      UgcContentMetricSnapshot.deleteMany({}),
      UgcProviderExecution.deleteMany({}),
    ]);
  });

  async function creator(name, status = 'active') {
    return UgcCreator.create({ displayName: name, status, createdBy: adminId, updatedBy: adminId });
  }

  async function account(owner, platform, platformAccountId, status = 'active') {
    return UgcCreatorAccount.create({
      creatorId: owner._id,
      platform,
      platformAccountId,
      canonicalProfileUrl: platform === 'instagram' ? `https://www.instagram.com/${platformAccountId}/` : `https://www.youtube.com/channel/${platformAccountId}`,
      normalizedAccountKey: `${platform}:id:${platformAccountId}:${status}:${owner._id}`,
      identityStatus: 'verified',
      status,
      createdBy: adminId,
      updatedBy: adminId,
    });
  }

  async function profile(row, observedAt, fields) {
    return UgcAccountMetricSnapshot.create({
      accountId: row._id,
      creatorId: row.creatorId,
      platform: row.platform,
      platformAccountId: row.platformAccountId,
      provider: row.platform,
      observedAt,
      sourceExecutionId: new mongoose.Types.ObjectId(),
      followerCount: metric('unsupported'),
      followingCount: metric('unsupported'),
      subscriberCount: metric('unsupported'),
      contentCount: metric('missing'),
      totalViews: metric('unsupported'),
      displayName: metric('missing'),
      handle: metric('missing'),
      biography: metric('unsupported'),
      description: metric('unsupported'),
      accountVisibility: metric('missing'),
      badgeVerified: metric('missing'),
      ...fields,
    });
  }

  async function content(platform, platformContentId, fields = {}) {
    return UgcContent.create({
      platform,
      platformContentId,
      ownerPlatformAccountId: fields.ownerPlatformAccountId || null,
      contentType: fields.contentType || 'video',
      contentTypeAvailability: 'present',
      shortsClassification: metric('unsupported'),
      title: metric('unsupported'),
      caption: metric(platform === 'instagram' ? 'present' : 'unsupported', 'caption'),
      description: metric('unsupported'),
      permalink: metric('missing'),
      publishedAt: fields.publishedAt || null,
      publishedAtAvailability: fields.publishedAt ? 'present' : 'missing',
      durationSeconds: fields.durationSeconds || metric('missing'),
      firstDiscoveredAt: NOW,
      lastObservedAt: NOW,
      provider: platform,
      firstSourceExecutionId: new mongoose.Types.ObjectId(),
      lastSourceExecutionId: new mongoose.Types.ObjectId(),
      fieldAvailability: {},
    });
  }

  async function link(row, item, relationship = 'owned') {
    return UgcContentAssociation.create({
      accountId: row._id,
      creatorId: row.creatorId,
      contentId: item._id,
      platform: row.platform,
      trackedPlatformAccountId: row.platformAccountId,
      relationship,
      collaboratorOwned: relationship !== 'owned',
      relationshipEvidence: relationship === 'owned' ? 'owner_id_matches_tracked_account' : 'owner_id_differs_from_tracked_account',
      publishedAt: item.publishedAt,
      firstObservedAt: NOW,
      lastObservedAt: NOW,
      firstSourceExecutionId: item.firstSourceExecutionId,
      lastSourceExecutionId: item.lastSourceExecutionId,
    });
  }

  async function observation(row, item, counts, observedAt = NOW) {
    return UgcContentMetricSnapshot.create({
      contentId: item._id,
      accountId: row._id,
      creatorId: row.creatorId,
      observedAt,
      sourceExecutionId: new mongoose.Types.ObjectId(),
      likeCount: counts.likes,
      commentCount: counts.comments,
      viewCount: counts.views,
      playCount: metric('unsupported'),
      saveCount: metric('unsupported'),
      shareCount: metric('unsupported'),
      repostCount: metric('unsupported'),
    });
  }

  async function instagramCreator(name, platformAccountId, likes) {
    const owner = await creator(name);
    const row = await account(owner, 'instagram', platformAccountId);
    await profile(row, NOW, {
      followerCount: metric('present', 100),
      followingCount: metric('present', 10),
      contentCount: metric('present', likes.length),
      handle: metric('present', platformAccountId),
    });
    for (const [index, likeCount] of likes.entries()) {
      const item = await content('instagram', `${platformAccountId}-${index}`, {
        contentType: 'image',
        publishedAt: new Date(Date.UTC(2026, 0, index + 1)),
        ownerPlatformAccountId: platformAccountId,
      });
      await link(row, item);
      await observation(row, item, { likes: metric('present', likeCount), comments: metric('present', 1), views: metric('missing') });
    }
    return owner;
  }

  test('compares same-platform creators, ranks ties, and keeps a zero baseline finite', async () => {
    const alpha = await instagramCreator('Alpha', 'alpha', [10, 30]);
    const beta = await instagramCreator('Beta', 'beta', [10, 30]);
    const zero = await creator('Zero');
    const zeroAccount = await account(zero, 'instagram', 'zero');
    await profile(zeroAccount, NOW, { followerCount: metric('present', 0), followingCount: metric('present', 0), contentCount: metric('present', 1) });
    const item = await content('instagram', 'zero-post', { publishedAt: new Date('2026-01-01T00:00:00.000Z'), ownerPlatformAccountId: 'zero' });
    await link(zeroAccount, item);
    await observation(zeroAccount, item, { likes: metric('present', 0), comments: metric('present', 0), views: metric('missing') });
    const report = await compareSubjects({ subjects: [{ type: 'creator', id: String(alpha._id) }, { type: 'creator', id: String(beta._id) }], now: () => NOW });
    assert.equal(report.ok, true);
    assert.equal(report.contractVersion, 'ugc-comparison-1');
    assert.equal(report.rankings.overall.status, 'unsupported');
    assert.equal(JSON.stringify(report).includes('winner'), false);
    const likes = report.rankings.metrics.find((row) => row.metricId === 'likesAverage');
    assert.equal(likes.status, 'present');
    assert.deepEqual(likes.order.map((row) => row.rank), [1, 1]);
    const zeroReport = await compareSubjects({ subjects: [{ type: 'creator', id: String(zero._id) }, { type: 'creator', id: String(alpha._id) }], now: () => NOW });
    const pair = zeroReport.pairs.find((row) => row.metricId === 'likesAverage');
    assert.equal(pair.difference.relative, null);
    assert.equal(pair.difference.relativeStatus, 'zero_base');
    assert.equal(Number.isFinite(pair.difference.absolute), true);
    const views = zeroReport.subjects[0].accounts[0].metrics.viewsTotal;
    assert.equal(views.value, null);
    assert.notEqual(views.value, 0);
  });

  test('rejects duplicates, archived creators, invalid ids, too many subjects, and unauthorized creators', async () => {
    const owner = await instagramCreator('Alpha', 'alpha', [5]);
    const other = await instagramCreator('Beta', 'beta', [8]);
    const archived = await creator('Old', 'archived');
    const row = await account(owner, 'instagram', 'alpha-2');
    assert.equal((await compareSubjects({ subjects: [{ type: 'creator', id: String(owner._id) }, { type: 'creator', id: String(owner._id) }] })).code, 'duplicate_subject');
    assert.equal((await compareSubjects({ subjects: [{ type: 'creator', id: String(owner._id) }, { type: 'account', id: String(row._id) }] })).code, 'duplicate_subject');
    assert.equal((await compareSubjects({ subjects: [{ type: 'creator', id: String(archived._id) }, { type: 'creator', id: String(other._id) }] })).code, 'archived_subject');
    assert.equal((await compareSubjects({ subjects: [{ type: 'creator', id: 'not-an-id' }, { type: 'creator', id: String(other._id) }] })).code, 'invalid_subject');
    assert.equal((await compareSubjects({ subjects: [{ type: 'creator', id: String(owner._id) }] })).code, 'subject_count');
    const extra = await Promise.all([1, 2, 3, 4].map((index) => instagramCreator(`C${index}`, `c${index}`, [index])));
    assert.equal((await compareSubjects({ subjects: [owner, other, ...extra].map((item) => ({ type: 'creator', id: String(item._id) })) })).code, 'subject_count');
    assert.equal((await compareSubjects({
      subjects: [{ type: 'creator', id: String(owner._id) }, { type: 'creator', id: String(other._id) }],
      allowedCreatorIds: [String(owner._id)],
    })).code, 'unauthorized_subject');
  });

  test('does not rank follower-based engagement against view-based engagement', async () => {
    const instagram = await instagramCreator('Insta', 'insta', [10]);
    const youtubeOwner = await creator('Tube');
    const youtube = await account(youtubeOwner, 'youtube', 'channel-1');
    await profile(youtube, NOW, { subscriberCount: metric('present', 1000), contentCount: metric('present', 1), totalViews: metric('present', 5000) });
    const item = await content('youtube', 'video-1', { publishedAt: new Date('2026-02-01T00:00:00.000Z'), ownerPlatformAccountId: 'channel-1' });
    await link(youtube, item);
    await observation(youtube, item, { likes: metric('present', 20), comments: metric('present', 5), views: metric('present', 1000) });
    const before = await UgcProviderExecution.countDocuments();
    const report = await compareSubjects({
      subjects: [{ type: 'creator', id: String(instagram._id) }, { type: 'creator', id: String(youtubeOwner._id) }],
      now: () => NOW,
      roi: 1,
    });
    assert.equal(await UgcProviderExecution.countDocuments(), before);
    assert.equal(report.subjects[0].combinedAudience, null);
    const followerRank = report.rankings.metrics.find((row) => row.metricId === 'followerMeanEngagement');
    const viewRank = report.rankings.metrics.find((row) => row.metricId === 'viewMeanEngagement');
    assert.equal(followerRank.order, null);
    assert.equal(viewRank.order, null);
    assert.equal(report.insights.some((row) => row.id === 'engagement-denominators'), true);
    assert.equal(report.warnings.some((row) => row.code === 'unsupported_campaign_claim'), true);
    assert.equal(report.aiInsights.available, false);
    const crossLikes = report.pairs.find((row) => row.metricId === 'likesAverage');
    assert.equal(crossLikes.comparability, 'limited_comparability');
    assert.equal(report.genres.availability, 'unavailable');
  });

  test('keeps shared content from becoming independent evidence and honors ownership', async () => {
    const left = await creator('Left');
    const right = await creator('Right');
    const leftAccount = await account(left, 'instagram', 'left');
    const rightAccount = await account(right, 'instagram', 'right');
    await profile(leftAccount, NOW, { followerCount: metric('present', 100), contentCount: metric('present', 1) });
    await profile(rightAccount, NOW, { followerCount: metric('present', 100), contentCount: metric('present', 1) });
    const shared = await content('instagram', 'shared', { publishedAt: new Date('2026-03-01T00:00:00.000Z'), ownerPlatformAccountId: 'left' });
    await link(leftAccount, shared, 'owned');
    await link(rightAccount, shared, 'collaborator');
    await observation(leftAccount, shared, { likes: metric('present', 40), comments: metric('present', 4), views: metric('missing') });
    await observation(rightAccount, shared, { likes: metric('present', 40), comments: metric('present', 4), views: metric('missing') });
    const report = await compareSubjects({ subjects: [{ type: 'creator', id: String(left._id) }, { type: 'creator', id: String(right._id) }], now: () => NOW });
    assert.equal(report.sharedContent.contentIds.length, 1);
    assert.equal(report.pairs.find((row) => row.metricId === 'likesTotal').reasons.includes('shared_content'), true);
    assert.equal(report.insights.some((row) => row.id === 'shared-content'), true);
    const owned = await compareSubjects({
      subjects: [{ type: 'account', id: String(leftAccount._id) }, { type: 'account', id: String(rightAccount._id) }],
      ownership: 'owned',
      now: () => NOW,
    });
    assert.equal(owned.subjects.find((subject) => subject.key === `account:${rightAccount._id}`).collected.tracked, 0);
    assert.equal(owned.sharedContent.contentIds.length, 0);
  });

  test('qualifies partial periods, incompatible growth windows, cutoff, and truncation', async () => {
    const early = await creator('Early');
    const late = await creator('Late');
    const earlyAccount = await account(early, 'instagram', 'early');
    const lateAccount = await account(late, 'instagram', 'late');
    await profile(earlyAccount, '2026-01-01T00:00:00.000Z', { followerCount: metric('present', 100), contentCount: metric('present', 2) });
    await profile(earlyAccount, '2026-01-10T00:00:00.000Z', { followerCount: metric('present', 120), contentCount: metric('present', 2) });
    await profile(lateAccount, '2026-06-01T00:00:00.000Z', { followerCount: metric('present', 50), contentCount: metric('present', 1) });
    await profile(lateAccount, '2026-06-10T00:00:00.000Z', { followerCount: metric('present', 70), contentCount: metric('present', 1) });
    const first = await content('instagram', 'early-post', { publishedAt: new Date('2026-01-05T00:00:00.000Z'), ownerPlatformAccountId: 'early' });
    const second = await content('instagram', 'late-post', { publishedAt: new Date('2026-08-01T00:00:00.000Z'), ownerPlatformAccountId: 'early' });
    await link(earlyAccount, first);
    await link(earlyAccount, second);
    await observation(earlyAccount, first, { likes: metric('present', 5), comments: metric('present', 1), views: metric('missing') }, '2026-01-15T00:00:00.000Z');
    await observation(earlyAccount, second, { likes: metric('present', 9), comments: metric('present', 1), views: metric('missing') }, '2026-08-02T00:00:00.000Z');
    const lateItem = await content('instagram', 'late-only', { publishedAt: new Date('2026-06-02T00:00:00.000Z'), ownerPlatformAccountId: 'late' });
    await link(lateAccount, lateItem);
    await observation(lateAccount, lateItem, { likes: metric('present', 3), comments: metric('present', 1), views: metric('present', 30) });
    const growth = await compareSubjects({ subjects: [{ type: 'creator', id: String(early._id) }, { type: 'creator', id: String(late._id) }], now: () => NOW });
    assert.equal(growth.pairs.find((row) => row.metricId === 'followerGrowthAbsolute').comparability, 'incompatible_metric');
    const ranged = await compareSubjects({
      subjects: [{ type: 'creator', id: String(early._id) }, { type: 'creator', id: String(late._id) }],
      publishedFrom: '2026-07-01T00:00:00.000Z',
      publishedTo: '2026-09-01T00:00:00.000Z',
      now: () => NOW,
    });
    assert.equal(ranged.subjects[0].collected.tracked, 1);
    assert.equal(ranged.subjects[1].collected.tracked, 0);
    const cutoff = await compareSubjects({
      subjects: [{ type: 'creator', id: String(early._id) }, { type: 'creator', id: String(late._id) }],
      observedAt: '2026-02-01T00:00:00.000Z',
      now: () => NOW,
    });
    assert.equal(cutoff.subjects[0].collected.tracked, 1);
    const crowded = await creator('Crowded');
    const crowdedAccount = await account(crowded, 'instagram', 'crowded');
    await profile(crowdedAccount, NOW, { followerCount: metric('present', 10), contentCount: metric('present', 3) });
    for (const index of [1, 2, 3]) {
      const post = await content('instagram', `crowd-${index}`, { publishedAt: new Date(Date.UTC(2026, 2, index)), ownerPlatformAccountId: 'crowded' });
      await link(crowdedAccount, post);
      await observation(crowdedAccount, post, { likes: metric('present', index), comments: metric('present', 0), views: metric('missing') });
    }
    const truncated = await compareSubjects({
      subjects: [{ type: 'creator', id: String(crowded._id) }, { type: 'creator', id: String(late._id) }],
      sampleLimit: 1,
      now: () => NOW,
    });
    assert.equal(truncated.filters.sampleLimit, 1);
    assert.equal(truncated.warnings.some((row) => row.code === 'sample_truncated'), true);
    assert.equal(truncated.rankings.metrics.find((row) => row.metricId === 'likesAverage').order, null);
    const capped = await compareSubjects({ subjects: [{ type: 'creator', id: String(early._id) }, { type: 'creator', id: String(late._id) }], sampleLimit: 9000, now: () => NOW });
    assert.equal(capped.filters.sampleLimit, 500);
  });

  test('uses genre fixtures without treating missing classifications as mock labels', async () => {
    const owner = await instagramCreator('Alpha', 'alpha', [4, 6]);
    const other = await instagramCreator('Beta', 'beta', [1]);
    const missing = await compareSubjects({ subjects: [{ type: 'creator', id: String(owner._id) }, { type: 'creator', id: String(other._id) }], now: () => NOW });
    assert.equal(missing.genres.availability, 'unavailable');
    const snapshot = { likeCount: metric('present', 4), commentCount: metric('present', 1), viewCount: metric('missing') };
    const fixture = Array.from({ length: 5 }, (_, index) => ({
      contentId: `fixture-${index}`,
      publishedAt: NOW,
      snapshot,
      classification: { active: true, reviewStatus: 'approved', status: 'classified', primaryGenre: 'technology_ai', secondaryGenres: ['education_learning'] },
    }));
    const report = await compareSubjects({
      subjects: [{ type: 'creator', id: String(owner._id) }, { type: 'creator', id: String(other._id) }],
      genreFixtures: { [`creator:${owner._id}`]: fixture, [`creator:${other._id}`]: [] },
      now: () => NOW,
    });
    const genre = report.genres.subjects.find((row) => row.subject === `creator:${owner._id}`).report;
    assert.equal(genre.dominant.genre, 'technology_ai');
    assert.equal(genre.dominant.status, 'present');
    assert.equal(report.subjects[0].accounts.length, 1);
    assert.equal(report.insights.every((row) => row.source === 'deterministic'), true);
    const source = fs.readFileSync(path.join(__dirname, '../services/ugc/comparison/compare.js'), 'utf8');
    assert.equal(source.includes('generativelanguage'), false);
    assert.equal(source.includes('fetch('), false);
  });

  test('does not combine followers and subscribers for a creator with both platforms', async () => {
    const owner = await creator('Both');
    const instagram = await account(owner, 'instagram', 'both-ig');
    const youtube = await account(owner, 'youtube', 'both-yt');
    await profile(instagram, NOW, { followerCount: metric('present', 20), contentCount: metric('present', 0) });
    await profile(youtube, NOW, { subscriberCount: metric('present', 80), totalViews: metric('present', 400), contentCount: metric('present', 0) });
    const other = await instagramCreator('Other', 'other', [2]);
    const report = await compareSubjects({ subjects: [{ type: 'creator', id: String(owner._id) }, { type: 'creator', id: String(other._id) }], now: () => NOW });
    assert.equal(report.subjects[0].platform, 'mixed');
    assert.equal(report.subjects[0].combinedAudience, null);
    assert.equal(report.pairs.find((row) => row.metricId === 'followers').comparability, 'limited_comparability');
    assert.equal(report.subjects[0].accounts.find((accountRow) => accountRow.platform === 'instagram').metrics.followers.value, 20);
    assert.equal(report.subjects[0].accounts.find((accountRow) => accountRow.platform === 'youtube').metrics.subscribers.value, 80);
  });

  test('states a single-observation audience comparison as insufficient', async () => {
    const owner = await instagramCreator('Alpha', 'alpha', [2]);
    const other = await instagramCreator('Beta', 'beta', [4]);
    const report = await compareSubjects({ subjects: [{ type: 'creator', id: String(owner._id) }, { type: 'creator', id: String(other._id) }], now: () => NOW });
    assert.equal(report.pairs.find((row) => row.metricId === 'followerGrowthAbsolute').comparability, 'insufficient_data');
    assert.equal(report.insights.some((row) => row.id === 'audience-growth-unavailable'), true);
    assert.equal(report.insights.some((row) => /optimal/i.test(row.statement)), false);
  });
});
