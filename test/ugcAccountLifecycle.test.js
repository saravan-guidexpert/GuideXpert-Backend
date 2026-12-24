'use strict';

process.env.ADMIN_JWT_SECRET = 'ugc-account-lifecycle-test-secret';
process.env.UGC_ENABLED = 'true';

const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const express = require('express');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
require('../config/mongooseSafety');

const Admin = require('../models/Admin');
const UgcCreator = require('../models/UgcCreator');
const UgcCreatorAccount = require('../models/UgcCreatorAccount');
const UgcContent = require('../models/UgcContent');
const UgcContentAssociation = require('../models/UgcContentAssociation');
const UgcContentMetricSnapshot = require('../models/UgcContentMetricSnapshot');
const UgcAccountMetricSnapshot = require('../models/UgcAccountMetricSnapshot');
const UgcContentClassification = require('../models/UgcContentClassification');
const UgcClassificationAttempt = require('../models/UgcClassificationAttempt');
const UgcHistoricalCollection = require('../models/UgcHistoricalCollection');
const UgcProviderExecution = require('../models/UgcProviderExecution');
const UgcIngestion = require('../models/UgcIngestion');
const UgcSynchronization = require('../models/UgcSynchronization');
const UgcOperationRequest = require('../models/UgcOperationRequest');
const UgcSyncPolicy = require('../models/UgcSyncPolicy');
const UgcOperationalAuthorization = require('../models/UgcOperationalAuthorization');
const UgcRetryAuthorization = require('../models/UgcRetryAuthorization');
const UgcSyncAuthorization = require('../models/UgcSyncAuthorization');
const UgcMediaHandoff = require('../models/UgcMediaHandoff');
const UgcMediaRecovery = require('../models/UgcMediaRecovery');
const UgcClassificationSpendEntry = require('../models/UgcClassificationSpendEntry');
const UgcDataDeletionRequest = require('../models/UgcDataDeletionRequest');
const UgcAccountDeletionPreview = require('../models/UgcAccountDeletionPreview');
const UgcAccountDeletion = require('../models/UgcAccountDeletion');
const { contentHasEligibleAccount } = require('../services/ugc/contentWorkGate');
const { dispatchPendingDeletions, reconcileDeletionProviders } = require('../services/ugc/accountLifecycle');
const { withAccountWrite } = require('../services/ugc/accountWriteGate');
const { handleDispatchRequest } = require('../services/ugc/sync/scheduledHttp');
const creatorService = require('../services/ugc/creatorService');
const routes = require('../routes/ugcAdminRoutes');

const adminRows = new Map();
let testServer;
const originalFindById = Admin.findById;
Admin.findById = (id) => Promise.resolve(adminRows.get(String(id)) || null);

function makeAdmin({ superAdmin = false, sections = [] } = {}) {
  const row = {
    _id: new mongoose.Types.ObjectId(),
    username: superAdmin ? 'lifecycle-root' : 'lifecycle-admin',
    name: superAdmin ? 'Lifecycle Root' : 'Lifecycle Admin',
    isSuperAdmin: superAdmin,
    sectionAccess: sections,
    comparePassword: async (candidate) => candidate === 'test-password',
  };
  adminRows.set(String(row._id), row);
  return row;
}

const admin = makeAdmin({ sections: ['ugc'] });
const superAdmin = makeAdmin({ superAdmin: true });
const outsider = makeAdmin({ sections: ['leads'] });
const secondSuperAdmin = makeAdmin({ superAdmin: true });
const allModels = [
  UgcCreator, UgcCreatorAccount, UgcContent, UgcContentAssociation,
  UgcContentMetricSnapshot, UgcAccountMetricSnapshot, UgcContentClassification,
  UgcClassificationAttempt, UgcHistoricalCollection, UgcProviderExecution,
  UgcIngestion, UgcSynchronization, UgcOperationRequest, UgcSyncPolicy,
  UgcOperationalAuthorization, UgcRetryAuthorization, UgcSyncAuthorization,
  UgcMediaHandoff, UgcMediaRecovery, UgcClassificationSpendEntry,
  UgcDataDeletionRequest, UgcAccountDeletionPreview, UgcAccountDeletion,
];

function tokenFor(user) {
  return jwt.sign({ adminId: String(user._id) }, process.env.ADMIN_JWT_SECRET);
}

function request(path, { token, method = 'GET', body } = {}) {
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(`http://127.0.0.1:${testServer.address().port}${path}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function metric(availability, value = null) {
  return { availability, value };
}

async function makeCreator(displayName, organizationName = '') {
  return UgcCreator.create({ displayName, organizationName, createdBy: admin._id, updatedBy: admin._id });
}

async function makeAccount(creator, platform, accountKey, { status = 'active', handle = accountKey } = {}) {
  return UgcCreatorAccount.create({
    creatorId: creator._id,
    platform,
    platformAccountId: accountKey,
    handle,
    canonicalProfileUrl: platform === 'instagram'
      ? `https://www.instagram.com/${accountKey}/`
      : `https://www.youtube.com/channel/${accountKey}`,
    normalizedAccountKey: `${platform}:${accountKey}`,
    identityStatus: 'verified',
    status,
    verification: { reportedUsername: handle, displayName: creator.displayName },
    createdBy: admin._id,
    updatedBy: admin._id,
  });
}

