'use strict';

process.env.ADMIN_JWT_SECRET = 'ugc-analytics-api-secret';
process.env.UGC_ENABLED = 'true';

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const jwt = require('jsonwebtoken');
const express = require('express');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');
const Admin = require('../models/Admin');
const UgcCreator = require('../models/UgcCreator');
const UgcCreatorAccount = require('../models/UgcCreatorAccount');
const UgcContent = require('../models/UgcContent');
const UgcContentAssociation = require('../models/UgcContentAssociation');
const UgcAccountMetricSnapshot = require('../models/UgcAccountMetricSnapshot');
const UgcContentMetricSnapshot = require('../models/UgcContentMetricSnapshot');
const UgcBudgetDay = require('../models/UgcBudgetDay');
const UgcProviderExecution = require('../models/UgcProviderExecution');
const UgcSyncPolicy = require('../models/UgcSyncPolicy');
const ugcAdminRoutes = require('../routes/ugcAdminRoutes');

const admins = new Map();
const originalFindById = Admin.findById;
Admin.findById = (id) => Promise.resolve(admins.get(String(id)) || null);

function makeAdmin(sectionAccess, isSuperAdmin = false) {
  const admin = { _id: new mongoose.Types.ObjectId(), isSuperAdmin, sectionAccess };
  admins.set(String(admin._id), admin);
  return admin;
}

const granted = makeAdmin(['ugc']);
const outsider = makeAdmin(['leads']);
const superAdmin = makeAdmin([], true);
const adminId = granted._id;

function tokenFor(admin) {
  return jwt.sign({ adminId: String(admin._id) }, process.env.ADMIN_JWT_SECRET);
}

function metric(availability, value = null) {
  return { value, availability };
}

let baseUrl;
let server;
let mongo;
let accountId;
let contentId;

