'use strict';

const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');
const UgcCreator = require('../models/UgcCreator');
const UgcCreatorAccount = require('../models/UgcCreatorAccount');
const UgcContent = require('../models/UgcContent');
const UgcContentAssociation = require('../models/UgcContentAssociation');
const UgcAccountMetricSnapshot = require('../models/UgcAccountMetricSnapshot');
const UgcContentMetricSnapshot = require('../models/UgcContentMetricSnapshot');
const UgcContentClassification = require('../models/UgcContentClassification');
const UgcClassificationAttempt = require('../models/UgcClassificationAttempt');
const UgcBudgetDay = require('../models/UgcBudgetDay');
const UgcProviderExecution = require('../models/UgcProviderExecution');
const { readAccountAnalytics, readAccountContent, readContentAnalytics, readCreatorAnalytics, readCreatorGenrePortfolio } = require('../services/ugc/analytics');
const { reviseSettledCharge } = require('../services/ugc/execution/budget');

const NOW = new Date('2026-11-30T18:00:00.000Z');

function metric(availability, value = null) {
  return { value, availability };
}

describe('UGC influencer analytics', { timeout: 180000, concurrency: 1 }, () => {
  let mongo;
  let adminId;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_analytics_test' });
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
      UgcBudgetDay.deleteMany({}),
      UgcProviderExecution.deleteMany({}),
    ]);
  });

  async function creator(status = 'active') {
    return UgcCreator.create({ displayName: 'Creator', status, createdBy: adminId, updatedBy: adminId });
  }

  async function account(owner, platform, platformAccountId, status = 'active') {
    return UgcCreatorAccount.create({
      creatorId: owner._id,
      platform,
      platformAccountId,
      canonicalProfileUrl: platform === 'instagram' ? 'https://www.instagram.com/example/' : `https://www.youtube.com/channel/${platformAccountId}`,
      normalizedAccountKey: `${platform}:id:${platformAccountId}:${status}`,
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
      contentType: fields.contentType || null,
      contentTypeAvailability: fields.contentTypeAvailability || 'present',
      shortsClassification: metric('unsupported'),
      title: metric('unsupported'),
      caption: metric(platform === 'instagram' ? 'present' : 'unsupported', fields.caption || null),
      description: metric('unsupported'),
      permalink: metric('missing'),
      publishedAt: fields.publishedAt || null,
      publishedAtAvailability: fields.publishedAt ? 'present' : 'missing',
      durationSeconds: fields.durationSeconds || metric('missing'),
      firstDiscoveredAt: fields.observedAt || NOW,
      lastObservedAt: fields.observedAt || NOW,
      provider: platform,
      firstSourceExecutionId: new mongoose.Types.ObjectId(),
      lastSourceExecutionId: new mongoose.Types.ObjectId(),
      fieldAvailability: {},
    });
  }

  async function link(row, item, relationship, evidence) {
    return UgcContentAssociation.create({
      accountId: row._id,
      creatorId: row.creatorId,
      contentId: item._id,
      platform: row.platform,
      trackedPlatformAccountId: row.platformAccountId,
      relationship,
      collaboratorOwned: relationship !== 'owned',
      relationshipEvidence: evidence,
      publishedAt: item.publishedAt,
      firstObservedAt: NOW,
      lastObservedAt: NOW,
      firstSourceExecutionId: item.firstSourceExecutionId,
      lastSourceExecutionId: item.lastSourceExecutionId,
    });
  }

  async function observation(row, item, observedAt, counts) {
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

  function read(row, extra = {}) {
    return readAccountAnalytics({ accountId: row._id, now: () => NOW, ...extra });
  }

  test('summarizes an Instagram sample without treating it as the full account history', async () => {
    const owner = await creator();
    const row = await account(owner, 'instagram', '44314487500');
    await profile(row, '2026-11-30T16:13:51.872Z', {
      followerCount: metric('present', 645),
      followingCount: metric('present', 397),
      contentCount: metric('present', 10),
      displayName: metric('present', 'Example'),
      handle: metric('present', 'example'),
      biography: metric('present', 'astrophile....'),
    });
    const posts = [
      ['post-a', 'carousel', null, 89, 2, 'missing', '2026-07-14T13:46:31.000Z'],
      ['post-b', 'carousel', null, 96, 3, 'missing', '2026-07-10T10:51:02.000Z'],
      ['post-c', 'carousel', null, 117, 2, 'missing', '2026-04-27T09:58:48.000Z'],
      ['post-d', 'carousel', null, 120, 7, 'missing', '2026-03-14T16:34:18.000Z'],
      ['reel-a', 'reel', 29.133, 432, 10, 14879, '2026-06-29T13:18:34.000Z'],
    ];
    let reel = null;
    for (const [id, type, duration, likes, comments, views, publishedAt] of posts) {
      const item = await content('instagram', id, {
        contentType: type,
        ownerPlatformAccountId: id === 'reel-a' ? '80086680755' : '44314487500',
        publishedAt,
        observedAt: '2026-11-30T16:14:07.038Z',
        durationSeconds: duration == null ? metric('missing') : metric('present', duration),
        caption: 'caption',
      });
      if (id === 'reel-a') reel = item;
      await link(row, item, id === 'reel-a' ? 'collaborator' : 'owned', id === 'reel-a' ? 'owner_id_differs_from_tracked_account' : 'owner_id_matches_tracked_account');
      await observation(row, item, '2026-11-30T16:14:07.038Z', {
        likes: metric('present', likes),
        comments: metric('present', comments),
        views: views === 'missing' ? metric('missing') : metric('present', views),
      });
    }
    const attempt = await UgcClassificationAttempt.create({
      idempotencyKey: `content:${reel._id}`,
      contentId: reel._id,
      platform: 'instagram',
      platformContentId: 'reel-a',
      evidenceFingerprint: 'stored-1',
      taxonomyVersion: 'ugc-genres-1',
      promptVersion: 'ugc-genre-prompt-1',
      modelId: 'stored-model',
      status: 'classified',
      maxAttempts: 1,
    });
    await UgcContentClassification.create({
      contentId: reel._id,
      platform: 'instagram',
      platformContentId: 'reel-a',
      version: 1,
      active: true,
      locked: false,
      primaryGenre: 'education_learning',
      presentationStyle: 'explainer',
      promotionalIntent: 'none',
      evidenceMode: 'metadata_only',
      evidenceFingerprint: 'stored-1',
      modelId: 'stored-model',
      taxonomyVersion: 'ugc-genres-1',
      promptVersion: 'ugc-genre-prompt-1',
      classifiedAt: NOW,
      explanation: 'Stored classification.',
      contentTitle: 'JEE mock test',
      topics: ['jee'],
      status: 'classified',
      reviewStatus: 'unreviewed',
      modelOutput: { status: 'classified' },
      sourceAttemptId: attempt._id,
    });
    const report = await read(row);
    assert.equal(report.ok, true);
    assert.equal(report.contractVersion, 1);
    assert.equal(report.accountOverview.providerReported.followers.value, 645);
    assert.equal(report.accountOverview.providerReported.following.value, 397);
    assert.equal(report.accountOverview.providerReported.contentCount.value, 10);
    assert.equal(report.accountOverview.providerReported.source, 'provider_reported_lifetime');
    assert.equal(report.accountOverview.collected.tracked, 5);
    assert.equal(report.accountOverview.collected.owned, 4);
    assert.equal(report.accountOverview.collected.collaboratorAssociated, 1);
    assert.equal(report.performance.likes.sum, 854);
    assert.equal(report.performance.likes.average, 170.8);
    assert.equal(report.performance.likes.median, 117);
    assert.equal(report.performance.comments.sum, 24);
    assert.equal(report.performance.comments.average, 4.8);
    assert.equal(report.performance.views.sum, 14879);
    assert.equal(report.performance.views.contributingCount, 1);
    assert.equal(report.performance.views.coverage.missing, 4);
    assert.equal(report.dataQuality.sampleCoverage.complete, false);
    assert.equal(report.dataQuality.sampleCoverage.ratio, 0.5);
    assert.equal(report.dataQuality.partialCollection, true);
    assert.equal(report.engagement.followerBased.aggregateRatio.numerator, 878);
    assert.equal(report.engagement.followerBased.aggregateRatio.denominator, 645);
    assert.notEqual(report.engagement.followerBased.aggregateRatio.value, report.engagement.followerBased.meanOfIndividualRates.value);
    assert.equal(report.engagement.denominatorAlignment.aligned, false);
    assert.equal(report.growth.account.followers.status, 'insufficient_data');
    assert.equal(report.formats.items.find((entry) => entry.format === 'carousel').count, 4);
    assert.equal(report.formats.items.find((entry) => entry.format === 'reel').count, 1);
    assert.equal(report.formats.shortsClassification.availability, 'unsupported');
    assert.equal(report.formats.genre, null);
    assert.equal(report.posting.label, 'observed_sample');
    assert.equal(report.posting.historyComplete, false);
    assert.equal(report.performance.topPerforming.items[0].platformContentId, 'reel-a');
    assert.equal(report.performance.topPerforming.items[0].classification.availability, 'present');
    assert.equal(report.performance.topPerforming.items[0].classification.primaryGenre, 'education_learning');
    assert.equal(report.performance.topPerforming.items[0].classification.contentTitle, 'JEE mock test');
    assert.equal(report.content.items.find((item) => item.platformContentId === 'reel-a').classification.status, 'classified');
    assert.equal(report.content.items.find((item) => item.platformContentId === 'post-a').classification.reason, 'not_classified');
    const owned = await read(row, { ownership: 'owned' });
    assert.equal(owned.performance.likes.sum, 422);
    assert.equal(owned.accountOverview.collected.collaboratorAssociated, 0);
  });

  test('summarizes YouTube without inferring Shorts or inventing subscriber growth', async () => {
    const owner = await creator();
    const row = await account(owner, 'youtube', 'UCNApqoVYJbYSrni4YsbXzyQ');
    await profile(row, '2026-11-30T15:55:44.919Z', {
      subscriberCount: metric('present', 37100000),
      contentCount: metric('present', 34005),
      totalViews: metric('present', 41486344812),
      displayName: metric('present', 'Aditya Music'),
      handle: metric('present', '@adityamusic'),
      description: metric('present', 'Channel description'),
    });
    const videos = [
      ['yYE-2GsehjQ', 242, 172, 3, 6114],
      ['pI9BrrQ5S2w', 36, 72, 0, 2540],
      ['DD0bJZsUym4', 55, 268, 1, 13216],
      ['mgYU5gI2488', 37, 133, 0, 7045],
      ['nSU3ez_wD-g', 48, 335, 1, 21915],
    ];
    for (const [id, duration, likes, comments, views] of videos) {
      const item = await content('youtube', id, {
        contentType: 'video',
        ownerPlatformAccountId: 'UCNApqoVYJbYSrni4YsbXzyQ',
        publishedAt: '2026-11-30T13:00:19.000Z',
        durationSeconds: metric('present', duration),
      });
      await link(row, item, 'owned', 'owner_id_matches_tracked_account');
      await observation(row, item, '2026-11-30T15:55:45.468Z', {
        likes: metric('present', likes),
        comments: comments === 0 ? metric('zero', 0) : metric('present', comments),
        views: metric('present', views),
      });
    }
    const report = await read(row);
    assert.equal(report.accountOverview.profile.displayName.value, 'Aditya Music');
    assert.equal(report.accountOverview.providerReported.subscribers.value, 37100000);
    assert.equal(report.accountOverview.providerReported.totalViews.value, 41486344812);
    assert.equal(report.accountOverview.providerReported.contentCount.value, 34005);
    assert.equal(report.accountOverview.collected.tracked, 5);
    assert.equal(report.performance.likes.sum, 980);
    assert.equal(report.performance.comments.sum, 5);
    assert.equal(report.performance.comments.coverage.zero, 2);
    assert.equal(report.performance.views.sum, 50830);
    assert.equal(report.performance.views.median, 7045);
    assert.equal(report.formats.items.find((entry) => entry.format === 'video').count, 5);
    assert.equal(report.formats.shortsClassification.classifiedAsShort, 0);
    assert.equal(report.engagement.followerBased.status, 'unsupported');
    assert.equal(report.engagement.viewBased.aggregateRatio.numerator, 985);
    assert.equal(report.engagement.viewBased.aggregateRatio.denominator, 50830);
    assert.equal(report.engagement.subscriberBased.aggregateRatio.denominator, 37100000);
    assert.equal(report.growth.account.subscribers.status, 'insufficient_data');
    assert.equal(report.dataQuality.partialCollection, true);
  });

  test('uses the latest eligible observation and keeps decreases, zeros, and missing values apart', async () => {
    const owner = await creator();
    const row = await account(owner, 'instagram', '100');
    await profile(row, '2026-01-01T00:00:00.000Z', { followerCount: metric('present', 100), contentCount: metric('present', 1) });
    await profile(row, '2026-02-01T00:00:00.000Z', { followerCount: metric('present', 80), contentCount: metric('present', 1) });
    const item = await content('instagram', 'one', { contentType: 'image', publishedAt: '2025-12-01T00:00:00.000Z', observedAt: '2026-02-01T00:00:00.000Z' });
    await link(row, item, 'owned', 'owner_id_matches_tracked_account');
    await observation(row, item, '2026-01-01T00:00:00.000Z', { likes: metric('present', 10), comments: metric('zero', 0), views: metric('missing') });
    await observation(row, item, '2026-02-01T00:00:00.000Z', { likes: metric('present', 4), comments: metric('missing'), views: metric('missing') });
    const report = await read(row);
    assert.equal(report.performance.likes.sum, 4);
    assert.equal(report.performance.likes.contributingCount, 1);
    assert.equal(report.performance.comments.sum, null);
    assert.equal(report.performance.views.sum, null);
    assert.equal(report.performance.views.coverage.missing, 1);
    assert.equal(report.growth.account.followers.absolute, -20);
    assert.equal(report.growth.account.followers.percentage, -20);
    assert.equal(report.growth.content.items[0].likes.absolute, -6);
    assert.equal(report.growth.content.items[0].likes.series.length, 2);
    const cutoff = await read(row, { observedAt: '2026-01-15T00:00:00.000Z' });
    assert.equal(cutoff.performance.likes.sum, 10);
    assert.equal(cutoff.performance.comments.sum, 0);
    assert.equal(cutoff.growth.account.followers.status, 'insufficient_data');
    assert.equal(cutoff.growth.content.items[0].likes.series.length, 1);
    assert.equal(cutoff.growth.content.items[0].likes.series[0].value, 10);
    assert.equal(JSON.stringify(cutoff).includes('sourceExecutionId'), false);
    assert.notEqual(report.posting.latestPublishedAt, report.performance.topPerforming.items[0].observedAt);
    const detail = await readContentAnalytics({ contentId: String(item._id), now: () => NOW, observedAt: '2026-01-15T00:00:00.000Z' });
    assert.equal(detail.history.likes.length, 1);
    assert.equal(detail.history.likes[0].value, 10);
    const later = await content('instagram', 'later', { contentType: 'image', publishedAt: '2026-03-01T00:00:00.000Z' });
    await link(row, later, 'owned', 'owner_id_matches_tracked_account');
    await observation(row, later, '2026-03-02T00:00:00.000Z', { likes: metric('present', 100), comments: metric('present', 1), views: metric('missing') });
    const historical = await read(row, { observedAt: '2026-01-15T00:00:00.000Z' });
    assert.equal(historical.performance.likes.sum, 10);
    assert.equal(historical.content.total, 1);
  });

  test('protects zero denominators, a zero growth base, and a hidden subscriber count', async () => {
    const owner = await creator();
    const row = await account(owner, 'youtube', 'UChiddenhiddenhiddenhidden');
    await profile(row, '2026-01-01T00:00:00.000Z', { subscriberCount: metric('present', 0), contentCount: metric('present', 1), totalViews: metric('present', 0) });
    await profile(row, '2026-02-01T00:00:00.000Z', { subscriberCount: metric('hidden'), contentCount: metric('present', 1), totalViews: metric('present', 5) });
    const item = await content('youtube', 'video-1', { contentType: 'video', publishedAt: '2026-01-02T00:00:00.000Z', durationSeconds: metric('present', 36) });
    await link(row, item, 'owned', 'owner_id_matches_tracked_account');
    await observation(row, item, '2026-02-01T00:00:00.000Z', { likes: metric('present', 2), comments: metric('present', 2), views: metric('zero', 0) });
    const report = await read(row);
    assert.equal(report.engagement.subscriberBased.status, 'hidden');
    assert.equal(report.engagement.viewBased.status, 'zero_denominator');
    assert.equal(report.growth.account.totalViews.percentageStatus, 'zero_base');
    assert.equal(report.growth.account.totalViews.absolute, 5);
    assert.equal(report.growth.account.totalViews.percentage, null);
    assert.equal(report.formats.shortsClassification.classifiedAsShort, 0);
    assert.equal(report.formats.items.find((entry) => entry.format === 'video').count, 1);
  });

  test('deduplicates canonical content and filters ownership', async () => {
    const owner = await creator();
    const first = await account(owner, 'instagram', '111');
    const second = await account(owner, 'instagram', '222');
    const item = await content('instagram', 'shared', { contentType: 'image', publishedAt: '2026-04-01T00:00:00.000Z', ownerPlatformAccountId: '111' });
    await link(first, item, 'owned', 'owner_id_matches_tracked_account');
    await link(second, item, 'collaborator', 'owner_id_differs_from_tracked_account');
    await observation(first, item, '2026-05-01T00:00:00.000Z', { likes: metric('present', 8), comments: metric('present', 1), views: metric('missing') });
    await observation(second, item, '2026-05-01T00:00:00.000Z', { likes: metric('present', 8), comments: metric('present', 1), views: metric('missing') });
    const creatorReport = await readCreatorAnalytics({ creatorId: owner._id, now: () => NOW });
    const ownedOnly = await read(second, { ownership: 'owned' });
    const collaboratorOnly = await read(second, { ownership: 'collaborator' });
    assert.equal(creatorReport.creatorOverview.collected.tracked, 1);
    assert.equal(creatorReport.creatorOverview.collected.owned, 1);
    assert.equal(ownedOnly.accountOverview.collected.tracked, 0);
    assert.equal(collaboratorOnly.performance.likes.sum, 8);
    assert.equal(collaboratorOnly.performance.topPerforming.items[0].relationshipEvidence, 'owner_id_differs_from_tracked_account');
  });

  test('aggregates the full filtered genre portfolio across connected accounts and protects restricted metrics', async () => {
    const owner = await creator();
    const first = await account(owner, 'instagram', '111');
    const second = await account(owner, 'instagram', '222');
    const youtube = await account(owner, 'youtube', 'UCtest');
    const publishedAt = '2026-11-29T21:00:00.000Z';
    const observed = await content('instagram', 'observed', { contentType: 'image', publishedAt });
    const missing = await content('instagram', 'missing', { contentType: 'image', publishedAt });
    const zero = await content('instagram', 'zero', { contentType: 'image', publishedAt });
    const unclassified = await content('instagram', 'unclassified', { contentType: 'image', publishedAt });
    const video = await content('youtube', 'restricted', { contentType: 'video', publishedAt });
    await Promise.all([
      link(first, observed, 'owned'), link(second, observed, 'collaborator'),
      link(first, missing, 'owned'), link(second, zero, 'owned'),
      link(second, unclassified, 'owned'), link(youtube, video, 'owned'),
    ]);
    await UgcContentClassification.collection.insertMany([observed, missing, zero, video].map((item, index) => ({
      contentId: item._id,
      active: true,
      primaryGenre: index < 2 ? 'education_learning' : 'lifestyle',
      secondaryGenres: ['sports'],
      status: 'classified',
    })));
    await Promise.all([
      observation(first, observed, '2026-11-30T00:00:00Z', { views: metric('present', 100), likes: metric('present', 8), comments: metric('missing') }),
      observation(second, observed, NOW, { views: metric('present', 40), likes: metric('missing'), comments: metric('present', 4) }),
      observation(second, zero, NOW, { views: metric('zero', 0), likes: metric('zero', 0), comments: metric('missing') }),
      observation(second, unclassified, NOW, { views: metric('present', 5), likes: metric('missing'), comments: metric('missing') }),
      observation(youtube, video, NOW, { views: metric('present', 900), likes: metric('present', 80), comments: metric('missing') }),
    ]);

    const read = async (filters = {}) => {
      const result = await readCreatorGenrePortfolio({
        creatorId: owner._id, now: () => NOW, sampleLimit: 1, pageSize: 1, ...filters,
      });
      assert.equal(result.ok, true);
      return result.genrePortfolio;
    };
    const report = await read();
    assert.equal(report.collected, 4);
    assert.equal(report.classified, 3);
    assert.deepEqual(report.youtube, { source: 'youtube', collected: 1, categories: [{ label: 'Category unavailable', count: 1 }] });
    assert.equal(report.views.sum, 45);
    assert.equal(report.views.contributingCount, 3);
    assert.deepEqual(report.distribution.map(({ genre, count, percentage }) => [genre, count, percentage]), [
      ['education_learning', 2, (2 / 3) * 100],
      ['lifestyle', 1, (1 / 3) * 100],
    ]);
    const groups = Object.fromEntries(report.performance.map((row) => [row.genre, row]));
    assert.equal(groups.education_learning.views.average, 40);
    assert.equal(groups.education_learning.views.contributingCount, 1);
    assert.equal(groups.education_learning.likes.sum, null);
    assert.equal(groups.education_learning.comments.sum, 4);
    assert.equal(groups.lifestyle.views.sum, 0);
    assert.equal(groups.lifestyle.likes.contributingCount, 1);
    assert.equal((await read({ platform: 'youtube' })).views.sum, null);
    assert.equal((await read({ platform: 'instagram', format: 'image', ownership: 'collaborator' })).collected, 1);
    assert.equal((await read({ publishedFrom: '2026-11-30T00:00:00Z' })).collected, 0);
    assert.equal((await read({ publishedFrom: '2026-11-29T18:30:00Z', publishedTo: '2026-11-30T18:29:59.999Z' })).collected, 4);
  });

  test('bounds pages, labels observed posting activity, and rejects an archived account', async () => {
    const owner = await creator();
    const row = await account(owner, 'instagram', '333');
    await profile(row, '2026-06-01T00:00:00.000Z', { followerCount: metric('present', 10), contentCount: metric('present', 3) });
    for (const [id, publishedAt, likes] of [['a', '2026-01-01T00:00:00.000Z', 1], ['b', '2026-01-03T00:00:00.000Z', 5], ['c', '2026-01-05T00:00:00.000Z', 3]]) {
      const item = await content('instagram', id, { contentType: 'image', publishedAt });
      await link(row, item, 'owned', 'owner_id_matches_tracked_account');
      await observation(row, item, '2026-06-01T00:00:00.000Z', { likes: metric('present', likes), comments: metric('present', 0), views: metric('missing') });
    }
    const page = await read(row, { page: 1, pageSize: 2, sort: 'likes' });
    const next = await read(row, { page: 2, pageSize: 2, sort: 'likes' });
    const invalid = await read(row, { pageSize: 26 });
    const limited = await read(row, { sampleLimit: 1 });
    assert.equal(page.performance.topPerforming.items.length, 2);
    assert.equal(page.performance.topPerforming.items[0].platformContentId, 'b');
    assert.equal(next.performance.topPerforming.items.length, 1);
    assert.equal(page.performance.likes.sum, 9);
    assert.equal(next.performance.likes.sum, page.performance.likes.sum);
    assert.equal(next.accountOverview.providerReported.followers.value, page.accountOverview.providerReported.followers.value);
    assert.equal(next.engagement.followerBased.meanOfIndividualRates.value, page.engagement.followerBased.meanOfIndividualRates.value);
    assert.equal(page.content.total, 3);
    assert.equal(page.content.items[0].platformContentId, 'b');
    assert.equal(next.content.items[0].platformContentId, 'a');
    const listed = await readAccountContent({ accountId: row._id, now: () => NOW, page: 2, pageSize: 2, sort: 'likes' });
    assert.equal(listed.sample.likes.sum, 9);
    assert.equal(invalid.code, 'invalid_query');
    assert.equal(limited.dataQuality.truncated, true);
    assert.equal(limited.accountOverview.collected.tracked, 1);
    assert.equal(page.posting.timezone, 'Asia/Kolkata');
    assert.equal(page.posting.frequency.status, 'present');
    assert.equal(page.posting.weekdayDistribution.reduce((sum, entry) => sum + entry.count, 0), 3);
    assert.equal(page.posting.historyComplete, true);
    assert.equal(page.posting.label, 'matches_provider_reported_count');
    const archived = await account(owner, 'instagram', '444', 'archived');
    assert.equal((await read(archived)).code, 'account_unavailable');
    await UgcCreator.updateOne({ _id: owner._id }, { $set: { status: 'archived' } });
    assert.equal((await read(row)).code, 'creator_archived');
  });

  test('does not write financial records while it reads analytics', async () => {
    const owner = await creator();
    const row = await account(owner, 'instagram', '555');
    const execution = await UgcProviderExecution.create({
      creatorId: owner._id,
      accountId: row._id,
      platform: 'instagram',
      provider: 'instagram-data-api/instagram-scraper',
      operation: 'instagram_profile',
      idempotencyKey: 'analytics-isolation',
      status: 'succeeded',
      estimatedUsd: 0.1,
      maxApprovedUsd: 0.1,
      estimatedQuotaUnits: 0,
      actualUsd: 1,
      chargeState: 'known',
      budgetStatus: 'settled',
      request: { profileUrl: row.canonicalProfileUrl },
      createdBy: adminId,
      updatedBy: adminId,
    });
    await UgcBudgetDay.create({
      dayKey: '2026-11-30',
      provider: execution.provider,
      limitUsd: 1,
      limitQuota: 1,
      settledUsd: 1,
      executionIds: [execution._id],
      settledExecutionIds: [execution._id],
    });
    await read(row);
    const blocked = await reviseSettledCharge({
      dayKey: '2026-11-30',
      provider: execution.provider,
      executionId: execution._id,
      previousActualUsd: 1,
      revisedActualUsd: 1.5,
      maxApprovedUsd: 0.1,
    });
    assert.equal(blocked.code, 'legacy_charge_revision');
    assert.equal((await UgcProviderExecution.findById(execution._id).lean()).actualUsd, 1);
    assert.equal((await UgcBudgetDay.findOne().lean()).settledUsd, 1);
    assert.equal(await UgcContentMetricSnapshot.countDocuments(), 0);
  });
});
