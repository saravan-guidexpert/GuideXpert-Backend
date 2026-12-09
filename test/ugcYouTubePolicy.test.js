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
const UgcAccountMetricSnapshot = require('../models/UgcAccountMetricSnapshot');
const UgcContent = require('../models/UgcContent');
const UgcContentMetricSnapshot = require('../models/UgcContentMetricSnapshot');
const UgcProviderExecution = require('../models/UgcProviderExecution');
const { readAccountAnalytics } = require('../services/ugc/analytics');
const { readOperationsOverview } = require('../services/ugc/operations/readiness');
const creators = require('../services/ugc/creatorService');
const { cleanupActivation } = require('../services/ugc/policy/compliance');
const UgcRetentionRun = require('../models/UgcRetentionRun');
const UgcDataDeletionRequest = require('../models/UgcDataDeletionRequest');
const { persistAccountMetrics } = require('../services/ugc/persistence/ingest');
const { presentChannel } = require('../services/ugc/normalizers/youtube');
const { rejectClientCapabilityChange, resolveCapabilities } = require('../services/ugc/policy/capabilities');
const { isExpired, refuseTimestampRewrite, retentionDeadline } = require('../services/ugc/policy/retention');
const { executeCleanup, planCleanup } = require('../services/ugc/policy/retentionService');
const { processDeletionRequest, recordDeletionRequest } = require('../services/ugc/policy/deletion');
const { assessLiveLock, replayPlan } = require('../services/ugc/policy/replay');
const { proposeQuotaReconciliation } = require('../services/ugc/policy/quotaReconciliation');

// A synthetic, committed fixture: the tests no longer depend on an untracked live-validation artifact.
const LOCK = path.join(__dirname, 'fixtures', 'youtube-operational-sync-lock.json');
process.env.UGC_YOUTUBE_LOCK_FILE = LOCK;
const RETRIEVED = '2026-12-02T15:25:25.639Z';

function metric(availability, value = null) {
  return { value, availability };
}

