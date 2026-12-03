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
const UgcIngestion = require('../models/UgcIngestion');
const UgcBudgetDay = require('../models/UgcBudgetDay');
const { presentInstagramItem } = require('../services/ugc/normalizers/instagram');
const { presentChannel, presentVideos } = require('../services/ugc/normalizers/youtube');
const { ingestExecution, ingestExecutions } = require('../services/ugc/ingestion/orchestrator');
const { fingerprintResult } = require('../services/ugc/ingestion/fingerprint');
const { assertIngestionTarget } = require('../services/ugc/ingestion/target');

const OBSERVED = '2026-11-30T16:13:51.872Z';
const INSTAGRAM_ID = '44314487500';

describe('UGC content ingestion', { timeout: 180000, concurrency: 1 }, () => {
  let mongo;
  let adminId;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_ingestion_test' });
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
      UgcIngestion.deleteMany({}),
      UgcBudgetDay.deleteMany({}),
    ]);
  });

  async function verifiedAccount(platform, platformAccountId, key, extra = {}) {
    const creator = await UgcCreator.create({
      displayName: key,
      status: extra.creatorStatus || 'active',
      createdBy: adminId,
      updatedBy: adminId,
    });
    return UgcCreatorAccount.create({
      creatorId: creator._id,
      platform,
      platformAccountId,
      canonicalProfileUrl: platform === 'instagram'
        ? `https://www.instagram.com/${key}/`
        : `https://www.youtube.com/channel/${platformAccountId}`,
      normalizedAccountKey: `${platform}:id:${key}`,
      identityStatus: extra.identityStatus || 'verified',
      status: extra.accountStatus || 'active',
      createdBy: adminId,
      updatedBy: adminId,
    });
  }

  async function execution(account, operation, result, extra = {}) {
    return UgcProviderExecution.create({
      creatorId: account.creatorId,
      accountId: account._id,
      platform: account.platform,
      provider: account.platform === 'instagram' ? 'instagram-data-api/instagram-scraper' : 'youtube-data-api-v3',
      operation,
      idempotencyKey: extra.key || new mongoose.Types.ObjectId().toString(),
      status: extra.status || 'succeeded',
      estimatedUsd: 0,
      maxApprovedUsd: 0,
      estimatedQuotaUnits: 0,
      actualUsd: Object.prototype.hasOwnProperty.call(extra, 'actualUsd') ? extra.actualUsd : null,
      chargeState: extra.chargeState || 'unknown',
      budgetStatus: extra.budgetStatus || 'none',
      reservedUsd: extra.reservedUsd || 0,
      request: { profileUrl: account.canonicalProfileUrl, trackedAccountId: account.platformAccountId },
      result,
      createdBy: adminId,
      updatedBy: adminId,
    });
  }

  async function profile(overrides = {}) {
    const presented = await presentInstagramItem({
      id: INSTAGRAM_ID,
      username: '___venkat.__.32',
      fullName: 'ᴠᴇɴᴋᴀᴛ :⁠^⁠)',
      followers: 645,
      following: 397,
      posts: 10,
      biography: 'astrophile....',
      ...overrides,
    }, 'instagram-data-api/instagram-scraper', OBSERVED, { runId: 'stored-profile' });
    return presented.profile;
  }

  async function content(raw, retrievedAt = '2026-11-30T16:14:07.038Z') {
    const presented = await presentInstagramItem({
      ownerId: INSTAGRAM_ID,
      timestamp: '2026-07-14T13:46:31.000Z',
      likes: 89,
      comments: 2,
      ...raw,
    }, 'instagram-data-api/instagram-scraper', retrievedAt, { runId: 'stored-content' });
    assert.equal(presented.ok, true);
    return presented.content;
  }

  test('ingests an Instagram profile from the stored result and preserves its observation time', async () => {
    const account = await verifiedAccount('instagram', INSTAGRAM_ID, 'profile');
    const stored = await execution(account, 'instagram_profile', { profile: await profile() });
    const fingerprint = fingerprintResult(stored.result);
    const saved = await ingestExecution(stored._id, { clock: () => new Date('2027-01-01T00:00:00.000Z') });
    const again = await ingestExecution(stored._id);
    const snapshot = await UgcAccountMetricSnapshot.findOne().lean();
    const after = await UgcProviderExecution.findById(stored._id).lean();
    assert.equal(saved.ok, true);
    assert.equal(saved.status, 'completed');
    assert.equal(again.replayed, true);
    assert.equal(await UgcAccountMetricSnapshot.countDocuments(), 1);
    assert.equal(snapshot.followerCount.value, 645);
    assert.equal(snapshot.followingCount.value, 397);
    assert.equal(snapshot.contentCount.value, 10);
    assert.equal(snapshot.biography.value, 'astrophile....');
    assert.equal(snapshot.observedAt.toISOString(), OBSERVED);
    assert.equal(after.status, 'succeeded');
    assert.equal(fingerprintResult(after.result), fingerprint);
  });

  test('ingests Instagram content, including a collaborator owner, without a second snapshot on replay', async () => {
    const account = await verifiedAccount('instagram', INSTAGRAM_ID, 'content');
    const items = [
      await content({ id: '3941108712640382891', type: 'Sidecar' }),
      await content({
        id: '3930219418973018757',
        type: 'Video',
        productType: 'clips',
        ownerId: '80086680755',
        caption: 'Besties beyond the office',
        likes: 432,
        comments: 10,
        videoViewCount: 14879,
        durationSec: 29.133,
        timestamp: '2026-06-29T13:18:34.000Z',
      }),
    ];
    items[1].collaboratorOwned = true;
    const stored = await execution(account, 'instagram_content', { content: items });
    const saved = await ingestExecution(stored._id);
    await ingestExecution(stored._id);
    const associations = await UgcContentAssociation.find().lean();
    const collaborator = associations.find((row) => row.collaboratorOwned === true);
    assert.equal(saved.ok, true);
    assert.equal(await UgcContent.countDocuments(), 2);
    assert.equal(await UgcContentMetricSnapshot.countDocuments(), 2);
    assert.equal(collaborator.relationship, 'collaborator');
    assert.equal(collaborator.relationshipEvidence, 'owner_id_differs_from_tracked_account');
    const reel = await UgcContent.findOne({ platformContentId: '3930219418973018757' }).lean();
    assert.equal(reel.ownerPlatformAccountId, '80086680755');
    assert.equal(reel.durationSeconds.value, 29.133);
    const owned = associations.find((row) => row.collaboratorOwned === false);
    assert.equal(owned.relationshipEvidence, 'owner_id_matches_tracked_account');
  });

  test('ingests YouTube metadata with unsupported Shorts classification and a zero comment count', async () => {
    const channelId = 'UCNApqoVYJbYSrni4YsbXzyQ';
    const account = await verifiedAccount('youtube', channelId, 'aditya');
    const channel = presentChannel({
      id: channelId,
      snippet: { title: 'Aditya Music', customUrl: '@adityamusic', description: 'Channel description' },
      statistics: { subscriberCount: '37100000', viewCount: '41486344812', videoCount: '34005', hiddenSubscriberCount: false },
    }, '2026-11-30T15:55:44.919Z');
    const videos = presentVideos([{
      id: 'pI9BrrQ5S2w',
      snippet: {
        channelId,
        title: 'Sample',
        description: 'Description',
        publishedAt: '2026-11-30T13:00:19.000Z',
      },
      contentDetails: { duration: 'PT36S' },
      statistics: { viewCount: '2540', likeCount: '72', commentCount: '0' },
    }], '2026-11-30T15:55:45.468Z').videos;
    const stored = await execution(account, 'youtube_metadata', { profile: channel, content: videos });
    const saved = await ingestExecution(stored._id, { clock: () => new Date('2027-01-01T00:00:00.000Z') });
    const accountSnapshot = await UgcAccountMetricSnapshot.findOne().lean();
    const contentSnapshot = await UgcContentMetricSnapshot.findOne().lean();
    const contentRow = await UgcContent.findOne().lean();
    assert.equal(saved.ok, true);
    assert.equal(accountSnapshot.subscriberCount.value, 37100000);
    assert.equal(accountSnapshot.totalViews.value, 41486344812);
    assert.equal(accountSnapshot.observedAt.toISOString(), '2026-11-30T15:55:44.919Z');
    assert.equal(contentRow.contentType, 'video');
    assert.equal(contentRow.shortsClassification.availability, 'unsupported');
    assert.equal(contentRow.durationSeconds.value, 36);
    assert.equal(contentSnapshot.commentCount.availability, 'zero');
    assert.equal(contentSnapshot.commentCount.value, 0);
    assert.equal(contentSnapshot.observedAt.toISOString(), '2026-11-30T15:55:45.468Z');
  });

  test('a partial item failure stays partial and a replay does not duplicate the saved item', async () => {
    const account = await verifiedAccount('instagram', INSTAGRAM_ID, 'partial');
    const bad = await content({ id: '200', type: 'Sidecar' });
    bad.viewsAreNotPlays = false;
    const stored = await execution(account, 'instagram_content', {
      content: [await content({ id: '100', type: 'Image', likes: 5 }), bad],
    });
    const saved = await ingestExecution(stored._id);
    const again = await ingestExecution(stored._id);
    assert.equal(saved.ok, false);
    assert.equal(saved.status, 'partially_completed');
    assert.equal(again.status, 'partially_completed');
    assert.equal(await UgcContent.countDocuments(), 1);
    assert.equal(await UgcContentMetricSnapshot.countDocuments(), 1);
    assert.equal((await UgcProviderExecution.findById(stored._id).lean()).status, 'succeeded');
  });

  test('rejects a failed execution, an identity mismatch, and an archived creator', async () => {
    const account = await verifiedAccount('instagram', INSTAGRAM_ID, 'reject');
    const failed = await execution(account, 'instagram_profile', { profile: await profile() }, { status: 'failed', key: 'failed' });
    const rejected = await ingestExecution(failed._id);
    assert.equal(rejected.code, 'execution_not_succeeded');
    assert.equal((await UgcIngestion.findOne({ executionId: failed._id }).lean()).status, 'skipped');
    const mismatched = await profile();
    mismatched.platformAccountId = { value: 'other', availability: 'present' };
    const mismatchExecution = await execution(account, 'instagram_profile', { profile: mismatched }, { key: 'mismatch' });
    const mismatch = await ingestExecution(mismatchExecution._id);
    assert.equal(mismatch.code, 'identity_mismatch');
    const archived = await verifiedAccount('instagram', '555', 'archived', { creatorStatus: 'archived' });
    const archivedExecution = await execution(archived, 'instagram_profile', { profile: { ...await profile(), platformAccountId: { value: '555', availability: 'present' } } });
    const archivedResult = await ingestExecution(archivedExecution._id);
    assert.equal(archivedResult.code, 'creator_archived');
    await UgcCreatorAccount.updateOne({ _id: account._id }, { status: 'archived' });
    const activeExecution = await execution(account, 'instagram_profile', { profile: await profile() }, { key: 'archived-account' });
    assert.equal((await ingestExecution(activeExecution._id)).code, 'account_unavailable');
    assert.equal(await UgcAccountMetricSnapshot.countDocuments(), 0);
    assert.equal((await ingestExecution(failed._id, { result: { profile: await profile() } })).code, 'client_result_rejected');
  });

  test('recovers interrupted ingestion without a second snapshot or a provider status change', async () => {
    const account = await verifiedAccount('instagram', INSTAGRAM_ID, 'recover');
    const stored = await execution(account, 'instagram_content', {
      content: [
        await content({ id: '301', type: 'Sidecar' }),
        await content({ id: '302', type: 'Image', timestamp: '2026-02-02T00:00:00.000Z', likes: 4 }),
      ],
    });
    const steps = ['content', 'association', 'snapshot', 'item', 'completion'];
    for (const step of steps) {
      await Promise.all([
        UgcContent.deleteMany({}),
        UgcContentAssociation.deleteMany({}),
        UgcContentMetricSnapshot.deleteMany({}),
        UgcIngestion.deleteMany({}),
      ]);
      await assert.rejects(
        () => ingestExecution(stored._id, { interruptAfter: step, leaseMs: 0 }),
        (err) => err.code === 'interrupted'
      );
      const recovered = await ingestExecution(stored._id, { leaseMs: 0 });
      assert.equal(recovered.ok, true, step);
      assert.equal(await UgcContent.countDocuments(), 2, step);
      assert.equal(await UgcContentMetricSnapshot.countDocuments(), 2, step);
      assert.equal((await UgcProviderExecution.findById(stored._id).lean()).status, 'succeeded');
      const replay = await ingestExecution(stored._id);
      assert.equal(replay.replayed, true);
      assert.equal(await UgcContentMetricSnapshot.countDocuments(), 2);
    }
  });

  test('a current lease blocks another worker and an expired lease can be recovered', async () => {
    const account = await verifiedAccount('instagram', INSTAGRAM_ID, 'race');
    const stored = await execution(account, 'instagram_profile', { profile: await profile() });
    await assert.rejects(
      () => ingestExecution(stored._id, { interruptAfter: 'completion', leaseMs: 60000, workerId: 'worker-a' }),
      (err) => err.code === 'interrupted'
    );
    const blocked = await ingestExecution(stored._id, { leaseMs: 60000, workerId: 'worker-b' });
    assert.equal(blocked.code, 'claim_rejected');
    await UgcIngestion.updateOne({ executionId: stored._id }, { $set: { claimExpiresAt: new Date('2020-01-01T00:00:00.000Z') } });
    const recovered = await ingestExecution(stored._id, { leaseMs: 60000, workerId: 'worker-b' });
    assert.equal(recovered.ok, true);
    assert.equal(await UgcIngestion.countDocuments(), 1);
    assert.equal(await UgcAccountMetricSnapshot.countDocuments(), 1);
    const replay = await ingestExecution(stored._id);
    assert.equal(replay.replayed, true);
    assert.equal(await UgcAccountMetricSnapshot.countDocuments(), 1);
  });

  test('a changed stored result is not ingested over a completed observation', async () => {
    const account = await verifiedAccount('instagram', INSTAGRAM_ID, 'frozen');
    const stored = await execution(account, 'instagram_profile', { profile: await profile() });
    await ingestExecution(stored._id);
    const snapshot = await UgcAccountMetricSnapshot.findOne().lean();
    stored.result.profile.followerCount = { value: 1, availability: 'present' };
    stored.markModified('result');
    await stored.save();
    const changed = await ingestExecution(stored._id);
    const after = await UgcAccountMetricSnapshot.findOne().lean();
    assert.equal(changed.code, 'result_changed');
    assert.equal(after.followerCount.value, snapshot.followerCount.value);
    assert.equal(after.observedAt.toISOString(), snapshot.observedAt.toISOString());
  });

  test('ingestion does not change an unresolved reservation or a known settled charge', async () => {
    const account = await verifiedAccount('instagram', INSTAGRAM_ID, 'ledger');
    const succeeded = await execution(account, 'instagram_profile', { profile: await profile() }, {
      key: 'settled-profile',
      actualUsd: 0.001193,
      chargeState: 'known',
      budgetStatus: 'settled',
    });
    const unresolved = await execution(account, 'instagram_content', null, {
      key: 'unresolved-content',
      status: 'failed',
      actualUsd: null,
      chargeState: 'unknown',
      budgetStatus: 'unsettled',
      reservedUsd: 0.4,
    });
    await UgcBudgetDay.create({
      dayKey: '2026-11-30',
      provider: 'instagram-data-api/instagram-scraper',
      limitUsd: 1,
      limitQuota: 0,
      reservedUsd: 0.5,
      settledUsd: 0.003233,
      executionIds: [succeeded._id, unresolved._id],
      settledExecutionIds: [succeeded._id],
      unsettledExecutionIds: [unresolved._id],
      spendingRestricted: false,
    });
    await ingestExecution(succeeded._id);
    const day = await UgcBudgetDay.findOne().lean();
    const failed = await UgcProviderExecution.findById(unresolved._id).lean();
    const settled = await UgcProviderExecution.findById(succeeded._id).lean();
    assert.equal(day.reservedUsd, 0.5);
    assert.equal(day.settledUsd, 0.003233);
    assert.equal(failed.actualUsd, null);
    assert.equal(failed.chargeState, 'unknown');
    assert.equal(failed.budgetStatus, 'unsettled');
    assert.equal(settled.actualUsd, 0.001193);
    assert.equal(settled.status, 'succeeded');
  });

  test('a missing metric stays missing and a batch limit leaves the next execution pending', async () => {
    const account = await verifiedAccount('instagram', INSTAGRAM_ID, 'sparse');
    const sparse = await profile();
    delete sparse.followerCount;
    const first = await execution(account, 'instagram_profile', { profile: { ...await profile(), followerCount: { value: null, availability: 'missing' } } }, { key: 'sparse-profile' });
    const second = await execution(account, 'instagram_content', { content: [await content({ id: '401', type: 'Image' })] }, { key: 'next-content' });
    await ingestExecution(first._id);
    const limited = await ingestExecutions([second._id, first._id], { limit: 1 });
    assert.equal((await UgcAccountMetricSnapshot.findOne().lean()).followerCount.availability, 'missing');
    assert.equal(limited.processed, 1);
    assert.equal(await UgcContent.countDocuments(), 1);
    assert.equal(sparse.followerCount, undefined);
  });

  test('the backfill command refuses the production application database and an execution outside the allow list', async () => {
    await assert.rejects(
      async () => assertIngestionTarget({ MONGODB_URI: 'mongodb+srv://example.mongodb.net/test' }, []),
      { code: 'production_database_refused' }
    );
    await assert.rejects(
      async () => assertIngestionTarget({ MONGODB_URI: 'mongodb://127.0.0.1:27018/ugc_validation' }, ['6b0d9c7f6485dc04190f76d1']),
      { code: 'execution_not_allowed' }
    );
    const allowed = assertIngestionTarget({ MONGODB_URI: 'mongodb+srv://example.mongodb.net/ugc_validation' }, []);
    assert.equal(allowed.dbName, 'ugc_validation');
  });
});
