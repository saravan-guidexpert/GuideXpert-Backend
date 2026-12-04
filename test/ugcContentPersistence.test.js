'use strict';

const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');
const UgcCreator = require('../models/UgcCreator');
const UgcCreatorAccount = require('../models/UgcCreatorAccount');
const UgcProviderExecution = require('../models/UgcProviderExecution');
const UgcContent = require('../models/UgcContent');
const UgcContentAssociation = require('../models/UgcContentAssociation');
const UgcAccountMetricSnapshot = require('../models/UgcAccountMetricSnapshot');
const UgcContentMetricSnapshot = require('../models/UgcContentMetricSnapshot');
const UgcBudgetDay = require('../models/UgcBudgetDay');
const { presentInstagramItem } = require('../services/ugc/normalizers/instagram');
const { presentChannel, presentVideos } = require('../services/ugc/normalizers/youtube');
const { persistAccountMetrics, persistContentItem, persistNormalizedResult } = require('../services/ugc/persistence/ingest');
const { reviseSettledCharge } = require('../services/ugc/execution/budget');
const { assertCliAllowed } = require('../scripts/ensureUgcCreatorIndexes');
const { ensureUgcContentIndexes, INDEXES } = require('../scripts/ensureUgcContentIndexes');

const OBSERVED = '2026-11-30T16:13:45.000Z';
const INSTAGRAM_ID = '44314487500';