function request(urlPath, { token, method = 'GET' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${baseUrl}${urlPath}`, {
      method,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try {
          body = text ? JSON.parse(text) : null;
        } catch {
          body = null;
        }
        resolve({ status: res.statusCode, text, body });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

describe('UGC analytics API', { timeout: 180000, concurrency: 1 }, () => {
  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_analytics_api' });
    const app = express();
    app.use(express.json());
    app.use('/api/admin/ugc', ugcAdminRoutes);
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    const creator = await UgcCreator.create({ displayName: 'Example Creator', status: 'active', createdBy: adminId, updatedBy: adminId });
    const account = await UgcCreatorAccount.create({
      creatorId: creator._id,
      platform: 'instagram',
      platformAccountId: '44314487500',
      canonicalProfileUrl: 'https://www.instagram.com/example/',
      normalizedAccountKey: 'instagram:id:44314487500:active',
      identityStatus: 'verified',
      status: 'active',
      createdBy: adminId,
      updatedBy: adminId,
    });
    accountId = String(account._id);
    await UgcAccountMetricSnapshot.create({
      accountId: account._id,
      creatorId: creator._id,
      platform: 'instagram',
      platformAccountId: account.platformAccountId,
      provider: 'instagram',
      observedAt: new Date('2026-11-30T16:13:51.872Z'),
      sourceExecutionId: new mongoose.Types.ObjectId(),
      followerCount: metric('present', 645),
      followingCount: metric('present', 397),
      subscriberCount: metric('unsupported'),
      contentCount: metric('present', 10),
      totalViews: metric('unsupported'),
      displayName: metric('present', 'Example'),
      handle: metric('present', 'example'),
      biography: metric('present', 'bio'),
      description: metric('unsupported'),
      accountVisibility: metric('missing'),
      badgeVerified: metric('missing'),
    });
    for (const [id, likes] of [['a', 1], ['b', 5], ['c', 3]]) {
      const item = await UgcContent.create({
        platform: 'instagram',
        platformContentId: id,
        contentType: 'image',
        contentTypeAvailability: 'present',
        shortsClassification: metric('unsupported'),
        title: metric('unsupported'),
        caption: metric('present', `caption ${id}`),
        description: metric('unsupported'),
        permalink: metric('present', `https://www.instagram.com/p/${id}Qw3rty12/`),
        publishedAt: new Date('2026-01-01T00:00:00.000Z'),
        publishedAtAvailability: 'present',
        durationSeconds: metric('missing'),
        firstDiscoveredAt: new Date('2026-06-01T00:00:00.000Z'),
        lastObservedAt: new Date('2026-06-01T00:00:00.000Z'),
        provider: 'instagram',
        firstSourceExecutionId: new mongoose.Types.ObjectId(),
        lastSourceExecutionId: new mongoose.Types.ObjectId(),
        fieldAvailability: {},
      });
      if (id === 'b') contentId = String(item._id);
      await UgcContentAssociation.create({
        accountId: account._id,
        creatorId: creator._id,
        contentId: item._id,
        platform: 'instagram',
        trackedPlatformAccountId: account.platformAccountId,
        relationship: 'owned',
        collaboratorOwned: false,
        relationshipEvidence: 'owner_id_matches_tracked_account',
        publishedAt: item.publishedAt,
        firstObservedAt: new Date('2026-06-01T00:00:00.000Z'),
        lastObservedAt: new Date('2026-06-01T00:00:00.000Z'),
        firstSourceExecutionId: item.firstSourceExecutionId,
        lastSourceExecutionId: item.lastSourceExecutionId,
      });
      await UgcContentMetricSnapshot.create({
        contentId: item._id,
        accountId: account._id,
        creatorId: creator._id,
        observedAt: new Date('2026-06-01T00:00:00.000Z'),
        sourceExecutionId: new mongoose.Types.ObjectId(),
        likeCount: metric('present', likes),
        commentCount: metric('present', 0),
        viewCount: metric('missing'),
        playCount: metric('unsupported'),
        saveCount: metric('unsupported'),
        shareCount: metric('unsupported'),
        repostCount: metric('unsupported'),
      });
    }
    const archivedCreator = await UgcCreator.create({ displayName: 'Archived', status: 'archived', createdBy: adminId, updatedBy: adminId });
    await UgcCreatorAccount.create({
      creatorId: archivedCreator._id,
      platform: 'instagram',
      platformAccountId: '999',
      canonicalProfileUrl: 'https://www.instagram.com/archived/',
      normalizedAccountKey: 'instagram:id:999:active',
      identityStatus: 'verified',
      status: 'active',
      createdBy: adminId,
      updatedBy: adminId,
    });
  });

  after(async () => {
    Admin.findById = originalFindById;
    if (server) await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  test('requires authentication, the UGC section, and the feature flag', async () => {
    assert.equal((await request('/api/admin/ugc/analytics/overview')).status, 401);
    assert.equal((await request('/api/admin/ugc/analytics/overview', { token: tokenFor(outsider) })).status, 403);
    process.env.UGC_ENABLED = 'false';
    const disabled = await request('/api/admin/ugc/analytics/overview', { token: tokenFor(superAdmin) });
    assert.equal(disabled.status, 403);
    assert.equal(disabled.body.code, 'ugc_disabled');
    process.env.UGC_ENABLED = 'true';
    const enabled = await request('/api/admin/ugc/analytics/overview', { token: tokenFor(superAdmin) });
    assert.equal(enabled.status, 200);
    assert.equal(enabled.body.overview.activeCreators, 1);
    assert.equal(enabled.body.overview.instagramAccounts, 1);
    assert.equal(enabled.body.overview.verifiedAccounts, 1);
    assert.equal(enabled.body.overview.audience.followersAndSubscribersCombined, false);
  });

  test('requires UGC access for the read-only creator genre portfolio', async () => {
    const creator = await UgcCreator.findOne({ displayName: 'Example Creator' }).lean();
    const url = `/api/admin/ugc/analytics/creators/${creator._id}/genre-portfolio`;
    assert.equal((await request(url)).status, 401);
    assert.equal((await request(url, { token: tokenFor(outsider) })).status, 403);
    assert.equal((await request(url, { token: tokenFor(granted), method: 'POST' })).status, 404);
    const result = await request(url, { token: tokenFor(granted) });
    assert.equal(result.status, 200);
    assert.equal(result.body.genrePortfolio.collected, 3);
    assert.equal(result.body.genrePortfolio.classified, 0);
    assert.equal(result.body.genrePortfolio.views.sum, null);
  });

  test('returns account analytics and keeps sample totals stable across pages', async () => {
    const first = await request(`/api/admin/ugc/analytics/accounts/${accountId}?page=1&pageSize=2&sort=likes`, { token: tokenFor(granted) });
    const second = await request(`/api/admin/ugc/analytics/accounts/${accountId}/content?page=2&pageSize=2&sort=likes`, { token: tokenFor(granted) });
    assert.equal(first.status, 200);
    assert.equal(first.body.accountOverview.providerReported.followers.value, 645);
    assert.equal(first.body.performance.likes.sum, 9);
    assert.equal(first.body.performance.topPerforming.items[0].platformContentId, 'b');
    assert.equal(second.status, 200);
    assert.equal(second.body.sample.likes.sum, 9);
    assert.equal(second.body.content.total, 3);
    assert.equal(second.body.content.items.length, 1);
    assert.equal(first.text.includes('sourceExecutionId'), false);
    assert.equal(first.text.includes('actualUsd'), false);
    assert.equal(second.text.includes('sourceExecutionId'), false);
  });

  test('rejects invalid access and does not expose archived or unknown content', async () => {
    assert.equal((await request('/api/admin/ugc/analytics/accounts/not-an-id', { token: tokenFor(granted) })).status, 400);
    assert.equal((await request('/api/admin/ugc/analytics/accounts/507f1f77bcf86cd799439011', { token: tokenFor(granted) })).status, 404);
    const archived = await UgcCreatorAccount.findOne({ platformAccountId: '999' }).lean();
    assert.equal((await request(`/api/admin/ugc/analytics/accounts/${archived._id}`, { token: tokenFor(granted) })).status, 404);
    assert.equal((await request('/api/admin/ugc/analytics/content/507f1f77bcf86cd799439011', { token: tokenFor(granted) })).status, 404);
    const detail = await request(`/api/admin/ugc/analytics/content/${contentId}`, { token: tokenFor(granted) });
    assert.equal(detail.status, 200);
    assert.equal(detail.body.content.permalink.value, 'https://www.instagram.com/p/bQw3rty12/');
    assert.equal(detail.body.content.plays.availability, 'unsupported');
    assert.equal(detail.body.dataQuality.historicalSufficiency, 'insufficient_data');
    assert.equal(detail.text.includes('sourceExecutionId'), false);
    const invalid = await request('/api/admin/ugc/analytics/overview?sampleLimit=1', { token: tokenFor(granted) });
    assert.equal(invalid.status, 400);
    const posted = await request('/api/admin/ugc/analytics/overview', { token: tokenFor(granted), method: 'POST' });
    assert.equal(posted.status, 404);
    assert.equal(await UgcBudgetDay.countDocuments(), 0);
    assert.equal(await UgcProviderExecution.countDocuments(), 0);
  });

  test('lists distinct content and keeps an owned association when a collaborator row exists', async () => {
    const creator = await UgcCreator.findOne({ displayName: 'Example Creator' }).lean();
    const collaborator = await UgcCreatorAccount.create({
      creatorId: creator._id,
      platform: 'instagram',
      platformAccountId: 'collaborator-library',
      canonicalProfileUrl: 'https://www.instagram.com/collaborator/',
      normalizedAccountKey: 'instagram:id:collaborator-library:active',
      identityStatus: 'pending_verification',
      status: 'active',
      createdBy: adminId,
      updatedBy: adminId,
    });
    const shared = await UgcContent.findOne({ platformContentId: 'b' }).lean();
    await UgcContentAssociation.create({
      accountId: collaborator._id,
      creatorId: creator._id,
      contentId: shared._id,
      platform: 'instagram',
      trackedPlatformAccountId: collaborator.platformAccountId,
      relationship: 'collaborator',
      collaboratorOwned: true,
      relationshipEvidence: 'owner_id_differs_from_tracked_account',
      publishedAt: shared.publishedAt,
      firstObservedAt: new Date('2026-06-01T00:00:00.000Z'),
      lastObservedAt: new Date('2026-06-01T00:00:00.000Z'),
      firstSourceExecutionId: shared.firstSourceExecutionId,
      lastSourceExecutionId: shared.lastSourceExecutionId,
    });
    const library = await request('/api/admin/ugc/analytics/content?sort=likes&q=caption%20b', { token: tokenFor(granted) });
    assert.equal(library.status, 200);
    assert.equal(library.body.content.total, 1);
    assert.equal(library.body.content.items[0].relationship, 'owned');
    assert.equal(library.body.content.items[0].creator.displayName, 'Example Creator');
    assert.equal(library.body.content.items[0].engagement.followerBased.meanOfIndividualRates.value > 0, true);
    assert.equal(library.text.includes('sourceExecutionId'), false);
    assert.equal(library.text.includes('actualUsd'), false);
    assert.equal((await request('/api/admin/ugc/analytics/content?creatorId=not-an-id', { token: tokenFor(granted) })).status, 400);
    assert.equal(await UgcBudgetDay.countDocuments(), 0);
    assert.equal(await UgcProviderExecution.countDocuments(), 0);
  });

  test('lists a creator directory without combining audiences', async () => {
    const directory = await request('/api/admin/ugc/analytics/creators?q=Example', { token: tokenFor(granted) });
    assert.equal(directory.status, 200);
    assert.equal(directory.body.total, 1);
    assert.equal(directory.body.creators[0].accounts[0].followers.value, 645);
    assert.equal(directory.body.creators[0].accounts[0].subscribers.availability, 'unsupported');
    assert.equal(directory.body.creators[0].accounts[0].averageEngagement.kind, 'follower_based');
    assert.equal(directory.text.includes('notes'), false);
    const creator = await request(`/api/admin/ugc/analytics/creators/${directory.body.creators[0].creatorId}`, { token: tokenFor(granted) });
    assert.equal(creator.status, 200);
    assert.equal(creator.body.creatorOverview.collected.tracked, 3);
  });

  test('returns database-aggregated KPIs for accounts, tracking, and platform-wise deduplicated content', async () => {
    const creator = await UgcCreator.findOne({ displayName: 'Example Creator' }).lean();
    const yt = await UgcCreatorAccount.create({
      creatorId: creator._id,
      platform: 'youtube',
      platformAccountId: 'UC1234567890123456789012',
      canonicalProfileUrl: 'https://www.youtube.com/@example',
      normalizedAccountKey: 'youtube:handle:example',
      identityStatus: 'verified',
      status: 'active',
      createdBy: adminId,
      updatedBy: adminId,
    });
    const archivedAccount = await UgcCreatorAccount.create({
      creatorId: creator._id,
      platform: 'instagram',
      platformAccountId: 'archived-ig',
      canonicalProfileUrl: 'https://www.instagram.com/archived-acc/',
      normalizedAccountKey: 'instagram:handle:archived-acc',
      identityStatus: 'verified',
      status: 'archived',
      createdBy: adminId,
      updatedBy: adminId,
    });
    await UgcSyncPolicy.create({
      accountId,
      creatorId: creator._id,
      platform: 'instagram',
      enabled: true,
      paused: false,
    });
    await UgcSyncPolicy.create({
      accountId: archivedAccount._id,
      creatorId: creator._id,
      platform: 'instagram',
      enabled: true,
      paused: false,
    });
    const ytContent = await UgcContent.create({
      platform: 'youtube',
      platformContentId: 'yt-vid-1',
      contentType: 'video',
      contentTypeAvailability: 'present',
      shortsClassification: metric('unsupported'),
      title: metric('present', 'YT video'),
      caption: metric('unsupported'),
      description: metric('unsupported'),
      permalink: metric('present', 'https://www.youtube.com/watch?v=yt-vid-1'),
      publishedAt: new Date('2026-02-01T00:00:00.000Z'),
      publishedAtAvailability: 'present',
      durationSeconds: metric('present', 60),
      firstDiscoveredAt: new Date('2026-06-01T00:00:00.000Z'),
      lastObservedAt: new Date('2026-06-01T00:00:00.000Z'),
      provider: 'youtube',
      firstSourceExecutionId: new mongoose.Types.ObjectId(),
      lastSourceExecutionId: new mongoose.Types.ObjectId(),
      fieldAvailability: {},
    });
    await UgcContentAssociation.create({
      accountId: yt._id,
      creatorId: creator._id,
      contentId: ytContent._id,
      platform: 'youtube',
      trackedPlatformAccountId: yt.platformAccountId,
      relationship: 'owned',
      collaboratorOwned: false,
      relationshipEvidence: 'owner_id_matches_tracked_account',
      publishedAt: ytContent.publishedAt,
      firstObservedAt: new Date('2026-06-01T00:00:00.000Z'),
      lastObservedAt: new Date('2026-06-01T00:00:00.000Z'),
      firstSourceExecutionId: ytContent.firstSourceExecutionId,
      lastSourceExecutionId: ytContent.lastSourceExecutionId,
    });

    const res = await request('/api/admin/ugc/analytics/overview', { token: tokenFor(granted) });
    assert.equal(res.status, 200);
    const { overview } = res.body;
    // Active accounts: primary IG (verified) + collaborator IG (pending) + YT (verified) = 3; archived accounts excluded
    assert.equal(overview.totalRegisteredAccounts, 3);
    assert.equal(overview.instagramAccounts, 2);
    assert.equal(overview.youtubeAccounts, 1);
    assert.equal(overview.verifiedAccounts, 2);
    assert.equal(overview.pendingVerificationAccounts, 1);
    // Automatic tracking counts only eligible verified non-archived IG accounts
    assert.deepEqual(overview.automaticTracking, { enabled: 1, paused: 0, disabled: 0, eligible: 1 });
    // Unique collected content deduplicates collaborative IG post 'b' across 2 IG accounts (3 IG + 1 YT = 4 total)
    assert.equal(overview.collectedContent, 4);
    assert.deepEqual(overview.collectedByPlatform, { instagram: 3, youtube: 1 });
  });

  test('overview computes exact global KPI aggregates across more than 500 accounts without ACCOUNT_CAP truncation', async () => {
    const bulkCreator = await UgcCreator.create({ displayName: 'Scale Bulk Creator', status: 'active', createdBy: adminId, updatedBy: adminId });
    const archivedParent = await UgcCreator.create({ displayName: 'Archived Bulk Parent', status: 'archived', createdBy: adminId, updatedBy: adminId });

    const beforeRes = await request('/api/admin/ugc/analytics/overview', { token: tokenFor(granted) });
    assert.equal(beforeRes.status, 200);
    const baseline = beforeRes.body.overview;

    // Insert 540 active IG accounts + 20 active YT accounts (= 560 total active accounts, > 500 cap)
    // Plus 5 accounts belonging to archivedParent (must be excluded)
    const docs = [];
    for (let i = 0; i < 540; i += 1) {
      const verified = i % 2 === 0;
      docs.push({
        creatorId: bulkCreator._id,
        platform: 'instagram',
        platformAccountId: verified ? `bulk-ig-pid-${i}` : null,
        handle: `bulk_ig_${i}`,
        canonicalProfileUrl: `https://www.instagram.com/bulk_ig_${i}/`,
        normalizedAccountKey: `instagram:handle:bulk_ig_${i}`,
        identityStatus: verified ? 'verified' : 'pending_verification',
        status: 'active',
        createdBy: adminId,
        updatedBy: adminId,
      });
    }
    for (let i = 0; i < 20; i += 1) {
      docs.push({
        creatorId: bulkCreator._id,
        platform: 'youtube',
        platformAccountId: `bulk-yt-pid-${i}`,
        handle: `bulk_yt_${i}`,
        canonicalProfileUrl: `https://www.youtube.com/@bulk_yt_${i}`,
        normalizedAccountKey: `youtube:handle:bulk_yt_${i}`,
        identityStatus: 'verified',
        status: 'active',
        createdBy: adminId,
        updatedBy: adminId,
      });
    }
    for (let i = 0; i < 5; i += 1) {
      docs.push({
        creatorId: archivedParent._id,
        platform: 'instagram',
        platformAccountId: `arch-parent-ig-${i}`,
        handle: `arch_parent_${i}`,
        canonicalProfileUrl: `https://www.instagram.com/arch_parent_${i}/`,
        normalizedAccountKey: `instagram:handle:arch_parent_${i}`,
        identityStatus: 'verified',
        status: 'active',
        createdBy: adminId,
        updatedBy: adminId,
      });
    }
    const inserted = await UgcCreatorAccount.insertMany(docs);
    // Attach enabled & paused policies to two verified IG accounts above index 520 (beyond old 500 cap)
    const eligibleBeyond500A = inserted[510]; // even index -> verified IG
    const eligibleBeyond500B = inserted[512];
    await UgcSyncPolicy.insertMany([
      { accountId: eligibleBeyond500A._id, creatorId: bulkCreator._id, platform: 'instagram', enabled: true, paused: false },
      { accountId: eligibleBeyond500B._id, creatorId: bulkCreator._id, platform: 'instagram', enabled: true, paused: true },
    ]);
    // Attach shared collaborative content to accounts beyond 500 -> should deduplicate to +1 unique collected post
    const lateExecId = new mongoose.Types.ObjectId();
    const lateContent = await UgcContent.create({
      platform: 'instagram',
      platformContentId: 'bulk-collab-post-1',
      contentType: 'post',
      contentTypeAvailability: 'present',
      shortsClassification: metric('unsupported'),
      title: metric('unsupported'),
      caption: metric('present', 'Collab beyond 500'),
      description: metric('unsupported'),
      permalink: metric('present', 'https://www.instagram.com/p/bulk-collab-post-1/'),
      publishedAt: new Date('2026-06-05T00:00:00.000Z'),
      publishedAtAvailability: 'present',
      durationSeconds: metric('unsupported'),
      firstDiscoveredAt: new Date('2026-06-05T00:00:00.000Z'),
      lastObservedAt: new Date('2026-06-05T00:00:00.000Z'),
      provider: 'instagram',
      firstSourceExecutionId: lateExecId,
      lastSourceExecutionId: lateExecId,
      fieldAvailability: {},
    });
    await UgcContentAssociation.insertMany([
      {
        accountId: eligibleBeyond500A._id,
        creatorId: bulkCreator._id,
        contentId: lateContent._id,
        platform: 'instagram',
        trackedPlatformAccountId: eligibleBeyond500A.platformAccountId,
        relationship: 'owned',
        collaboratorOwned: false,
        relationshipEvidence: 'owner_id_matches_tracked_account',
        publishedAt: lateContent.publishedAt,
        firstObservedAt: lateContent.firstDiscoveredAt,
        lastObservedAt: lateContent.lastObservedAt,
        firstSourceExecutionId: lateExecId,
        lastSourceExecutionId: lateExecId,
      },
      {
        accountId: eligibleBeyond500B._id,
        creatorId: bulkCreator._id,
        contentId: lateContent._id,
        platform: 'instagram',
        trackedPlatformAccountId: eligibleBeyond500B.platformAccountId,
        relationship: 'collaborator',
        collaboratorOwned: true,
        relationshipEvidence: 'collaborator_tag',
        publishedAt: lateContent.publishedAt,
        firstObservedAt: lateContent.firstDiscoveredAt,
        lastObservedAt: lateContent.lastObservedAt,
        firstSourceExecutionId: lateExecId,
        lastSourceExecutionId: lateExecId,
      },
    ]);

    const afterRes = await request('/api/admin/ugc/analytics/overview', { token: tokenFor(granted) });
    assert.equal(afterRes.status, 200);
    const { overview } = afterRes.body;

    // Exact deltas: +560 total (+540 IG, +20 YT); verified = 270 IG + 20 YT = +290; pending = +270
    assert.equal(overview.totalRegisteredAccounts, baseline.totalRegisteredAccounts + 560);
    assert.equal(overview.instagramAccounts, baseline.instagramAccounts + 540);
    assert.equal(overview.youtubeAccounts, baseline.youtubeAccounts + 20);
    assert.equal(overview.verifiedAccounts, baseline.verifiedAccounts + 290);
    assert.equal(overview.pendingVerificationAccounts, baseline.pendingVerificationAccounts + 270);
    assert.equal(overview.collectedContent, baseline.collectedContent + 1);
    assert.equal(overview.collectedByPlatform.instagram, baseline.collectedByPlatform.instagram + 1);
    assert.equal(overview.collectedByPlatform.youtube, baseline.collectedByPlatform.youtube);
    // Automatic tracking eligible = +270 verified IG (1 enabled, 1 paused, 268 disabled without policy)
    assert.equal(overview.automaticTracking.eligible, baseline.automaticTracking.eligible + 270);
    assert.equal(overview.automaticTracking.enabled, baseline.automaticTracking.enabled + 1);
    assert.equal(overview.automaticTracking.paused, baseline.automaticTracking.paused + 1);
    assert.equal(overview.automaticTracking.disabled, baseline.automaticTracking.disabled + 268);
    assert.equal(overview.coverage.truncated, false);
  });
});