async function makeContent(platform, postId) {
  const executionId = new mongoose.Types.ObjectId();
  return UgcContent.create({
    platform,
    platformContentId: postId,
    contentTypeAvailability: 'present',
    shortsClassification: metric('unsupported'),
    title: metric('unsupported'),
    caption: metric(platform === 'instagram' ? 'present' : 'unsupported'),
    description: metric('unsupported'),
    permalink: metric('missing'),
    publishedAtAvailability: 'missing',
    durationSeconds: metric('missing'),
    firstDiscoveredAt: new Date(),
    lastObservedAt: new Date(),
    provider: platform,
    firstSourceExecutionId: executionId,
    lastSourceExecutionId: executionId,
    fieldAvailability: {},
  });
}

async function link(account, content, relationship = 'owned') {
  return UgcContentAssociation.create({
    accountId: account._id,
    creatorId: account.creatorId,
    contentId: content._id,
    platform: account.platform,
    trackedPlatformAccountId: account.platformAccountId,
    relationship: relationship === 'collaboration' ? 'collaborator' : relationship,
    collaboratorOwned: relationship !== 'owned',
    firstObservedAt: new Date(),
    lastObservedAt: new Date(),
    firstSourceExecutionId: content.firstSourceExecutionId,
    lastSourceExecutionId: content.lastSourceExecutionId,
  });
}

async function contentMetric(account, content) {
  const unavailable = metric('unsupported');
  return UgcContentMetricSnapshot.create({
    contentId: content._id,
    accountId: account._id,
    creatorId: account.creatorId,
    observedAt: new Date(),
    sourceExecutionId: new mongoose.Types.ObjectId(),
    likeCount: unavailable,
    commentCount: unavailable,
    viewCount: unavailable,
    playCount: unavailable,
    saveCount: unavailable,
    shareCount: unavailable,
    repostCount: unavailable,
  });
}

async function accountMetric(account) {
  const unavailable = metric('unsupported');
  return UgcAccountMetricSnapshot.create({
    accountId: account._id,
    creatorId: account.creatorId,
    platform: account.platform,
    platformAccountId: account.platformAccountId,
    provider: 'fixture',
    observedAt: new Date(),
    sourceExecutionId: new mongoose.Types.ObjectId(),
    followerCount: unavailable,
    followingCount: unavailable,
    subscriberCount: unavailable,
    contentCount: unavailable,
    totalViews: unavailable,
    displayName: unavailable,
    handle: unavailable,
    biography: unavailable,
    description: unavailable,
    accountVisibility: unavailable,
    badgeVerified: unavailable,
  });
}

async function classification(content, attempt) {
  return UgcContentClassification.create({
    contentId: content._id,
    platform: content.platform,
    platformContentId: content.platformContentId,
    version: 1,
    active: true,
    locked: false,
    primaryGenre: 'education_learning',
    presentationStyle: 'explainer',
    promotionalIntent: 'none',
    evidenceMode: 'metadata_only',
    evidenceFingerprint: `fingerprint-${content.platformContentId}`,
    modelId: 'stored-fixture',
    taxonomyVersion: 'test-taxonomy',
    promptVersion: 'test-prompt',
    classifiedAt: new Date(),
    explanation: 'Existing fixture classification.',
    status: 'classified',
    reviewStatus: 'unreviewed',
    modelOutput: { status: 'classified' },
    sourceAttemptId: attempt._id,
  });
}

async function attempt(content, status = 'classified') {
  return UgcClassificationAttempt.create({
    idempotencyKey: `lifecycle:${content._id}`,
    contentId: content._id,
    platform: content.platform,
    platformContentId: content.platformContentId,
    evidenceFingerprint: `fingerprint-${content.platformContentId}`,
    taxonomyVersion: 'test-taxonomy',
    promptVersion: 'test-prompt',
    modelId: 'stored-fixture',
    status,
    maxAttempts: 1,
  });
}

