'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
require('../config/mongooseSafety');
const Account = require('../models/UgcCreatorAccount');
const Creator = require('../models/UgcCreator');
const Content = require('../models/UgcContent');
const Link = require('../models/UgcContentAssociation');
const AccountSnapshot = require('../models/UgcAccountMetricSnapshot');
const VideoSnapshot = require('../models/UgcContentMetricSnapshot');
const Execution = require('../models/UgcProviderExecution');
const Attempt = require('../models/UgcClassificationAttempt');
const Run = require('../models/UgcRetentionRun');
const Settings = require('../models/UgcAutomationSettings');
const { runTransactionalRetentionFixture, runScheduledRetention, readRetentionImpact } = require('../services/ugc/policy/transactionalRetention');
const { PROJECT_ID, API_CLIENT, DERIVED_POLICY_VERSION } = require('../services/ugc/policy/capabilities');

const now = new Date('2026-12-08T00:00:00Z');
const old = new Date('2026-10-01T00:00:00Z');
const fresh = new Date('2026-12-07T00:00:00Z');
const oid = () => new mongoose.Types.ObjectId();
const missing = { value: null, availability: 'missing' };
const present = (value) => ({ value, availability: 'present' });

test('scheduled YouTube retention is transactional, scoped, resumable and approval-aware', { timeout: 120000 }, async (t) => {
  const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  t.after(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });
  await mongoose.connect(mongo.getUri(), { dbName: 'ugc_retention_worker_fixture' });
  await Run.createIndexes();
  const admin = oid();
  const creator = await Creator.create({ displayName: 'Fixture', createdBy: admin, updatedBy: admin });
  let sequence = 0;
  async function account(platform, overrides = {}) {
    const index = ++sequence;
    return Account.create({
      platform, creatorId: creator._id, handle: `fixture-${index}`,
      platformAccountId: `external-${index}`, canonicalProfileUrl: `https://www.${platform}.com/@fixture-${index}`,
      normalizedAccountKey: `${platform}:fixture:${index}`, identityStatus: 'verified',
      createdBy: admin, updatedBy: admin, ...overrides,
    });
  }
  async function video(account, stamp = old) {
    return Content.create({
      platform: account.platform, platformContentId: `video-${++sequence}`, ownerPlatformAccountId: account.platformAccountId,
      nativeMetadata: { tags: ['stored tag'], topics: ['Stored topic'], retrievedAt: stamp },
      title: present('Stored title'), description: present('Stored API description'), caption: missing, permalink: missing,
      contentType: 'video', contentTypeAvailability: 'present', shortsClassification: missing, durationSeconds: missing,
      publishedAtAvailability: 'missing', firstDiscoveredAt: stamp, lastObservedAt: stamp, provider: account.platform,
      firstSourceExecutionId: oid(), lastSourceExecutionId: oid(), fieldAvailability: { title: 'present' },
    });
  }
  async function link(video, account) {
    return Link.create({
      contentId: video._id, accountId: account._id, creatorId: account.creatorId, platform: account.platform,
      trackedPlatformAccountId: account.platformAccountId, relationship: 'owned', collaboratorOwned: false,
      firstObservedAt: old, lastObservedAt: old, firstSourceExecutionId: oid(), lastSourceExecutionId: oid(),
    });
  }
  const run = (options = {}) => runTransactionalRetentionFixture({ now, ...options });
  async function sweep(times = 8) {
    for (let index = 0; index < times; index += 1) assert.equal((await run()).ok, true);
  }

  await Settings.create({ key: 'global', youtubeApproval: {
    source: 'youtube_written_approval', evidenceRef: 'synthetic-only', approvedOn: '2026-09-15T00:00:00Z',
    projectId: PROJECT_ID, apiClient: API_CLIENT, policyVersion: DERIVED_POLICY_VERSION,
    derivedAnalytics: true, extendedRetention: true, useCases: ['historical_statistics'],
  } });
  assert.equal((await runScheduledRetention()).code, 'retention_production_gate_closed');
  const abandoned = await Run.create({
    runKey: 'abandoned-fixture', status: 'running', startedAt: old, leaseUntil: old,
    checkpoint: { phase: 0, cursors: {} },
  });
  assert.equal((await run({ maxItems: 0 })).ok, true);
  assert.equal((await Run.findById(abandoned._id).lean()).errorCode, 'cleanup_lease_expired');
  const channelId = 'UCbbbbbbbbbbbbbbbbbbbbbb';
  const uploadsId = 'UUbbbbbbbbbbbbbbbbbbbbbb';
  const paused = await account('youtube', { platformAccountId: channelId, onboardingStage: 'paused', youtubeProfileObservedAt: old,
    youtubeCollection: { autoSyncEnabled: false, completedAt: old, phase: 'complete', headVideoId: 'stale' },
    verification: { displayName: 'API-derived name' } });
  const archived = await account('youtube', { status: 'archived', onboardingStage: 'archived', youtubeProfileObservedAt: old });
  const activeRefresh = await account('youtube', { youtubeProfileObservedAt: fresh,
    youtubeCollection: { lease: 'refresh-in-flight', leaseUntil: new Date('2099-01-01') } });
  const deleting = await account('youtube', { deletionStatus: 'processing', youtubeProfileObservedAt: old });
  const instagram = await account('instagram');
  const expired = await video(paused);
  const refreshing = await video(activeRefresh);
  const racing = await video(paused);
  const deletionOwned = await video(deleting);
  const unclear = await video(archived);
  const igVideo = await video(instagram);
  await Promise.all([
    link(expired, paused), link(expired, archived), link(refreshing, activeRefresh),
    link(racing, paused), link(deletionOwned, deleting), link(unclear, archived), link(igVideo, instagram),
  ]);
  await Attempt.create({
    contentId: unclear._id, platform: 'youtube', platformContentId: unclear.platformContentId,
    idempotencyKey: `content:${unclear.id}`, evidenceFingerprint: 'fixture', taxonomyVersion: 'fixture',
    promptVersion: 'fixture', modelId: 'fixture', status: 'submission_unknown', ambiguous: true,
    submissionStarted: true, maxAttempts: 1,
  });
  const accountObservation = await AccountSnapshot.create({
    accountId: paused._id, creatorId: creator._id, platform: 'youtube', platformAccountId: paused.platformAccountId,
    provider: 'youtube-data-api-v3', observedAt: old, sourceExecutionId: oid(),
    followerCount: missing, followingCount: missing, subscriberCount: present(20), contentCount: present(3),
    totalViews: present(99), displayName: present('Stored name'), handle: present('@old'), biography: missing,
    description: missing, accountVisibility: missing, badgeVerified: missing,
  });
  const metrics = {
    likeCount: missing, commentCount: missing, viewCount: present(10), playCount: missing,
    saveCount: missing, shareCount: missing, repostCount: missing,
  };
  const videoObservation = await VideoSnapshot.create({
    contentId: expired._id, accountId: paused._id, creatorId: creator._id, observedAt: old, sourceExecutionId: oid(), ...metrics,
  });
  const igObservation = await VideoSnapshot.create({
    contentId: igVideo._id, accountId: instagram._id, creatorId: creator._id, observedAt: old, sourceExecutionId: oid(), ...metrics,
  });
  const execution = await Execution.create({
    platform: 'youtube', provider: 'youtube-data-api-v3', operation: 'youtube_channel', accountId: paused._id,
    creatorId: creator._id, idempotencyKey: 'fixture-old-execution', status: 'succeeded', completedAt: old,
    estimatedUsd: 0, maxApprovedUsd: 0, estimatedQuotaUnits: 1, consumedQuotaUnits: 1,
    request: { profileUrl: paused.canonicalProfileUrl }, result: { profile: { title: 'expired payload' } }, createdBy: admin, updatedBy: admin,
  });

  const before = await Run.countDocuments();
  const report = await readRetentionImpact({ now });
  assert.equal(report.writes, false);
  assert.equal(report.statisticRetention, 'approved_extension');
  assert.ok(report.candidateCounts.videoMetadata.candidates >= 4);
  assert.equal(await Run.countDocuments(), before);

  const interrupted = await run({ beforeCommit: ({ phase }) => {
    if (phase === 'videoMetadata') throw Object.assign(new Error('fixture interruption'), { code: 'fixture_interrupted' });
  } });
  assert.equal(interrupted.code, 'fixture_interrupted');
  assert.equal((await Content.findById(expired._id).lean()).title.value, 'Stored title');
  assert.equal((await Run.findById(interrupted.runId).lean()).checkpoint.phase, 1);
  assert.equal(await Link.countDocuments({ contentId: expired._id }), 2);

  let revalidated = false;
  for (let pass = 0; pass < 8; pass += 1) {
    const outcome = await run({ beforeItem: async ({ id, phase }) => {
      if (phase !== 'videoMetadata' || !id.equals(racing._id) || revalidated) return;
      const concurrent = await run();
      assert.equal(concurrent.code, 'cleanup_in_progress');
      // The first worker has selected the old row but has not acquired its transaction locks.
      // Commit a fresh observation before it revalidates the selected id.
      const session = await mongoose.connection.startSession();
      try {
        await session.withTransaction(async () => {
          await Account.updateOne({ _id: paused._id }, { $inc: { workRevision: 1 } }, { session });
          await Content.updateOne({ _id: id }, { $set: { lastObservedAt: fresh }, $inc: { associationRevision: 1 } }, { session });
        });
      } finally {
        await session.endSession();
      }
      revalidated = true;
    } });
    assert.equal(outcome.ok, true);
  }
  assert.equal(revalidated, true);
  assert.equal((await Content.findById(racing._id).lean()).title.value, 'Stored title');
  const retired = await Content.findById(expired._id).lean();
  assert.ok(retired.youtubeMetadataRedactedAt);
  assert.equal(retired.nativeMetadata, undefined);
  assert.equal(retired.title.value, null);
  assert.equal(await Link.countDocuments({ contentId: expired._id }), 2);
  assert.equal((await Account.findById(paused._id).lean()).canonicalProfileUrl, paused.canonicalProfileUrl);
  assert.equal((await Account.findById(paused._id).lean()).youtubeCollection.autoSyncEnabled, false);
  assert.equal((await Account.findById(archived._id).lean()).status, 'archived');
  assert.equal((await Content.findById(refreshing._id).lean()).youtubeMetadataRedactedAt, undefined);
  assert.equal((await Content.findById(unclear._id).lean()).youtubeMetadataRedactedAt, undefined);
  assert.equal((await Content.findById(deletionOwned._id).lean()).youtubeMetadataRedactedAt, undefined);
  const savedStats = await AccountSnapshot.findById(accountObservation._id).lean();
  assert.equal(savedStats.subscriberCount.value, 20);
  assert.equal(savedStats.displayName.value, null);
  assert.ok(await VideoSnapshot.exists({ _id: videoObservation._id }));
  const preservedExecution = await Execution.findById(execution._id).lean();
  assert.equal(preservedExecution.result, null);
  assert.equal(preservedExecution.consumedQuotaUnits, 1);

  // A released collection lease followed by a fresh observation still wins against cleanup.
  await Content.updateOne({ _id: refreshing._id }, { $set: { lastObservedAt: fresh } });
  await Account.updateOne({ _id: activeRefresh._id }, { $unset: { 'youtubeCollection.lease': 1, 'youtubeCollection.leaseUntil': 1 } });
  await Settings.updateOne({ key: 'global' }, { $set: { 'youtubeApproval.revokedAt': now } });
  await sweep();
  assert.equal(await AccountSnapshot.exists({ _id: accountObservation._id }), null);
  assert.equal(await VideoSnapshot.exists({ _id: videoObservation._id }), null);
  assert.ok(await VideoSnapshot.exists({ _id: igObservation._id }));
  assert.equal((await Content.findById(igVideo._id).lean()).title.value, 'Stored title');
  assert.equal((await Content.findById(refreshing._id).lean()).title.value, 'Stored title');
  assert.equal((await Attempt.findOne({ contentId: unclear._id }).lean()).status, 'submission_unknown');
  assert.ok(await Run.exists({ 'events.kind': 'redacted' }));

  // An operator can resume a retained account and the provider refresh repopulates the same shared video.
  const resume = await require('../services/ugc/onboarding/schedule').configureSchedule(admin, paused._id, {
    enabled: true, paused: false, cadence: 'twice_daily_ist',
  });
  assert.equal(resume.ok, true);
  await Account.updateMany({ _id: { $ne: paused._id }, platform: 'youtube' },
    { $set: { 'youtubeCollection.nextAt': new Date('2099-01-01') } });
  const { createYouTubeAdapter } = require('../services/ugc/providers/youtube/adapter');
  const { createExecutionEngine } = require('../services/ugc/execution/engine');
  const { advanceYouTubeCollection } = require('../services/ugc/onboarding/youtubeWorkflow');
  const refreshAt = new Date(now.getTime() + 1000);
  const request = async ({ path }) => {
    let items;
    if (path.endsWith('/channels')) items = [{
      id: channelId, snippet: { title: 'Refreshed channel' }, statistics: {},
      contentDetails: { relatedPlaylists: { uploads: uploadsId } },
    }];
    else if (path.endsWith('/playlistItems')) items = [{ contentDetails: { videoId: expired.platformContentId } }];
    else items = [{
      id: expired.platformContentId, snippet: { title: 'Refreshed title', channelId },
      contentDetails: { duration: 'PT12S' }, status: { privacyStatus: 'public', uploadStatus: 'processed' },
    }];
    return { status: 200, body: { items } };
  };
  const engine = createExecutionEngine({ youtube: createYouTubeAdapter({ request }), unrestricted: true, now: () => refreshAt });
  engine.youtubePublicCollection = true;
  assert.equal((await advanceYouTubeCollection({ engine, now: refreshAt })).code, 'youtube_verified');
  assert.equal((await advanceYouTubeCollection({ engine, now: refreshAt })).code, 'youtube_collection_completed');
  const restored = await Content.findById(expired._id).lean();
  assert.equal(restored.youtubeMetadataRedactedAt, undefined);
  assert.equal(restored.platformContentId, expired.platformContentId);
  assert.equal(restored.title.value, 'Refreshed title');
  assert.equal(await Link.countDocuments({ contentId: expired._id }), 2);

});