describe('UGC content and metric persistence', { timeout: 180000, concurrency: 1 }, () => {
  let mongo;
  let adminId;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_content_persistence' });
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
      UgcProviderExecution.deleteMany({}),
      UgcContent.deleteMany({}),
      UgcContentAssociation.deleteMany({}),
      UgcAccountMetricSnapshot.deleteMany({}),
      UgcContentMetricSnapshot.deleteMany({}),
      UgcBudgetDay.deleteMany({}),
    ]);
  });

  async function verifiedAccount(platform, platformAccountId, key) {
    const creator = await UgcCreator.create({
      displayName: key,
      createdBy: adminId,
      updatedBy: adminId,
    });
    const canonicalProfileUrl = platform === 'instagram'
      ? `https://www.instagram.com/${key}/`
      : `https://www.youtube.com/channel/${platformAccountId}`;
    return UgcCreatorAccount.create({
      creatorId: creator._id,
      platform,
      platformAccountId,
      canonicalProfileUrl,
      normalizedAccountKey: `${platform}:id:${key}`,
      identityStatus: 'verified',
      createdBy: adminId,
      updatedBy: adminId,
    });
  }

  async function succeeded(account, operation, extra = {}) {
    return UgcProviderExecution.create({
      creatorId: account.creatorId,
      accountId: account._id,
      platform: account.platform,
      provider: account.platform === 'instagram' ? 'instagram-data-api/instagram-scraper' : 'youtube-data-api-v3',
      operation,
      idempotencyKey: extra.key || new mongoose.Types.ObjectId().toString(),
      status: extra.status || 'succeeded',
      estimatedUsd: extra.estimatedUsd == null ? 0.001 : extra.estimatedUsd,
      reservedUsd: extra.reservedUsd == null ? 0 : extra.reservedUsd,
      actualUsd: Object.prototype.hasOwnProperty.call(extra, 'actualUsd') ? extra.actualUsd : null,
      maxApprovedUsd: extra.maxApprovedUsd == null ? 0.1 : extra.maxApprovedUsd,
      chargeState: extra.chargeState || 'unknown',
      budgetStatus: extra.budgetStatus || 'none',
      estimatedQuotaUnits: 0,
      request: { profileUrl: account.canonicalProfileUrl, trackedAccountId: account.platformAccountId },
      createdBy: adminId,
      updatedBy: adminId,
    });
  }

  async function instagramProfile() {
    return (await presentInstagramItem({
      id: INSTAGRAM_ID,
      username: '___venkat.__.32',
      fullName: 'ᴠᴇɴᴋᴀᴛ :⁠^⁠)',
      followers: 645,
      following: 397,
      posts: 10,
      biography: 'astrophile....',
      private: false,
      verified: false,
    }, 'instagram-data-api/instagram-scraper', OBSERVED, { runId: 'profile-run' })).profile;
  }

  async function instagramContent(raw) {
    const presented = await presentInstagramItem(raw, 'instagram-data-api/instagram-scraper', OBSERVED, { runId: 'content-run' });
    assert.equal(presented.ok, true);
    return presented.content;
  }

  test('persists sanitized Instagram profile and content without duplicating a replay', async () => {
    const account = await verifiedAccount('instagram', INSTAGRAM_ID, 'venkat');
    const profileExecution = await succeeded(account, 'instagram_profile');
    const contentExecution = await succeeded(account, 'instagram_content');
    const profile = await instagramProfile();
    const carousel = await instagramContent({
      id: '3941108712640382891',
      type: 'Sidecar',
      ownerId: INSTAGRAM_ID,
      ownerUsername: '___venkat.__.32',
      url: 'https://www.instagram.com/p/DaxoX5GIIer/?igsh=secret',
      timestamp: '2026-07-14T13:46:31.000Z',
      likes: 89,
      comments: 2,
    });
    const first = await persistNormalizedResult({
      accountId: account._id,
      sourceExecutionId: profileExecution._id,
      observedAt: OBSERVED,
      profile,
    });
    const content = await persistNormalizedResult({
      accountId: account._id,
      sourceExecutionId: contentExecution._id,
      observedAt: OBSERVED,
      content: [carousel, carousel],
    });
    const replay = await persistContentItem({
      accountId: account._id,
      sourceExecutionId: contentExecution._id,
      observedAt: OBSERVED,
      content: carousel,
    });
    assert.equal(first.ok, true);
    assert.equal(first.accountSnapshot.created, true);
    assert.equal(first.accountSnapshot.snapshot.followerCount.value, 645);
    assert.equal(first.accountSnapshot.snapshot.followerCount.availability, 'present');
    assert.equal(first.accountSnapshot.snapshot.followingCount.value, 397);
    assert.equal(first.accountSnapshot.snapshot.contentCount.value, 10);
    assert.equal(first.accountSnapshot.snapshot.subscriberCount.availability, 'unsupported');
    assert.equal(first.accountSnapshot.snapshot.totalViews.availability, 'unsupported');
    assert.equal(first.accountSnapshot.snapshot.observedAt.toISOString(), OBSERVED);
    assert.equal(content.ok, true);
    assert.equal(content.contentResults[0].association.relationship, 'owned');
    assert.equal(content.contentResults[0].association.collaboratorOwned, false);
    assert.equal(content.contentResults[1].replayed, true);
    assert.equal(replay.replayed, true);
    assert.equal(await UgcContent.countDocuments(), 1);
    assert.equal(await UgcContentMetricSnapshot.countDocuments(), 1);
    const stored = await UgcContent.findOne().lean();
    assert.equal(stored.platformContentId, '3941108712640382891');
    assert.equal(stored.contentType, 'carousel');
    assert.equal(stored.caption.availability, 'missing');
    assert.equal(stored.permalink.value, 'https://www.instagram.com/p/DaxoX5GIIer/');
    assert.equal(stored.permalinkSource, 'provider');
    assert.equal(stored.publishedAt.toISOString(), '2026-07-14T13:46:31.000Z');
    assert.equal(stored.firstDiscoveredAt.toISOString(), OBSERVED);
    assert.equal(stored.schemaVersion, 1);
    const snapshot = await UgcContentMetricSnapshot.findOne().lean();
    assert.equal(snapshot.likeCount.value, 89);
    assert.equal(snapshot.commentCount.value, 2);
    assert.equal(snapshot.viewCount.availability, 'missing');
    assert.equal(snapshot.viewCount.value, null);
    assert.equal(snapshot.playCount.availability, 'missing');
    assert.equal(snapshot.saveCount.availability, 'unsupported');
    const unchanged = await UgcCreatorAccount.findById(account._id).lean();
    assert.equal(unchanged.platformAccountId, INSTAGRAM_ID);
    assert.equal(unchanged.syncStatus, 'never_synced');
  });

  test('keeps an earlier account snapshot when a later observation omits a metric', async () => {
    const account = await verifiedAccount('instagram', INSTAGRAM_ID, 'history');
    const firstExecution = await succeeded(account, 'instagram_profile', { key: 'profile-a' });
    const secondExecution = await succeeded(account, 'instagram_profile', { key: 'profile-b' });
    await persistAccountMetrics({
      accountId: account._id,
      sourceExecutionId: firstExecution._id,
      observedAt: '2026-11-30T16:00:00.000Z',
      profile: await instagramProfile(),
    });
    const sparse = (await presentInstagramItem({
      id: INSTAGRAM_ID,
      username: '___venkat.__.32',
      biography: 'astrophile....',
    }, 'instagram-data-api/instagram-scraper', '2026-12-01T00:00:00.000Z', { runId: 'sparse' })).profile;
    const second = await persistAccountMetrics({
      accountId: account._id,
      sourceExecutionId: secondExecution._id,
      observedAt: '2026-12-01T00:00:00.000Z',
      profile: sparse,
    });
    const snapshots = await UgcAccountMetricSnapshot.find().sort({ observedAt: 1 }).lean();
    assert.equal(snapshots.length, 2);
    assert.equal(snapshots[0].followerCount.value, 645);
    assert.equal(snapshots[0].followerCount.availability, 'present');
    assert.equal(snapshots[1].followerCount.value, null);
    assert.equal(snapshots[1].followerCount.availability, 'missing');
    assert.equal(second.created, true);
  });

  test('stores a collaborator association without copying the content or its owner', async () => {
    const owner = await verifiedAccount('instagram', INSTAGRAM_ID, 'owner');
    const other = await verifiedAccount('instagram', '111', 'other');
    const ownerExecution = await succeeded(owner, 'instagram_content', { key: 'owner-content' });
    const otherExecution = await succeeded(other, 'instagram_content', { key: 'other-content' });
    const reel = await instagramContent({
      id: '3930219418973018757',
      type: 'Video',
      productType: 'clips',
      ownerId: '999',
      ownerUsername: 'collaborator',
      url: 'https://www.instagram.com/reel/example/',
      timestamp: '2026-06-29T13:18:34.000Z',
      likes: 432,
      comments: 10,
      videoViewCount: 14879,
      caption: 'Besties beyond the office',
    });
    const ownedAttempt = await persistContentItem({
      accountId: owner._id,
      sourceExecutionId: ownerExecution._id,
      observedAt: OBSERVED,
      content: reel,
    });
    const appeared = await persistContentItem({
      accountId: other._id,
      sourceExecutionId: otherExecution._id,
      observedAt: '2026-12-01T00:00:00.000Z',
      content: reel,
    });
    assert.equal(ownedAttempt.association.relationship, 'collaborator');
    assert.equal(ownedAttempt.association.collaboratorOwned, true);
    assert.equal(appeared.association.relationship, 'collaborator');
    assert.equal(await UgcContent.countDocuments(), 1);
    const content = await UgcContent.findOne().lean();
    assert.equal(content.ownerPlatformAccountId, '999');
    assert.equal(content.contentType, 'reel');
    assert.equal(ownedAttempt.snapshot.viewCount.value, 14879);
    assert.equal(ownedAttempt.snapshot.playCount.availability, 'missing');
    assert.notEqual(ownedAttempt.snapshot.viewCount.value, ownedAttempt.snapshot.likeCount.value);
    const conflict = await instagramContent({
      id: '3930219418973018757',
      type: 'Video',
      productType: 'clips',
      ownerId: INSTAGRAM_ID,
      timestamp: '2026-06-29T13:18:34.000Z',
    });
    const rejected = await persistContentItem({
      accountId: owner._id,
      sourceExecutionId: ownerExecution._id,
      observedAt: OBSERVED,
      content: conflict,
    });
    assert.equal(rejected.code, 'identity_conflict');
    assert.equal((await UgcContent.findOne().lean()).ownerPlatformAccountId, '999');
  });

  test('keeps a lower later count and an actual zero distinct from a missing count', async () => {
    const account = await verifiedAccount('youtube', 'UCNApqoVYJbYSrni4YsbXzyQ', 'aditya');
    const firstExecution = await succeeded(account, 'youtube_metadata', { key: 'yt-a' });
    const secondExecution = await succeeded(account, 'youtube_metadata', { key: 'yt-b' });
    const channel = presentChannel({
      id: 'UCNApqoVYJbYSrni4YsbXzyQ',
      snippet: { title: 'Aditya Music', customUrl: '@adityamusic', description: 'Channel description' },
      statistics: { subscriberCount: '37100000', viewCount: '41486344812', videoCount: '34005', hiddenSubscriberCount: false },
    }, OBSERVED);
    const zeroComments = presentVideos([{
      id: 'pI9BrrQ5S2w',
      snippet: {
        channelId: 'UCNApqoVYJbYSrni4YsbXzyQ',
        title: 'Sample',
        description: 'Description',
        publishedAt: '2026-11-30T13:00:19.000Z',
      },
      contentDetails: { duration: 'PT36S' },
      statistics: { viewCount: '2540', commentCount: '0' },
    }], OBSERVED).videos[0];
    const profile = await persistAccountMetrics({
      accountId: account._id,
      sourceExecutionId: firstExecution._id,
      observedAt: OBSERVED,
      profile: channel,
    });
    const first = await persistContentItem({
      accountId: account._id,
      sourceExecutionId: firstExecution._id,
      observedAt: OBSERVED,
      content: zeroComments,
    });
    const decreased = presentVideos([{
      id: 'pI9BrrQ5S2w',
      snippet: {
        channelId: 'UCNApqoVYJbYSrni4YsbXzyQ',
        title: 'Sample',
        description: 'Description',
        publishedAt: '2026-11-30T13:00:19.000Z',
      },
      contentDetails: { duration: 'PT36S' },
      statistics: { viewCount: '2500', likeCount: '72', commentCount: '0' },
    }], '2026-12-01T00:00:00.000Z').videos[0];
    const second = await persistContentItem({
      accountId: account._id,
      sourceExecutionId: secondExecution._id,
      observedAt: '2026-12-01T00:00:00.000Z',
      content: decreased,
    });
    assert.equal(profile.snapshot.subscriberCount.value, 37100000);
    assert.equal(profile.snapshot.subscriberCount.availability, 'present');
    assert.equal(profile.snapshot.totalViews.value, 41486344812);
    assert.equal(profile.snapshot.followerCount.availability, 'unsupported');
    assert.equal(first.content.contentType, 'video');
    assert.equal(first.content.shortsClassification.availability, 'unsupported');
    assert.equal(first.content.shortsClassification.value, null);
    assert.equal(first.content.durationSeconds.value, 36);
    assert.equal(first.content.permalink.value, 'https://www.youtube.com/watch?v=pI9BrrQ5S2w');
    assert.equal(first.snapshot.commentCount.availability, 'zero');
    assert.equal(first.snapshot.commentCount.value, 0);
    assert.equal(first.snapshot.likeCount.availability, 'missing');
    assert.equal(first.snapshot.likeCount.value, null);
    assert.equal(first.association.relationship, 'owned');
    const snapshots = await UgcContentMetricSnapshot.find().sort({ observedAt: 1 }).lean();
    assert.equal(snapshots.length, 2);
    assert.equal(snapshots[0].viewCount.value, 2540);
    assert.equal(snapshots[1].viewCount.value, 2500);
    assert.equal(snapshots[1].likeCount.value, 72);
    assert.equal(await UgcContent.countDocuments(), 1);
  });

  test('stores a hidden subscriber count without turning it into zero', async () => {
    const account = await verifiedAccount('youtube', 'UChidden0000000000000001', 'hidden');
    const execution = await succeeded(account, 'youtube_channel');
    const channel = presentChannel({
      id: 'UChidden0000000000000001',
      snippet: { title: 'Hidden', customUrl: '@hidden' },
      statistics: { hiddenSubscriberCount: true, viewCount: '10', videoCount: '1' },
    }, OBSERVED);
    const saved = await persistAccountMetrics({
      accountId: account._id,
      sourceExecutionId: execution._id,
      observedAt: OBSERVED,
      profile: channel,
    });
    assert.equal(saved.snapshot.subscriberCount.availability, 'hidden');
    assert.equal(saved.snapshot.subscriberCount.value, null);
  });

  test('rejects a mismatched identity, an unverified account, and a failed execution', async () => {
    const account = await verifiedAccount('instagram', INSTAGRAM_ID, 'locked');
    const execution = await succeeded(account, 'instagram_profile');
    const mismatched = await instagramProfile();
    mismatched.platformAccountId = { value: 'other', availability: 'present' };
    const rejected = await persistAccountMetrics({
      accountId: account._id,
      sourceExecutionId: execution._id,
      observedAt: OBSERVED,
      profile: mismatched,
    });
    assert.equal(rejected.code, 'identity_mismatch');
    const pending = await UgcCreatorAccount.findByIdAndUpdate(account._id, { identityStatus: 'pending_verification', platformAccountId: null }, { new: true });
    const unverified = await persistAccountMetrics({
      accountId: pending._id,
      sourceExecutionId: execution._id,
      observedAt: OBSERVED,
      profile: await instagramProfile(),
    });
    assert.equal(unverified.code, 'identity_unverified');
    await UgcCreatorAccount.updateOne({ _id: account._id }, { identityStatus: 'verified', platformAccountId: INSTAGRAM_ID });
    const failed = await succeeded(account, 'instagram_profile', { key: 'failed', status: 'failed' });
    const blocked = await persistAccountMetrics({
      accountId: account._id,
      sourceExecutionId: failed._id,
      observedAt: OBSERVED,
      profile: await instagramProfile(),
    });
    assert.equal(blocked.code, 'execution_not_succeeded');
    assert.equal(await UgcAccountMetricSnapshot.countDocuments(), 0);
  });

  test('an interrupted write resumes on replay without a second content row', async () => {
    const account = await verifiedAccount('instagram', INSTAGRAM_ID, 'resume');
    const execution = await succeeded(account, 'instagram_content');
    const carousel = await instagramContent({
      id: '3884461590116686563',
      type: 'Sidecar',
      ownerId: INSTAGRAM_ID,
      timestamp: '2026-04-27T09:58:48.000Z',
      likes: 117,
      comments: 2,
    });
    await assert.rejects(
      () => persistContentItem({
        accountId: account._id,
        sourceExecutionId: execution._id,
        observedAt: OBSERVED,
        content: carousel,
        interruptAfter: 'content',
      }),
      (err) => err.code === 'interrupted'
    );
    assert.equal(await UgcContent.countDocuments(), 1);
    assert.equal(await UgcContentAssociation.countDocuments(), 0);
    assert.equal(await UgcContentMetricSnapshot.countDocuments(), 0);
    const resumed = await persistContentItem({
      accountId: account._id,
      sourceExecutionId: execution._id,
      observedAt: OBSERVED,
      content: carousel,
    });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.created, true);
    assert.equal(await UgcContent.countDocuments(), 1);
    assert.equal(await UgcContentAssociation.countDocuments(), 1);
    assert.equal(await UgcContentMetricSnapshot.countDocuments(), 1);
  });

  test('concurrent ingestion of one execution stores one snapshot', async () => {
    const account = await verifiedAccount('instagram', INSTAGRAM_ID, 'concurrent');
    const execution = await succeeded(account, 'instagram_content');
    const carousel = await instagramContent({
      id: '3852770523017738323',
      type: 'Sidecar',
      ownerId: INSTAGRAM_ID,
      timestamp: '2026-03-14T16:34:18.000Z',
      likes: 120,
      comments: 7,
      caption: '…',
    });
    const results = await Promise.all([
      persistContentItem({ accountId: account._id, sourceExecutionId: execution._id, observedAt: OBSERVED, content: carousel }),
      persistContentItem({ accountId: account._id, sourceExecutionId: execution._id, observedAt: OBSERVED, content: carousel }),
    ]);
    assert.equal(results.every((result) => result.ok), true);
    assert.equal(await UgcContent.countDocuments(), 1);
    assert.equal(await UgcContentMetricSnapshot.countDocuments(), 1);
    assert.equal((await UgcContent.findOne().lean()).caption.value, '…');
  });

  test('an older observation does not replace a newer caption', async () => {
    const account = await verifiedAccount('instagram', INSTAGRAM_ID, 'order');
    const laterExecution = await succeeded(account, 'instagram_content', { key: 'later' });
    const earlierExecution = await succeeded(account, 'instagram_content', { key: 'earlier' });
    const later = await instagramContent({
      id: '100',
      type: 'Image',
      ownerId: INSTAGRAM_ID,
      timestamp: '2026-01-01T00:00:00.000Z',
      caption: 'newer caption',
      likes: 5,
    });
    const earlier = await instagramContent({
      id: '100',
      type: 'Image',
      ownerId: INSTAGRAM_ID,
      timestamp: '2026-01-01T00:00:00.000Z',
      caption: 'older caption',
      likes: 4,
    });
    await persistContentItem({
      accountId: account._id,
      sourceExecutionId: laterExecution._id,
      observedAt: '2026-12-02T00:00:00.000Z',
      content: later,
    });
    await persistContentItem({
      accountId: account._id,
      sourceExecutionId: earlierExecution._id,
      observedAt: '2026-11-01T00:00:00.000Z',
      content: earlier,
    });
    const content = await UgcContent.findOne().lean();
    assert.equal(content.caption.value, 'newer caption');
    assert.equal(content.contentType, 'image');
    assert.equal(content.firstDiscoveredAt.toISOString(), '2026-11-01T00:00:00.000Z');
    assert.equal(content.lastObservedAt.toISOString(), '2026-12-02T00:00:00.000Z');
    assert.equal(await UgcContentMetricSnapshot.countDocuments(), 2);
  });

  test('persistence does not follow a charge revision or settle an unresolved reservation', async () => {
    const account = await verifiedAccount('instagram', INSTAGRAM_ID, 'charge');
    const execution = await succeeded(account, 'instagram_content', {
      key: 'charge-content',
      actualUsd: 0.0005,
      chargeState: 'known',
      budgetStatus: 'settled',
      reservedUsd: 0.1,
      maxApprovedUsd: 0.1,
    });
    const unresolved = await succeeded(account, 'instagram_profile', {
      key: 'unresolved-profile',
      status: 'failed',
      actualUsd: null,
      chargeState: 'unknown',
      budgetStatus: 'unsettled',
      reservedUsd: 0.5,
    });
    await UgcBudgetDay.create({
      dayKey: '2026-12-03',
      provider: 'instagram-data-api/instagram-scraper',
      limitUsd: 1,
      limitQuota: 0,
      reservedUsd: 0.5,
      settledUsd: 0.0005,
      executionIds: [execution._id],
      settledExecutionIds: [execution._id],
      unsettledExecutionIds: [unresolved._id],
      spendingRestricted: false,
    });
    const carousel = await instagramContent({
      id: '200',
      type: 'Sidecar',
      ownerId: INSTAGRAM_ID,
      timestamp: '2026-02-02T00:00:00.000Z',
      likes: 1,
      comments: 0,
    });
    await persistContentItem({
      accountId: account._id,
      sourceExecutionId: execution._id,
      observedAt: OBSERVED,
      content: carousel,
    });
    const revised = await reviseSettledCharge({
      allowLegacy: true,
      dayKey: '2026-12-03',
      provider: 'instagram-data-api/instagram-scraper',
      executionId: execution._id,
      previousActualUsd: 0.0005,
      revisedActualUsd: 0.001193,
      maxApprovedUsd: 0.1,
    });
    const replay = await persistContentItem({
      accountId: account._id,
      sourceExecutionId: execution._id,
      observedAt: OBSERVED,
      content: carousel,
    });
    const again = await reviseSettledCharge({
      allowLegacy: true,
      dayKey: '2026-12-03',
      provider: 'instagram-data-api/instagram-scraper',
      executionId: execution._id,
      previousActualUsd: 0.0005,
      revisedActualUsd: 0.001193,
      maxApprovedUsd: 0.1,
    });
    assert.equal(revised.ok, true);
    assert.equal(replay.replayed, true);
    assert.equal(again.ok, false);
    assert.equal(again.code, 'charge_mismatch');
    assert.equal(await UgcContentMetricSnapshot.countDocuments(), 1);
    const storedUnresolved = await UgcProviderExecution.findById(unresolved._id).lean();
    assert.equal(storedUnresolved.actualUsd, null);
    assert.equal(storedUnresolved.chargeState, 'unknown');
    assert.equal(storedUnresolved.budgetStatus, 'unsettled');
    const day = await UgcBudgetDay.findOne({ dayKey: '2026-12-03' }).lean();
    assert.equal(day.reservedUsd, 0.5);
    assert.ok(Math.abs(day.settledUsd - 0.001193) < 1e-9);
  });

  test('content indexes are created locally and a remote URI is refused', async () => {
    await ensureUgcContentIndexes(mongoose.connection.db);
    const again = await ensureUgcContentIndexes(mongoose.connection.db);
    assert.equal(again.created.length, 0);
    for (const spec of INDEXES) {
      const names = (await mongoose.connection.collection(spec.collection).indexes()).map((index) => index.name);
      assert.equal(names.includes(spec.name), true, spec.name);
    }
    await assert.rejects(
      async () => {
        assertCliAllowed({ UGC_INDEX_APPLY: '1', MONGODB_URI: 'mongodb+srv://example.mongodb.net/ugc' }, ['--database', 'ugc']);
      },
      { code: 'remote_refused' }
    );
  });
});