describe('UGC account lifecycle workspace', { timeout: 240000, concurrency: 1 }, () => {
  let mongo;

  before(async () => {
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_account_lifecycle_test' });
    await Promise.all(allModels.map((Model) => Model.init()));
    const app = express();
    app.use(express.json());
    app.use('/api/admin/ugc', routes);
    testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
  });

  after(async () => {
    Admin.findById = originalFindById;
    if (testServer) await new Promise((resolve) => testServer.close(resolve));
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  beforeEach(async () => {
    await Promise.all(allModels.map((Model) => Model.deleteMany({})));
  });

  test('hides deletion tombstones before directory search, counts, and pagination', async () => {
    const creators = require('../services/ugc/creatorService');
    const { listInfluencers, readOnboardingStatus } = require('../services/ugc/onboarding/registration');
    const { readAnalyticsOverview, readAnalyticsDirectory } = require('../services/ugc/analytics/directory');
    const { readSynchronizationHistory } = require('../services/ugc/operations/readiness');
    const only = await makeCreator('Deleted only');
    const mixed = await makeCreator('Mixed creator');
    const archived = await makeCreator('Archived creator');
    const keep = await makeAccount(mixed, 'youtube', 'UCkeep000000000000000001');
    const restorable = await makeAccount(archived, 'instagram', 'restore_fixture', { status: 'archived' });
    const states = ['requested', 'preparing', 'processing', 'blocked', 'failed', 'completed'];
    for (const [index, state] of states.entries()) {
      const row = await makeAccount(index === 0 ? mixed : only, index % 2 ? 'youtube' : 'instagram',
        `gone_${index}`, { status: 'archived' });
      await UgcCreatorAccount.updateOne({ _id: row._id }, { $set: { deletionStatus: state } });
      assert.equal((await readOnboardingStatus(row.id)).ok, false);
    }
    for (const status of ['active', 'archived', 'all']) {
      const listed = await creators.listCreators({ status, directory: 'true', limit: '1' });
      assert.equal(listed.total, status === 'all' ? 2 : 1);
      if (status === 'all') {
        const second = await creators.listCreators({ status, directory: 'true', limit: '1', page: '2' });
        assert.deepEqual(new Set([listed.creators[0].id, second.creators[0].id]), new Set([mixed.id, archived.id]));
      }
      const instagram = await listInfluencers({ status, limit: 1 });
      assert.equal(instagram.total, status === 'active' ? 0 : 1);
    }
    assert.equal((await creators.listCreators({ status: 'all', directory: 'true', q: 'gone_0' })).total, 0);
    assert.equal((await creators.listCreators({ status: 'active', directory: 'true', platform: 'instagram' })).total, 0);
    assert.equal((await creators.listAccounts(mixed.id, {})).accounts[0].id, keep.id);
    assert.equal((await creators.getCreator(only.id)).accounts.length, 0);
    assert.equal((await readAnalyticsDirectory({})).total, 1);
    const overview = await readAnalyticsOverview({});
    assert.equal(overview.overview.activeCreators, 1);
    assert.equal((await readSynchronizationHistory({})).history.length, 0);

    await creators.restoreAccount(admin._id, archived.id, restorable.id);
    assert.equal((await creators.listCreators({ status: 'active', directory: 'true' })).total, 2);
    assert.equal((await creators.listCreators({ status: 'archived', directory: 'true' })).total, 0);
  });

  test('lists Instagram and YouTube accounts with server-side search, sync filters, pagination, and real counts', async () => {
    const ada = await makeCreator('Ada Lovelace', 'Analytical Engines');
    const grace = await makeCreator('Grace Hopper', 'Compiler Lab');
    const adaInstagram = await makeAccount(ada, 'instagram', 'ada_reels');
    const adaYoutube = await makeAccount(ada, 'youtube', 'UCada00000000000000000001');
    const hopper = await makeAccount(grace, 'instagram', 'grace_ops');
    await UgcSyncPolicy.create({ accountId: adaInstagram._id, creatorId: ada._id, platform: 'instagram', enabled: true, paused: false });
    await UgcSyncPolicy.create({ accountId: adaYoutube._id, creatorId: ada._id, platform: 'youtube', enabled: true, paused: true });
    const reel = await makeContent('instagram', 'ada-reel-1');
    await link(adaInstagram, reel);
    const reelAttempt = await attempt(reel);
    await classification(reel, reelAttempt);

    const searched = await request('/api/admin/ugc/account-lifecycle/accounts?q=Analytical&page=1&limit=1&status=active', { token: tokenFor(admin) });
    assert.equal(searched.status, 200);
    assert.equal(searched.body.total, 2);
    assert.equal(searched.body.accounts.length, 1);
    assert.equal(searched.body.pages, 2);
    assert.equal(searched.body.accounts[0].creatorName, 'Ada Lovelace');
    assert.equal(searched.body.accounts[0].accountStatus, 'active');

    const enabled = await request('/api/admin/ugc/account-lifecycle/accounts?status=active&sync=enabled&limit=100', { token: tokenFor(admin) });
    assert.equal(enabled.body.total, 1);
    assert.equal(enabled.body.accounts[0].id, String(adaInstagram._id));
    assert.equal(enabled.body.accounts[0].collectedPosts, 1);
    assert.equal(enabled.body.accounts[0].classifiedPosts, 1);

    const paused = await request('/api/admin/ugc/account-lifecycle/accounts?status=active&sync=paused&limit=100', { token: tokenFor(admin) });
    assert.equal(paused.body.total, 1);
    assert.equal(paused.body.accounts[0].platform, 'youtube');
    const disabled = await request('/api/admin/ugc/account-lifecycle/accounts?status=active&sync=disabled&limit=100', { token: tokenFor(admin) });
    assert.equal(disabled.body.total, 1);
    assert.equal(disabled.body.accounts[0].id, String(hopper._id));

    const dashboard = await request('/api/admin/ugc/account-lifecycle/dashboard', { token: tokenFor(admin) });
    assert.equal(dashboard.body.counts.activeAccounts, 3);
    assert.equal(dashboard.body.counts.archivedAccounts, 0);
    assert.equal(dashboard.body.counts.pendingDeletions, 0);
    assert.equal(dashboard.body.counts.permanentlyDeleted, 0);
  });

  test('a YouTube channel collecting by its registration preference shows as on, in the list and the filter', async () => {
    const ada = await makeCreator('Ada Lovelace', 'Analytical Engines');
    const channel = await makeAccount(ada, 'youtube', 'UCada00000000000000000002');
    // The stored policy is off, but no administrator chose that; the channel still collects.
    await UgcSyncPolicy.create({ accountId: channel._id, creatorId: ada._id, platform: 'youtube', enabled: false });
    const on = await request('/api/admin/ugc/account-lifecycle/accounts?status=active&sync=enabled', { token: tokenFor(admin) });
    assert.equal(on.body.total, 1);
    assert.equal(on.body.accounts[0].synchronizationStatus, 'enabled');
    const off = await request('/api/admin/ugc/account-lifecycle/accounts?status=active&sync=disabled', { token: tokenFor(admin) });
    assert.equal(off.body.total, 0);
  });

  test('archive and restore pause and reinstate the saved synchronization preference without recollection', async () => {
    const owner = await makeCreator('Lifecycle Owner');
    const account = await makeAccount(owner, 'instagram', 'archive_restore');
    const nextAt = new Date(Date.now() + 60_000);
    await UgcSyncPolicy.create({
      accountId: account._id,
      creatorId: owner._id,
      platform: 'instagram',
      enabled: true,
      paused: false,
      nextEligibleAt: nextAt,
      preferenceSource: 'administrator',
    });
    const item = await makeContent('instagram', 'archive-retained-post');
    await link(account, item);

    const archived = await creatorService.archiveAccount(String(admin._id), String(owner._id), String(account._id));
    assert.equal(archived.account.status, 'archived');
    assert.equal((await UgcSyncPolicy.findOne({ accountId: account._id })).paused, true);
    assert.equal(await contentHasEligibleAccount(item._id), false);
    assert.equal(await UgcContent.countDocuments({ _id: item._id }), 1);

    const restored = await creatorService.restoreAccount(String(admin._id), String(owner._id), String(account._id));
    assert.equal(restored.account.status, 'active');
    const policy = await UgcSyncPolicy.findOne({ accountId: account._id }).lean();
    assert.equal(policy.enabled, true);
    assert.equal(policy.paused, false);
    assert.equal(policy.preferenceSource, 'administrator');
    assert.equal(await contentHasEligibleAccount(item._id), true);
    assert.equal(await UgcHistoricalCollection.countDocuments({ accountId: account._id }), 0);
  });

  test('requires Super Admin preview and rejects unauthorized or invalid confirmation tokens', async () => {
    const owner = await makeCreator('Protected Account');
    const account = await makeAccount(owner, 'instagram', 'protected');
    const denied = await request('/api/admin/ugc/account-lifecycle/preview', {
      token: tokenFor(admin), method: 'POST', body: { accountId: String(account._id) },
    });
    assert.equal(denied.status, 403);
    const invalid = await request('/api/admin/ugc/account-lifecycle/preview', {
      token: tokenFor(superAdmin), method: 'POST', body: { accountId: 'invalid' },
    });
    assert.equal(invalid.status, 400);
    const previewResponse = await request('/api/admin/ugc/account-lifecycle/preview', {
      token: tokenFor(superAdmin), method: 'POST', body: { accountId: String(account._id) },
    });
    assert.equal(previewResponse.status, 200);
    const preview = previewResponse.body.preview;
    const deniedOperator = await request('/api/admin/ugc/account-lifecycle/confirm', {
      token: tokenFor(admin), method: 'POST', body: {
        accountId: preview.accountId,
        confirmationKey: preview.confirmationKey,
      },
    });
    assert.equal(deniedOperator.status, 403);
    const missingToken = await request('/api/admin/ugc/account-lifecycle/confirm', {
      token: tokenFor(superAdmin), method: 'POST', body: {
        accountId: preview.accountId,
        confirmationKey: 'short',
      },
    });
    assert.equal(missingToken.status, 400);
    assert.equal(await UgcAccountDeletion.countDocuments({}), 0);
  });

  test('rejects stale previews, protects shared content, resumes safely, and completes idempotently', async () => {
    const owner = await makeCreator('Two platform creator');
    const target = await makeAccount(owner, 'instagram', 'target_ig');
    const unrelatedYoutube = await makeAccount(owner, 'youtube', 'UCtarget000000000000000001');
    const collaborator = await makeCreator('Collaborating creator');
    const otherAccount = await makeAccount(collaborator, 'instagram', 'collaborator_ig');
    await accountMetric(target);

    const shared = await makeContent('instagram', 'shared-collaboration-post');
    await link(target, shared, 'collaboration');
    await link(otherAccount, shared, 'collaboration');
    await contentMetric(target, shared);
    await contentMetric(otherAccount, shared);
    const sharedAttempt = await attempt(shared);
    const sharedClassification = await classification(shared, sharedAttempt);

    const orphan = await makeContent('instagram', 'target-only-post');
    await link(target, orphan);
    await contentMetric(target, orphan);
    const orphanAttempt = await attempt(orphan);
    const orphanClassification = await classification(orphan, orphanAttempt);
    const recovery = await UgcMediaRecovery.create({
      contentId: orphan._id,
      platformContentId: orphan.platformContentId,
      state: 'recovered',
      estimatedUsd: 0.02,
      confirmedUsd: 0.02,
      chargeState: 'confirmed',
    });
    const spendEntry = await UgcClassificationSpendEntry.create({
      contentId: orphan._id,
      platformContentId: orphan.platformContentId,
      dayKey: '2026-12-07',
      monthKey: '2026-12',
      reservedUnits: 2000000,
      state: 'settled',
      phase: 'paid_risk',
    });
    const privacyRequest = await UgcDataDeletionRequest.create({
      requestKey: 'privacy-request-lifecycle-preserved',
      requesterId: admin._id,
      creatorId: owner._id,
      accountId: target._id,
      platform: 'instagram',
      scope: 'stored_api_data',
      status: 'verification_required',
      recordedAt: new Date(),
      dueAt: new Date(Date.now() + 30 * 86400_000),
    });

    const firstPreviewResponse = await request('/api/admin/ugc/account-lifecycle/preview', {
      token: tokenFor(superAdmin), method: 'POST', body: { accountId: String(target._id) },
    });
    const firstPreview = firstPreviewResponse.body.preview;
    assert.equal(firstPreview.counts.willDelete.contentAssociations, 2);
    assert.equal(firstPreview.counts.willDelete.accountContentMetricSnapshots, 2);
    assert.equal(firstPreview.counts.willDelete.accountMetricSnapshots, 1);
    assert.equal(firstPreview.counts.willDelete.orphanContent, 1);
    assert.equal(firstPreview.counts.willDelete.orphanClassifications, 1);
    assert.equal(firstPreview.counts.willDelete.orphanClassificationAttempts, 1);
    assert.equal(firstPreview.counts.retained.sharedContent, 1);
    assert.equal(firstPreview.counts.retained.sharedClassifications, 1);
    assert.equal(firstPreview.counts.retained.mediaRecoveryRecords, 1);
    assert.equal(firstPreview.counts.retained.classificationFinancialLedgerEntries, 1);
    assert.equal(firstPreview.counts.retained.privacyRequests, 1);
    assert.equal('accountId' in firstPreview.identity, false);

    await UgcCreatorAccount.updateOne({ _id: target._id }, { $set: { managementNotes: 'Changed after preview' } });
    const stale = await request('/api/admin/ugc/account-lifecycle/confirm', {
      token: tokenFor(superAdmin), method: 'POST', body: {
        accountId: firstPreview.accountId,
        confirmationKey: firstPreview.confirmationKey,
      },
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'stale_confirmation');
    assert.equal(await UgcAccountDeletion.countDocuments({}), 0);

    const freshPreviewResponse = await request('/api/admin/ugc/account-lifecycle/preview', {
      token: tokenFor(superAdmin), method: 'POST', body: { accountId: String(target._id) },
    });
    const freshPreview = freshPreviewResponse.body.preview;
    const confirmed = await request('/api/admin/ugc/account-lifecycle/confirm', {
      token: tokenFor(superAdmin), method: 'POST', body: {
        accountId: freshPreview.accountId,
        confirmationKey: freshPreview.confirmationKey,
      },
    });
    assert.equal(confirmed.status, 202);
    assert.equal((await UgcCreatorAccount.findById(target._id)).deletionStatus, 'requested');
    const operational = await require('../services/ugc/creatorService').listAccounts(String(target.creatorId), {});
    assert.ok(operational.accounts.every((row) => row.id !== String(target._id)));

    assert.equal((await UgcCreatorAccount.findById(unrelatedYoutube._id)).status, 'active');

    let deletion = confirmed.body.deletion;
    const deletionId = deletion.id;
    const oldPoll = await request(`/api/admin/ugc/account-lifecycle/deletions/${deletion.id}/advance`, {
      token: tokenFor(superAdmin), method: 'POST', body: {},
    });
    assert.equal(oldPoll.status, 400);
    assert.equal((await UgcAccountDeletion.findById(deletion.id)).status, 'requested');
    for (let attemptIndex = 0; deletion.status !== 'completed' && attemptIndex < 12; attemptIndex += 1) {
      await dispatchPendingDeletions();
      deletion = await UgcAccountDeletion.findById(deletionId).lean();
      assert.notEqual(deletion.status, 'blocked', JSON.stringify({ code: deletion.failureCode, phase: deletion.phase, removedCounts: deletion.removedCounts }));
    }
    assert.equal(deletion.status, 'completed');
    assert.equal(deletion.removedCounts.contentAssociations, 2);
    assert.equal(deletion.removedCounts.orphanContent, 1);
    assert.equal(deletion.removedCounts.orphanClassifications, 1);
    assert.equal(deletion.removedCounts.orphanClassificationAttempts, 1);

    assert.equal(await UgcCreator.countDocuments({ _id: owner._id }), 1);
    assert.equal(await UgcCreatorAccount.countDocuments({ _id: unrelatedYoutube._id, status: 'active', deletionStatus: null }), 1);
    const tombstone = await UgcCreatorAccount.findById(target._id).lean();
    assert.equal(tombstone.deletionStatus, 'completed');
    assert.equal(tombstone.platformAccountId, null);
    assert.equal(tombstone.handle, null);
    assert.equal(tombstone.verification, undefined);
    assert.equal(await UgcContent.countDocuments({ _id: shared._id }), 1);
    assert.equal(await UgcContentAssociation.countDocuments({ contentId: shared._id }), 1);
    assert.equal(await UgcContentClassification.countDocuments({ _id: sharedClassification._id }), 1);
    assert.equal(await UgcContentMetricSnapshot.countDocuments({ accountId: target._id }), 0);
    assert.equal(await UgcContentMetricSnapshot.countDocuments({ accountId: otherAccount._id }), 1);
    assert.equal(await UgcContent.countDocuments({ _id: orphan._id }), 0);
    assert.equal(await UgcContentClassification.countDocuments({ _id: orphanClassification._id }), 0);
    assert.equal(await UgcClassificationAttempt.countDocuments({ _id: orphanAttempt._id }), 0);
    assert.equal(await UgcMediaRecovery.countDocuments({ _id: recovery._id }), 1);
    assert.equal(await UgcClassificationSpendEntry.countDocuments({ _id: spendEntry._id }), 1);
    assert.equal(await UgcDataDeletionRequest.countDocuments({ _id: privacyRequest._id }), 1);
    assert.equal(await contentHasEligibleAccount(shared._id), true);

    const duplicate = await request('/api/admin/ugc/account-lifecycle/confirm', {
      token: tokenFor(superAdmin), method: 'POST', body: {
        accountId: freshPreview.accountId,
        confirmationKey: freshPreview.confirmationKey,
      },
    });
    assert.equal(duplicate.status, 202);
    assert.equal(duplicate.body.idempotent, true);
    assert.equal(duplicate.body.deletion.status, 'completed');
  });

  test('blocks on an in-flight orphan classification and resumes after it settles', async () => {
    const owner = await makeCreator('Pending work creator');
    const account = await makeAccount(owner, 'instagram', 'pending_work');
    const item = await makeContent('instagram', 'pending-work-post');
    await link(account, item);
    const runningAttempt = await attempt(item, 'processing');
    const previewResponse = await request('/api/admin/ugc/account-lifecycle/preview', {
      token: tokenFor(superAdmin), method: 'POST', body: { accountId: String(account._id) },
    });
    const preview = previewResponse.body.preview;
    const confirmed = await request('/api/admin/ugc/account-lifecycle/confirm', {
      token: tokenFor(superAdmin), method: 'POST', body: {
        accountId: preview.accountId,
        confirmationKey: preview.confirmationKey,
      },
    });
    assert.equal(confirmed.status, 202);
    const deletionId = confirmed.body.deletion.id;
    await dispatchPendingDeletions();
    const blocked = await UgcAccountDeletion.findById(deletionId).lean();
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.failureCode, 'work_in_flight');
    assert.equal(await UgcContent.countDocuments({ _id: item._id }), 1);

    await UgcClassificationAttempt.updateOne({ _id: runningAttempt._id }, { $set: { status: 'failed', submissionStarted: false } });
    const resume = await request(`/api/admin/ugc/account-lifecycle/deletions/${deletionId}/advance`, {
      token: tokenFor(superAdmin), method: 'POST', body: { resume: true },
    });
    assert.equal(resume.status, 200);
    assert.equal(resume.body.deletion.status, 'processing');
    assert.equal(await UgcContent.countDocuments({ _id: item._id }), 1);
    let current = resume.body.deletion;
    for (let attemptIndex = 0; current.status !== 'completed' && attemptIndex < 10; attemptIndex += 1) {
      await dispatchPendingDeletions();
      current = await UgcAccountDeletion.findById(deletionId).lean();
      assert.notEqual(current.status, 'blocked', JSON.stringify({ code: current.failureCode, phase: current.phase, removedCounts: current.removedCounts }));
    }
    assert.equal(current.status, 'completed');
    assert.equal(await UgcContent.countDocuments({ _id: item._id }), 0);
  });

  test('the scheduled dispatcher advances confirmed jobs, ignores unapproved rows, and backs off blocked jobs', async () => {
    const owner = await makeCreator('Scheduled deletion creator');
    const account = await makeAccount(owner, 'instagram', 'scheduled_delete');
    const item = await makeContent('instagram', 'scheduled-delete-post');
    await link(account, item);
    await contentMetric(account, item);
    await accountMetric(account);
    const runningAttempt = await attempt(item, 'processing');
    const previewResponse = await request('/api/admin/ugc/account-lifecycle/preview', {
      token: tokenFor(superAdmin), method: 'POST', body: { accountId: String(account._id) },
    });
    const preview = previewResponse.body.preview;
    const confirmed = await request('/api/admin/ugc/account-lifecycle/confirm', {
      token: tokenFor(superAdmin), method: 'POST', body: {
        accountId: preview.accountId,
        confirmationKey: preview.confirmationKey,
      },
    });
    assert.equal(confirmed.status, 202);
    const deletionId = confirmed.body.deletion.id;

    const unapprovedId = new mongoose.Types.ObjectId();
    await UgcAccountDeletion.collection.insertOne({
      _id: unapprovedId,
      previewId: new mongoose.Types.ObjectId(),
      accountId: new mongoose.Types.ObjectId(),
      creatorId: new mongoose.Types.ObjectId(),
      platform: 'instagram',
      scope: 'account',
      status: 'requested',
      requestedAt: new Date(),
      counts: {},
    });

    const dispatch = (now) => handleDispatchRequest({
      env: { UGC_ENABLED: 'true', UGC_DISPATCHER_ENABLED: 'true', UGC_SCHEDULED_SIMULATION: 'fixture' },
      now,
      invocationBudgetMs: 1000,
      functionBudgetMs: 1000,
      automationSettings: {
        automaticSyncEnabled: false,
        automaticClassificationEnabled: false,
        paused: { active: true },
        emergencyStop: { active: false },
      },
    });

    const now = new Date();
    const first = await dispatch(now);
    assert.equal(first.body.code, 'provider_execution_disabled');
    assert.equal(first.body.providerRequests, 0);
    assert.equal(first.body.accountDeletions.processed, 1);
    assert.equal(first.body.accountDeletions.results[0].id, deletionId);
    let deletion = await UgcAccountDeletion.findById(deletionId).lean();
    assert.equal(deletion.status, 'blocked');
    assert.equal(deletion.failureCode, 'work_in_flight');
    assert.ok(deletion.nextAttemptAt.getTime() >= now.getTime() + (5 * 60 * 1000));
    assert.equal(await UgcContent.countDocuments({ _id: item._id }), 1);
    assert.equal((await UgcAccountDeletion.findById(unapprovedId).lean()).status, 'requested');

    const repeated = await dispatch(new Date(now.getTime() + 60_000));
    assert.equal(repeated.body.accountDeletions.processed, 0);
    deletion = await UgcAccountDeletion.findById(deletionId).lean();
    assert.equal(deletion.retryCount, 1);

    await UgcClassificationAttempt.updateOne({ _id: runningAttempt._id }, { $set: { status: 'failed', submissionStarted: false } });
    const dueAt = new Date(deletion.nextAttemptAt.getTime() + 1000);
    await Promise.all([
      dispatchPendingDeletions({ now: dueAt, limit: 1 }),
      dispatchPendingDeletions({ now: dueAt, limit: 1 }),
    ]);
    deletion = await UgcAccountDeletion.findById(deletionId).lean();
    assert.equal(deletion.status, 'processing');
    assert.equal(deletion.leaseExpiresAt, null);

    let scheduledAt = new Date(dueAt.getTime() + 1000);
    for (let attemptIndex = 0; deletion.status !== 'completed' && attemptIndex < 10; attemptIndex += 1) {
      const resumed = await dispatch(scheduledAt);
      assert.equal(resumed.body.accountDeletions.processed, 1);
      deletion = await UgcAccountDeletion.findById(deletionId).lean();
      if (deletion.status === 'completed') break;
      if (deletion.status === 'blocked') scheduledAt = new Date(deletion.nextAttemptAt.getTime() + 1000);
      else scheduledAt = new Date(scheduledAt.getTime() + 1000);
    }
    assert.equal(deletion.status, 'completed');
    assert.equal(deletion.removedCounts.contentMetricSnapshots, 1);
    assert.equal(deletion.removedCounts.accountMetricSnapshots, 1);
    assert.equal(await UgcContent.countDocuments({ _id: item._id }), 0);
  });

  async function previewFor(account) {
    const response = await request('/api/admin/ugc/account-lifecycle/preview', {
      token: tokenFor(superAdmin), method: 'POST', body: { accountId: String(account._id) },
    });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body.preview;
  }

  function confirm(preview, adminUser = superAdmin, accountId = preview.accountId) {
    return request('/api/admin/ugc/account-lifecycle/confirm', {
      token: tokenFor(adminUser), method: 'POST', body: {
        accountId, confirmationKey: preview.confirmationKey,
      },
    });
  }

  test('binds preview and replay to the authorizing administrator, account, and expiry', async () => {
    const owner = await makeCreator('Preview ownership');
    const account = await makeAccount(owner, 'instagram', 'owner_bound');
    const other = await makeAccount(owner, 'instagram', 'account_bound');
    const preview = await previewFor(account);
    assert.equal((await confirm(preview, secondSuperAdmin)).status, 409);
    assert.equal((await confirm(preview, superAdmin, String(other._id))).status, 409);
    await UgcAccountDeletionPreview.updateOne({ accountId: account._id }, { $set: { expiresAt: new Date(0) } });
    assert.equal((await confirm(preview)).status, 409);
    assert.equal(await UgcAccountDeletion.countDocuments(), 0);
    const fresh = await previewFor(account);
    const results = await Promise.all([confirm(fresh), confirm(fresh)]);
    assert.ok(results.every((response) => response.status === 202));
    assert.equal(results[0].body.deletion.id, results[1].body.deletion.id);
    assert.equal(await UgcAccountDeletion.countDocuments(), 1);
    assert.equal((await confirm(fresh, secondSuperAdmin)).status, 409);
  });

  test('cancels abandoned pending work and polls a submitted run without starting a replacement', async () => {
    const owner = await makeCreator('Outstanding work');
    const account = await makeAccount(owner, 'instagram', 'outstanding');
    const synchronization = await UgcSynchronization.create({
      accountId: account._id, creatorId: owner._id, platform: 'instagram',
      intent: 'scheduled', scope: 'full', status: 'pending',
    });
    const submitted = await UgcProviderExecution.create({
      accountId: account._id, creatorId: owner._id, platform: 'instagram',
      operation: 'instagram_profile', provider: 'fixture-actor', idempotencyKey: 'verified-provider-submission',
      status: 'submitted', providerRunId: 'existing-run', submittedAt: new Date(),
      estimatedUsd: 0, estimatedQuotaUnits: 0, maxApprovedUsd: 0,
      request: { profileUrl: 'https://www.instagram.com/outstanding/' },
      createdBy: superAdmin._id, updatedBy: superAdmin._id,
    });
    const preview = await previewFor(account);
    const confirmed = await confirm(preview);
    assert.equal(confirmed.status, 202);
    const id = confirmed.body.deletion.id;
    await dispatchPendingDeletions();
    let job = await UgcAccountDeletion.findById(id).lean();
    assert.equal(job.status, 'blocked');
    assert.equal(job.blockers.providers, 1);
    assert.equal((await UgcSynchronization.findById(synchronization._id)).status, 'cancelled');
    assert.equal((await UgcProviderExecution.findById(submitted._id)).status, 'submitted');

    const calls = [];
    await reconcileDeletionProviders(id, {
      async recoverInterrupted(scope) { calls.push(['recover', String(scope.accountId)]); },
      async pollDue(scope) {
        calls.push(['poll', String(scope.accountId)]);
        await UgcProviderExecution.updateOne({ _id: submitted._id }, { $set: { status: 'succeeded', chargeState: 'known' } });
      },
    });
    assert.deepEqual(calls, [['recover', String(account._id)], ['poll', String(account._id)]]);
    await dispatchPendingDeletions({ now: job.nextAttemptAt });
    job = await UgcAccountDeletion.findById(id).lean();
    assert.equal(job.phase, 'account_records');
    assert.equal(job.leaseToken, null);
  });

  test('defers exhausted invocation budgets, reclaims expired leases, and removes metric-only orphans', async () => {
    const owner = await makeCreator('Metric-only deletion');
    const account = await makeAccount(owner, 'instagram', 'metric_only');
    const item = await makeContent('instagram', 'metric-only-orphan');
    await contentMetric(account, item);
    const confirmed = await confirm(await previewFor(account));
    const id = confirmed.body.deletion.id;
    const forbidden = await withAccountWrite(account._id, () => assert.fail('a stale writer reached persistence'));
    assert.equal(forbidden, null);
    const deferred = await dispatchPendingDeletions({ deadline: Date.now() - 1 });
    assert.equal(deferred.processed, 0);
    await UgcAccountDeletion.updateOne({ _id: id }, { $set: { leaseToken: 'abandoned', leaseExpiresAt: new Date(0) } });
    for (let pass = 0; pass < 8; pass += 1) await dispatchPendingDeletions();
    const job = await UgcAccountDeletion.findById(id).lean();
    assert.equal(job.status, 'completed');
    assert.equal(job.removedCounts.contentMetricSnapshots, 1);
    assert.equal(job.removedCounts.orphanContent, 1);
    assert.equal(await UgcContent.countDocuments({ _id: item._id }), 0);
  });

  test('fails final integrity verification when account data is still present', async () => {
    const owner = await makeCreator('Integrity guard');
    const account = await makeAccount(owner, 'instagram', 'integrity_guard');
    const confirmed = await confirm(await previewFor(account));
    const id = confirmed.body.deletion.id;
    await UgcAccountDeletion.updateOne({ _id: id }, { $set: { phase: 'final_checks' } });
    await accountMetric(account);
    await dispatchPendingDeletions();
    const job = await UgcAccountDeletion.findById(id).lean();
    assert.equal(job.status, 'failed');
    assert.equal(job.failureCode, 'integrity_check_failed');
    assert.equal(job.nextAttemptAt, null);
    assert.equal((await dispatchPendingDeletions()).processed, 0);
    assert.equal((await UgcCreatorAccount.findById(account._id)).deletionStatus, 'requested');
  });

  test('does not grant UGC directory access to administrators without the section', async () => {
    const response = await request('/api/admin/ugc/account-lifecycle/accounts', { token: tokenFor(outsider) });
    assert.equal(response.status, 403);
    assert.equal(response.body.code, 'section_forbidden');
  });
});