describe('YouTube policy compliance', { timeout: 180000, concurrency: 1 }, () => {
  let mongo;
  let adminId;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_policy_test' });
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
      UgcAccountMetricSnapshot.deleteMany({}),
      UgcContent.deleteMany({}),
      UgcContentMetricSnapshot.deleteMany({}),
      UgcProviderExecution.deleteMany({}),
      UgcRetentionRun.deleteMany({}),
      UgcDataDeletionRequest.deleteMany({}),
    ]);
  });

  test('uses a 30-day deadline and does not move the original retrieval time', () => {
    const plan = retentionDeadline(RETRIEVED, 'statistic', resolveCapabilities({}));
    assert.equal(plan.deadline, '2027-01-01T15:25:25.639Z');
    assert.equal(plan.extended, false);
    assert.equal(isExpired(RETRIEVED, plan.deadline, 'statistic', resolveCapabilities({})), true);
    assert.equal(isExpired(RETRIEVED, '2027-01-01T15:25:25.638Z', 'statistic', resolveCapabilities({})), false);
    const extended = resolveCapabilities({
      approval: {
        policyVersion: 'youtube-derived-metrics-2026-09-14',
        projectId: 'guidexpert-ugc',
        apiClient: 'GuideXpert UGC Analytics',
        derivedAnalytics: true,
        extendedRetention: true,
        approvedOn: '2026-12-02T00:00:00.000Z',
        evidenceRef: 'recorded-audit-acceptance',
        useCases: ['historical_statistics'],
      },
    });
    assert.equal(retentionDeadline(RETRIEVED, 'statistic', extended).extended, true);
    assert.equal(retentionDeadline(RETRIEVED, 'metadata', extended).extended, false);
    assert.equal(refuseTimestampRewrite(RETRIEVED, '2026-12-03T00:00:00.000Z').code, 'retention_timestamp_immutable');
  });

  test('rejects an environment flag or browser request as approval evidence', () => {
    assert.equal(resolveCapabilities({ approval: { source: 'environment_flag', derivedAnalytics: true } }).derivedAnalytics, false);
    assert.equal(resolveCapabilities({ approval: { source: 'browser', derivedAnalytics: true } }).reason, 'approval_source_rejected');
    process.env.UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED = 'true';
    process.env.UGC_EXTENDED_HISTORY_ENABLED = 'true';
    assert.equal(resolveCapabilities({}).derivedAnalytics, false);
    assert.equal(resolveCapabilities({}).extendedRetention, false);
    delete process.env.UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED;
    delete process.env.UGC_EXTENDED_HISTORY_ENABLED;
    assert.equal(resolveCapabilities({
      env: { UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED: 'true', UGC_EXTENDED_HISTORY_ENABLED: 'true' },
    }).derivedAnalytics, false);
    assert.equal(rejectClientCapabilityChange().code, 'capability_change_refused');
  });

  test('suppresses expired YouTube data and withholds unapproved derived metrics', async () => {
    const creator = await UgcCreator.create({ displayName: 'Creator', createdBy: adminId, updatedBy: adminId });
    const account = await UgcCreatorAccount.create({
      creatorId: creator._id,
      platform: 'youtube',
      platformAccountId: 'UCNApqoVYJbYSrni4YsbXzyQ',
      canonicalProfileUrl: 'https://www.youtube.com/channel/UCNApqoVYJbYSrni4YsbXzyQ',
      normalizedAccountKey: 'youtube:id:UCNApqoVYJbYSrni4YsbXzyQ:active',
      identityStatus: 'verified',
      status: 'active',
      createdBy: adminId,
      updatedBy: adminId,
    });
    await UgcAccountMetricSnapshot.create({
      accountId: account._id,
      creatorId: creator._id,
      platform: 'youtube',
      platformAccountId: account.platformAccountId,
      provider: 'youtube-data-api-v3',
      observedAt: '2026-01-01T00:00:00.000Z',
      sourceExecutionId: new mongoose.Types.ObjectId(),
      followerCount: metric('unsupported'),
      followingCount: metric('unsupported'),
      subscriberCount: metric('present', 10),
      contentCount: metric('present', 1),
      totalViews: metric('present', 20),
      displayName: metric('present', 'Old name'),
      handle: metric('present', '@old'),
      biography: metric('unsupported'),
      description: metric('unsupported'),
      accountVisibility: metric('missing'),
      badgeVerified: metric('missing'),
    });
    const expired = await readAccountAnalytics({ accountId: String(account._id), operational: true, now: () => new Date('2026-12-02T00:00:00.000Z') });
    assert.equal(expired.ok, true);
    assert.equal(expired.accountOverview.providerReported.subscribers.value, null);
    assert.equal(JSON.stringify(expired).includes('Old name'), false);
    const listed = await creators.listAccounts(String(creator._id), {});
    assert.equal(listed.accounts[0].platformAccountId, null);
    assert.equal(listed.accounts[0].providerIdentity, 'expired');
    const stored = await UgcCreatorAccount.findById(account._id).lean();
    assert.equal(stored.platformAccountId, 'UCNApqoVYJbYSrni4YsbXzyQ');
    const operations = await readOperationsOverview({}, new Date('2026-12-02T00:00:00.000Z'));
    const operationsRow = operations.accounts.find((row) => row.accountId === String(account._id));
    assert.equal(operationsRow.providerReportedContentCount, null);
    assert.equal(operationsRow.state, 'awaiting_collection');
    assert.equal(JSON.stringify(operations).includes('Old name'), false);
    await UgcAccountMetricSnapshot.create({
      accountId: account._id,
      creatorId: creator._id,
      platform: 'youtube',
      platformAccountId: account.platformAccountId,
      provider: 'youtube-data-api-v3',
      observedAt: '2026-11-20T00:00:00.000Z',
      sourceExecutionId: new mongoose.Types.ObjectId(),
      followerCount: metric('unsupported'),
      followingCount: metric('unsupported'),
      subscriberCount: metric('present', 12),
      contentCount: metric('present', 2),
      totalViews: metric('present', 30),
      displayName: metric('present', 'Current name'),
      handle: metric('present', '@current'),
      biography: metric('unsupported'),
      description: metric('unsupported'),
      accountVisibility: metric('missing'),
      badgeVerified: metric('missing'),
    });
    const current = await readAccountAnalytics({ accountId: String(account._id), operational: true, now: () => new Date('2026-12-02T00:00:00.000Z') });
    assert.equal(current.accountOverview.providerReported.subscribers.value, 12);
    assert.equal(current.engagement.viewBased.status, 'withheld');
    assert.equal(current.performance.views.sum, null);
    assert.equal(current.policy.derivedAnalytics, 'approval_pending');
  });

  test('plans and deletes only expired YouTube rows, and refuses the persistent database', async () => {
    const creator = await UgcCreator.create({ displayName: 'Creator', createdBy: adminId, updatedBy: adminId });
    const youtube = await UgcCreatorAccount.create({
      creatorId: creator._id,
      platform: 'youtube',
      platformAccountId: 'UCexpiredexpiredexpiredexp',
      canonicalProfileUrl: 'https://www.youtube.com/channel/UCexpiredexpiredexpiredexp',
      normalizedAccountKey: 'youtube:id:expired:active',
      identityStatus: 'verified',
      status: 'active',
      onboardingStage: 'paused',
      createdBy: adminId,
      updatedBy: adminId,
    });
    const instagram = await UgcCreatorAccount.create({
      creatorId: creator._id,
      platform: 'instagram',
      platformAccountId: '100',
      canonicalProfileUrl: 'https://www.instagram.com/example/',
      normalizedAccountKey: 'instagram:id:100:active',
      identityStatus: 'verified',
      status: 'active',
      createdBy: adminId,
      updatedBy: adminId,
    });
    const old = await UgcAccountMetricSnapshot.create({
      accountId: youtube._id,
      creatorId: creator._id,
      platform: 'youtube',
      platformAccountId: youtube.platformAccountId,
      provider: 'youtube-data-api-v3',
      observedAt: '2025-01-01T00:00:00.000Z',
      sourceExecutionId: new mongoose.Types.ObjectId(),
      followerCount: metric('unsupported'),
      followingCount: metric('unsupported'),
      subscriberCount: metric('present', 1),
      contentCount: metric('present', 1),
      totalViews: metric('present', 1),
      displayName: metric('present', 'Expired'),
      handle: metric('present', '@expired'),
      biography: metric('unsupported'),
      description: metric('unsupported'),
      accountVisibility: metric('missing'),
      badgeVerified: metric('missing'),
    });
    await UgcAccountMetricSnapshot.create({
      accountId: instagram._id,
      creatorId: creator._id,
      platform: 'instagram',
      platformAccountId: '100',
      provider: 'instagram',
      observedAt: '2025-01-01T00:00:00.000Z',
      sourceExecutionId: new mongoose.Types.ObjectId(),
      followerCount: metric('present', 5),
      followingCount: metric('present', 1),
      subscriberCount: metric('unsupported'),
      contentCount: metric('present', 1),
      totalViews: metric('unsupported'),
      displayName: metric('present', 'Instagram'),
      handle: metric('present', 'example'),
      biography: metric('missing'),
      description: metric('unsupported'),
      accountVisibility: metric('present', 'public'),
      badgeVerified: metric('present', false),
    });
    const plan = await planCleanup({ now: new Date('2026-12-02T00:00:00.000Z'), capabilities: resolveCapabilities({}) });
    assert.equal(plan.executed, false);
    assert.deepEqual(plan.delete.ugc_account_metric_snapshots, [String(old._id)]);
    const removed = await executeCleanup({ execute: true, now: new Date('2026-12-02T00:00:00.000Z'), capabilities: resolveCapabilities({}) });
    assert.equal(removed.executed, true);
    assert.equal(await UgcAccountMetricSnapshot.countDocuments({ platform: 'youtube' }), 0);
    assert.equal(await UgcAccountMetricSnapshot.countDocuments({ platform: 'instagram' }), 1);
    const again = await executeCleanup({ execute: true, now: new Date('2026-12-02T00:00:00.000Z'), capabilities: resolveCapabilities({}) });
    assert.equal(again.idempotent, true);
    mongoose.connection.name = 'ugc_validation';
    const refused = await executeCleanup({ execute: true, now: new Date('2026-12-02T00:00:00.000Z') });
    mongoose.connection.name = 'ugc_policy_test';
    assert.equal(refused.code, 'persistent_database_refused');
    assert.equal(await UgcAccountMetricSnapshot.countDocuments({ platform: 'instagram' }), 1);
    const redacted = await UgcCreatorAccount.findById(youtube._id).lean();
    assert.equal(redacted.platformAccountId, null);
    assert.equal(String(redacted.canonicalProfileUrl).startsWith('internal:redacted:'), true);
    const instagramRow = await UgcCreatorAccount.findById(instagram._id).lean();
    assert.equal(instagramRow.platformAccountId, '100');
  });

  test('deletes one creator account within seven days and rejects another requester', async () => {
    const creator = await UgcCreator.create({ displayName: 'Creator', createdBy: adminId, updatedBy: adminId });
    const account = await UgcCreatorAccount.create({
      creatorId: creator._id,
      platform: 'youtube',
      platformAccountId: 'UCNApqoVYJbYSrni4YsbXzyQ',
      canonicalProfileUrl: 'https://www.youtube.com/channel/UCNApqoVYJbYSrni4YsbXzyQ',
      normalizedAccountKey: 'youtube:id:delete:active',
      identityStatus: 'verified',
      status: 'active',
      createdBy: adminId,
      updatedBy: adminId,
    });
    await UgcAccountMetricSnapshot.create({
      accountId: account._id,
      creatorId: creator._id,
      platform: 'youtube',
      platformAccountId: account.platformAccountId,
      provider: 'youtube-data-api-v3',
      observedAt: RETRIEVED,
      sourceExecutionId: new mongoose.Types.ObjectId(),
      followerCount: metric('unsupported'),
      followingCount: metric('unsupported'),
      subscriberCount: metric('present', 3),
      contentCount: metric('present', 1),
      totalViews: metric('present', 4),
      displayName: metric('present', 'Name'),
      handle: metric('present', '@name'),
      biography: metric('unsupported'),
      description: metric('unsupported'),
      accountVisibility: metric('missing'),
      badgeVerified: metric('missing'),
    });
    const byHandle = await recordDeletionRequest({
      requestKey: 'by-handle',
      requesterId: adminId,
      creatorId: creator._id,
      accountId: account._id,
      handle: '@adityamusic',
      scope: 'stored_api_data',
    });
    assert.equal(byHandle.code, 'invalid_subject');
    const wrongCreator = await recordDeletionRequest({
      requestKey: 'wrong-creator',
      requesterId: adminId,
      creatorId: new mongoose.Types.ObjectId(),
      accountId: account._id,
      scope: 'stored_api_data',
    });
    assert.equal(wrongCreator.code, 'invalid_subject');
    const crossPlatform = await recordDeletionRequest({
      requestKey: 'cross-platform',
      requesterId: adminId,
      creatorId: creator._id,
      accountId: account._id,
      platform: 'instagram',
      scope: 'stored_api_data',
    });
    assert.equal(crossPlatform.code, 'invalid_subject');
    const recorded = await recordDeletionRequest({
      requestKey: 'owner-delete',
      requesterId: adminId,
      creatorId: creator._id,
      accountId: account._id,
      scope: 'stored_api_data',
      now: '2026-12-02T00:00:00.000Z',
    });
    assert.equal(recorded.created, true);
    assert.equal(recorded.request.displayStatus, 'verification_required');
    assert.equal(recorded.request.dueAt.toISOString(), '2026-12-09T00:00:00.000Z');
    assert.equal(recorded.youtubeDeletion, false);
    const duplicate = await recordDeletionRequest({
      requestKey: 'owner-delete',
      requesterId: adminId,
      creatorId: creator._id,
      accountId: account._id,
      scope: 'stored_api_data',
    });
    assert.equal(duplicate.created, false);
    const done = await processDeletionRequest('owner-delete', { now: '2026-12-08T00:00:00.000Z' });
    assert.equal(done.code, 'subject_verification_unresolved');
    assert.equal(done.deletesStoredData, false);
    assert.equal(await UgcAccountMetricSnapshot.countDocuments({ accountId: account._id }), 1);
    const failed = await processDeletionRequest('owner-delete', { injectFailure: true });
    assert.equal(failed.code, 'processing_failed');
    assert.equal(await UgcAccountMetricSnapshot.countDocuments({ accountId: account._id }), 1);
    mongoose.connection.name = 'ugc_validation';
    const refused = await processDeletionRequest('owner-delete');
    mongoose.connection.name = 'ugc_policy_test';
    assert.equal(refused.code, 'persistent_database_refused');
  });

  test('keeps the live observation out of ingestion and replays a fixture without a provider call', async () => {
    const before = fs.readFileSync(LOCK, 'utf8');
    const assessment = assessLiveLock();
    assert.equal(assessment.ready, false);
    assert.equal(assessment.providerRequestRequired, false);
    assert.equal(assessment.absentFromIngestionContract.includes('succeeded UgcProviderExecution id'), true);
    assert.equal(assessment.absentFromIngestionContract.includes('content.permalink'), true);
    const plan = replayPlan(JSON.parse(before).observation);
    assert.equal(plan.import, 'not_available');
    assert.equal(plan.createsSynchronization, false);
    const creator = await UgcCreator.create({ displayName: 'Fixture', createdBy: adminId, updatedBy: adminId });
    const account = await UgcCreatorAccount.create({
      creatorId: creator._id,
      platform: 'youtube',
      platformAccountId: 'UCNApqoVYJbYSrni4YsbXzyQ',
      canonicalProfileUrl: 'https://www.youtube.com/channel/UCNApqoVYJbYSrni4YsbXzyQ',
      normalizedAccountKey: 'youtube:id:fixture:active',
      identityStatus: 'verified',
      status: 'active',
      createdBy: adminId,
      updatedBy: adminId,
    });
    const execution = await UgcProviderExecution.create({
      creatorId: creator._id,
      accountId: account._id,
      platform: 'youtube',
      provider: 'fixture',
      operation: 'youtube_channel',
      idempotencyKey: 'fixture-replay',
      status: 'succeeded',
      estimatedUsd: 0,
      maxApprovedUsd: 0,
      estimatedQuotaUnits: 0,
      request: { profileUrl: account.canonicalProfileUrl, trackedAccountId: account.platformAccountId },
      createdBy: adminId,
      updatedBy: adminId,
    });
    const profile = presentChannel({
      id: 'UCNApqoVYJbYSrni4YsbXzyQ',
      snippet: { title: 'Fixture channel', customUrl: '@fixture' },
      statistics: { subscriberCount: '10', hiddenSubscriberCount: false, viewCount: '20', videoCount: '1' },
      contentDetails: { relatedPlaylists: { uploads: 'UUNApqoVYJbYSrni4YsbXzyQ' } },
    }, RETRIEVED, { endpoint: 'channels.list' });
    const first = await persistAccountMetrics({ accountId: account._id, sourceExecutionId: execution._id, observedAt: RETRIEVED, profile });
    const second = await persistAccountMetrics({ accountId: account._id, sourceExecutionId: execution._id, observedAt: RETRIEVED, profile });
    assert.equal(first.ok, true);
    assert.equal(second.replayed, true);
    assert.equal(await UgcAccountMetricSnapshot.countDocuments({}), 1);
    assert.equal(fs.readFileSync(LOCK, 'utf8'), before);
  });

  test('proposes one idempotent quota reconciliation without claiming the remaining quota', () => {
    const lock = JSON.parse(fs.readFileSync(LOCK, 'utf8'));
    const first = proposeQuotaReconciliation({ lock, budgetDay: { consumedQuota: 3, reconciledAttemptIds: [] } });
    assert.equal(first.proposedAction, 'record_once');
    assert.equal(first.proposedDelta, 3);
    assert.equal(first.remainingQuota, 'unverified');
    assert.equal(first.projectWideUnits, 'unverified');
    assert.equal(first.writes, false);
    const second = proposeQuotaReconciliation({
      lock,
      budgetDay: { consumedQuota: 6, reconciledAttemptIds: [first.attemptId] },
    });
    assert.equal(second.proposedDelta, 0);
    assert.equal(second.proposedAction, 'already_reconciled');
  });

  test('stops a second cleanup while one is running and resumes after a time limit', async () => {
    await UgcRetentionRun.create({ runKey: 'held', status: 'running', startedAt: new Date('2026-12-02T00:00:00.000Z') });
    const blocked = await executeCleanup({ execute: true, now: new Date('2026-12-02T00:00:00.000Z') });
    assert.equal(blocked.code, 'cleanup_in_progress');
    await UgcRetentionRun.deleteMany({});
    const partial = await executeCleanup({ execute: true, now: new Date('2026-12-02T00:00:00.000Z'), timeLimitMs: 0 });
    assert.equal(partial.code, 'cleanup_time_limit');
    assert.equal(partial.executed, false);
    const dry = await planCleanup({ now: new Date('2026-12-02T00:00:00.000Z') });
    assert.equal(dry.writes, false);
    assert.equal(cleanupActivation({ UGC_RETENTION_CLEANUP_ENABLED: 'false' }).code, 'cleanup_not_activated');
    assert.equal(isExpired(null, new Date(), 'metadata', resolveCapabilities({})), true);
    assert.equal(isExpired('not-a-date', new Date(), 'statistic', resolveCapabilities({})), true);
  });
});
