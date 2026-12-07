'use strict';

process.env.ADMIN_JWT_SECRET = 'ugc-auto-onboarding-secret';
process.env.UGC_ENABLED = 'true';

const { describe, test, before, after, beforeEach } = require('node:test');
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
const UgcHistoricalCollection = require('../models/UgcHistoricalCollection');
const UgcSyncPolicy = require('../models/UgcSyncPolicy');
const UgcSynchronization = require('../models/UgcSynchronization');
const UgcClassificationAttempt = require('../models/UgcClassificationAttempt');
const UgcContent = require('../models/UgcContent');
const UgcContentAssociation = require('../models/UgcContentAssociation');
const UgcContentClassification = require('../models/UgcContentClassification');
const UgcProviderExecution = require('../models/UgcProviderExecution');
const ugcAdminRoutes = require('../routes/ugcAdminRoutes');
const { enqueueHistoricalClassification } = require('../services/ugc/classification/historicalQueue');
const { createInstagramAdapter, PRIMARY_ACTOR } = require('../services/ugc/providers/instagram/adapter');
const { createExecutionEngine } = require('../services/ugc/execution/engine');
const { issueOperatorGrant } = require('../services/ugc/operations/permissions');
const { registerInfluencer } = require('../services/ugc/onboarding/registration');
const { configureSchedule } = require('../services/ugc/onboarding/schedule');
const { finalizeAutomaticOnboarding } = require('../services/ugc/onboarding/finalize');
const { approveVerification } = require('../services/ugc/onboarding/execute');
const { advanceHistoricalCollections } = require('../services/ugc/historical/worker');
const { handleDispatchRequest, setScheduledSimulation } = require('../services/ugc/sync/scheduledHttp');

const admins = new Map();
const originalFindById = Admin.findById;
Admin.findById = (id) => Promise.resolve(admins.get(String(id)) || null);

function makeAdmin(sectionAccess) {
  const admin = { _id: new mongoose.Types.ObjectId(), isSuperAdmin: false, sectionAccess };
  admins.set(String(admin._id), admin);
  return admin;
}

const operator = makeAdmin(['ugc']);

function tokenFor(admin) {
  return jwt.sign({ adminId: String(admin._id) }, process.env.ADMIN_JWT_SECRET);
}

let baseUrl;
let server;
let mongo;

function request(urlPath, { token, method = 'GET', body } = {}) {
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(`${baseUrl}${urlPath}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

let globalRunSeq = 0;

function makeMockProvider({ failProfile = false, posts = 4, restricted = false, countField = { postsCount: posts }, privacyField = { private: restricted }, pid = '9900112233' } = {}) {
  const calls = { profile: 0, history: 0 };
  const datasets = new Map();
  const feed = Array.from({ length: posts }, (_, index) => {
    const id = `hist-post-${pid}-${index}`;
    return {
      id,
      type: index % 2 === 0 ? 'Video' : 'Image',
      ownerId: pid,
      ownerUsername: 'auto.creator',
      caption: `Post ${index} #study`,
      likesCount: 10 + index,
      commentsCount: 1,
      timestamp: new Date(Date.parse('2026-12-01T00:00:00.000Z') - index * 86400000).toISOString(),
      url: `https://www.instagram.com/p/${id}/`,
      displayUrl: `https://cdn.example.test/${id}.jpg`,
    };
  });

  const requestFn = async (options) => {
    const body = options.body || {};
    if (options.method === 'POST') {
      globalRunSeq += 1;
      const runId = `run-${globalRunSeq}`;
      const dsId = `ds-${runId}`;
      const url = Array.isArray(body.directUrls) ? body.directUrls[0] : '';
      const isProfile = body.resultsType === 'details';
      if (isProfile) {
        calls.profile += 1;
        if (failProfile) {
          return { status: 500, body: { error: { message: 'Upstream failure' } } };
        }
        datasets.set(dsId, [{
          id: pid,
          username: url.replace(/^https:\/\/www\.instagram\.com\//, '').replace(/\/$/, ''),
          fullName: 'Auto Creator',
          biography: 'Bio',
          followersCount: 12000,
          followsCount: 120,
          ...countField,
          ...privacyField,
        }]);
        return {
          status: 201,
          body: { data: { id: runId, status: 'SUCCEEDED', defaultDatasetId: dsId, usageTotalUsd: 0.001 } },
        };
      }
      calls.history += 1;
      const cutoff = body.onlyPostsOlderThan ? Date.parse(`${body.onlyPostsOlderThan}T00:00:00.000Z`) : null;
      const slice = feed.filter((item) => !cutoff || Date.parse(item.timestamp) < cutoff).slice(0, Number(body.resultsLimit || 20));
      datasets.set(dsId, slice);
      return {
        status: 201,
        body: { data: { id: runId, status: 'SUCCEEDED', defaultDatasetId: dsId, usageTotalUsd: 0.002 } },
      };
    }
    const dsMatch = String(options.path || '').match(/datasets\/(ds-run-\d+)/);
    if (dsMatch) {
      return { status: 200, body: datasets.get(dsMatch[1]) || [] };
    }
    return { status: 200, body: { data: { status: 'SUCCEEDED', usageTotalUsd: 0.002 } } };
  };

  const instagram = createInstagramAdapter({ request: requestFn });
  const engine = createExecutionEngine({
    dailyLimitUsd: 5,
    dailyQuotaUnits: 0,
    instagram,
    invocationBudgetMs: 25000,
  });
  return { engine, calls };
}

describe('UGC 4-step automatic onboarding & historical finalization', { timeout: 120000, concurrency: 1 }, () => {
  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_auto_onboarding_test' });
    const app = express();
    app.use(express.json());
    app.use('/api/admin/ugc', ugcAdminRoutes);
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    setScheduledSimulation(null);
    Admin.findById = originalFindById;
    if (server) await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  beforeEach(async () => {
    setScheduledSimulation(null);
    const collections = await mongoose.connection.db.collections();
    await Promise.all(collections.map((c) => c.deleteMany({})));
    await issueOperatorGrant({
      adminId: operator._id,
      issuedBy: operator._id,
      permissions: ['manage_creators', 'verify_accounts', 'request_synchronization', 'manage_schedules'],
    });
  });

  test('failed verification never starts historical collection or enables automatic sync', async () => {
    const reg = await request('/api/admin/ugc/influencers', {
      token: tokenFor(operator),
      method: 'POST',
      body: {
        identity: 'fail.creator',
        displayName: 'Fail Creator',
        autoOnboarding: true,
        automaticSynchronization: true,
        classifyAfterCollection: true,
        initialCollectionMode: 'historical',
      },
    });
    assert.equal(reg.status, 201);
    const accountId = reg.body.account.id;

    const { engine } = makeMockProvider({ failProfile: true });
    const verified = await approveVerification(operator._id, accountId, { engine });
    assert.equal(verified.ok, false);

    assert.equal(await UgcHistoricalCollection.countDocuments({ accountId }), 0);
    assert.equal(await UgcSyncPolicy.countDocuments({ accountId }), 0);
    const acc = await UgcCreatorAccount.findById(accountId).lean();
    assert.equal(acc.onboardingStage, 'verification_failed');
    assert.equal(acc.autoOnboarding.finalizationStatus, 'pending');
  });

  test('successful verification auto-finalizes historical collection, classification, and twice-daily sync without extra manual steps', async () => {
    const reg = await request('/api/admin/ugc/influencers', {
      token: tokenFor(operator),
      method: 'POST',
      body: {
        identity: 'auto.creator',
        displayName: 'Auto Creator',
        tags: ['neet', 'jee'],
        priority: 'high',
        autoOnboarding: true,
        automaticSynchronization: true,
        classifyAfterCollection: true,
        initialCollectionMode: 'historical',
      },
    });
    assert.equal(reg.status, 201);
    assert.equal(reg.body.providerRequests, 0);
    assert.equal(reg.body.account.initialCollectionMode, 'historical');
    assert.equal(reg.body.account.autoOnboarding.enabled, true);
    assert.equal(reg.body.account.autoOnboarding.finalizationStatus, 'pending');
    const accountId = reg.body.account.id;

    const { engine, calls } = makeMockProvider({ posts: 4, pid: '17841400001001' });
    const res = await approveVerification(operator._id, accountId, { engine });
    assert.equal(res.ok, true);
    assert.equal(calls.profile, 1);
    assert.equal(calls.history, 0); // Verification only verifies; dispatcher advances batches cleanly!
    assert.ok(res.autoFinalization);
    assert.equal(res.autoFinalization.finalizationStatus, 'completed');

    // Exactly 1 historical job authorized with classifyAfterCollection: true and actor as confirmedBy
    const jobs = await UgcHistoricalCollection.find({ accountId }).lean();
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].status, 'authorized');
    assert.equal(jobs[0].classifyAfterCollection, true);
    assert.equal(String(jobs[0].authorization.approvedBy), String(operator._id));

    // Twice-daily automatic sync enabled
    const policy = await UgcSyncPolicy.findOne({ accountId }).lean();
    assert.equal(policy.enabled, true);
    assert.equal(policy.paused, false);
    assert.equal(policy.cadence, 'twice_daily_ist');
    assert.equal(policy.maxContentItems, 5); // Recurring sync still stays latest-five

    // Repeated finalization / callbacks are idempotent
    const second = await finalizeAutomaticOnboarding(accountId, { actorId: operator._id });
    assert.equal(second.ok, true);
    assert.equal(second.alreadyFinalized, true);
    assert.equal(await UgcHistoricalCollection.countDocuments({ accountId }), 1);

    // Dispatcher advances historical collection cleanly outside browser session and queues classification incrementally
    const tick = await advanceHistoricalCollections({ engine, workerId: 'test-worker' });
    assert.equal(tick.ok, true);
    assert.equal(calls.history, 1);
    assert.equal(await UgcContent.countDocuments({}), 4);
    assert.equal(await UgcClassificationAttempt.countDocuments({}), 4);

    // Calling status endpoint reflects true collected + classification summary counts cleanly with 0 provider calls
    const statusRes = await request(`/api/admin/ugc/influencers/${accountId}/status`, { token: tokenFor(operator) });
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.body.providerRequests, 0);
    assert.equal(statusRes.body.classificationSummary.totalPosts, 4);
    assert.equal(statusRes.body.classificationSummary.queued, 4);
    assert.equal(statusRes.body.historical.progress.stored, 4);
  });

  for (const scenario of [
    { name: 'missing count', countField: {}, expected: null },
    { name: 'null count', countField: { postsCount: null }, expected: null },
    { name: 'zero count', countField: { postsCount: 0 }, expected: 0 },
    { name: 'valid count', countField: { postsCount: 4 }, expected: 4 },
    { name: 'unconfirmed visibility', countField: {}, expected: null, privacyField: {}, blockedFor: 'profile_visibility_unconfirmed' },
    { name: 'private alias', countField: {}, expected: null, privacyField: { isPrivate: true } },
    { name: 'restricted profile', countField: {}, expected: null, privacyField: { private: true } },
  ]) {
    test(`verification keeps ${scenario.name} distinct when finalizing historical collection`, async () => {
      const reg = await registerInfluencer(operator._id, { identity: 'auto.creator', autoOnboarding: true });
      const accountId = reg.account.id;
      const { engine, calls } = makeMockProvider(scenario);
      const result = await approveVerification(operator._id, accountId, { engine });
      assert.equal(result.ok, true);
      const account = await UgcCreatorAccount.findById(accountId).lean();
      assert.equal(account.verification.mediaCount, scenario.expected);
      const job = await UgcHistoricalCollection.findOne({ accountId }).lean();
      if (scenario.blockedFor) {
        assert.equal(account.verification.publicAccessibility, 'unknown');
        assert.equal(account.autoOnboarding.finalizationCode, scenario.blockedFor);
        assert.equal(job, null);
      } else if (scenario.privacyField) {
        assert.equal(account.verification.publicAccessibility, 'restricted');
        assert.equal(account.autoOnboarding.finalizationCode, 'restricted_profile');
        assert.equal(job, null);
      } else if (scenario.expected === 0) {
        assert.equal(account.autoOnboarding.finalizationCode, 'no_public_posts');
        assert.equal(job, null);
      } else {
        assert.equal(job.status, 'authorized');
        assert.equal(job.providerReportedPosts, scenario.expected);
        assert.equal(job.estimate.scopeItems, scenario.expected);
        if (scenario.expected === null) assert.equal(job.estimate.estimatedUsd, null);
      }
      assert.deepEqual(calls, { profile: 1, history: 0 });
    });
  }

  test('explicit automatic synchronization OFF stays disabled while historical collection & classification still run', async () => {
    const reg = await request('/api/admin/ugc/influencers', {
      token: tokenFor(operator),
      method: 'POST',
      body: {
        identity: 'syncoff.creator',
        displayName: 'Sync Off Creator',
        autoOnboarding: true,
        automaticSynchronization: false,
        classifyAfterCollection: true,
        initialCollectionMode: 'historical',
      },
    });
    assert.equal(reg.status, 201);
    const accountId = reg.body.account.id;

    // Explicit OFF stored immediately before verification
    const prePolicy = await UgcSyncPolicy.findOne({ accountId }).lean();
    assert.equal(prePolicy.enabled, false);
    assert.equal(prePolicy.preferenceSource, 'administrator');

    const { engine } = makeMockProvider({ posts: 3, pid: '17841400001002' });
    const ver = await approveVerification(operator._id, accountId, { engine });
    assert.equal(ver.ok, true);

    const postPolicy = await UgcSyncPolicy.findOne({ accountId }).lean();
    assert.equal(postPolicy.enabled, false);
    assert.equal(postPolicy.preferenceSource, 'administrator');

    const jobs = await UgcHistoricalCollection.find({ accountId }).lean();
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].status, 'authorized');
    assert.equal(jobs[0].classifyAfterCollection, true);
  });

  test('recovers a legacy missing-count block via dispatcher without re-verification or duplicate jobs', async () => {
    // 1. Legacy existing account without autoOnboarding -> untouched by reconciliation
    const legacy = await registerInfluencer(operator._id, { identity: 'legacy.account', displayName: 'Legacy' });
    await UgcCreatorAccount.updateOne(
      { _id: legacy.account.id },
      { $set: { identityStatus: 'verified', platformAccountId: '17841400009991', onboardingStage: 'verified' } },
    );

    // 2. Verified autoOnboarding account stuck in pending finalization (e.g. crash/timeout after verify)
    const stuck = await registerInfluencer(operator._id, {
      identity: 'stuck.account',
      displayName: 'Stuck Account',
      autoOnboarding: true,
      automaticSynchronization: true,
    });
    await UgcCreatorAccount.updateOne(
      { _id: stuck.account.id },
      {
        $set: {
          identityStatus: 'verified',
          platformAccountId: '17841400009992',
          onboardingStage: 'verified',
          verification: { mediaCount: null, publicAccessibility: 'public', displayName: 'Stuck Account' },
          'autoOnboarding.finalizationStatus': 'blocked',
          'autoOnboarding.finalizationCode': 'post_count_unavailable',
        },
      },
    );

    // 3. Intentionally cancelled historical collection -> must NOT be recreated
    const cancelledAcc = await registerInfluencer(operator._id, {
      identity: 'cancelled.account',
      displayName: 'Cancelled Account',
      autoOnboarding: true,
    });
    await UgcCreatorAccount.updateOne(
      { _id: cancelledAcc.account.id },
      {
        $set: {
          identityStatus: 'verified',
          platformAccountId: '17841400009993',
          onboardingStage: 'verified',
          verification: { mediaCount: null, publicAccessibility: 'public' },
          'autoOnboarding.finalizationStatus': 'blocked',
          'autoOnboarding.finalizationCode': 'post_count_unavailable',
        },
      },
    );
    await UgcHistoricalCollection.create({
      accountId: cancelledAcc.account.id,
      creatorId: cancelledAcc.account.creatorId,
      requestedBy: operator._id,
      status: 'cancelled',
      completedAt: new Date(),
      createdAt: new Date(Date.now() + 1000),
    });

    // This fixture represents the legacy normalization defect for the reported registration.
    const privateAcc = await registerInfluencer(operator._id, {
      identity: 'private.legacy',
      displayName: 'Private legacy account',
      autoOnboarding: true,
    });
    await UgcCreatorAccount.updateOne({ _id: privateAcc.account.id }, { $set: {
      identityStatus: 'verified',
      platformAccountId: '50111942665',
      onboardingStage: 'active',
      verification: { mediaCount: null, publicAccessibility: 'public' },
      'autoOnboarding.finalizationStatus': 'blocked',
      'autoOnboarding.finalizationCode': 'post_count_unavailable',
    } });
    await configureSchedule(operator._id, stuck.account.id, { cadence: 'manual_only', enabled: false });
    const { engine, calls } = makeMockProvider({ posts: 2, pid: '17841400009992' });
    setScheduledSimulation({ engine, historicalEngine: engine, now: () => new Date('2026-12-07T12:00:00.000Z') });
    const dispatchRes = await handleDispatchRequest({
      env: { ...process.env, UGC_DISPATCHER_ENABLED: 'true', UGC_SCHEDULED_SIMULATION: 'fixture' },
      engine,
      historicalEngine: engine,
      migrate: false,
    });
    assert.equal(dispatchRes.status, 200);

    // Legacy untouched
    assert.equal(await UgcHistoricalCollection.countDocuments({ accountId: legacy.account.id }), 0);
    // Cancelled untouched (not recreated!)
    assert.equal(await UgcHistoricalCollection.countDocuments({ accountId: cancelledAcc.account.id }), 1);
    const cancelledJob = await UgcHistoricalCollection.findOne({ accountId: cancelledAcc.account.id }).lean();
    assert.equal(cancelledJob.status, 'cancelled');
    // Stuck account auto-reconciled AND executed cleanly!
    const stuckAcc = await UgcCreatorAccount.findById(stuck.account.id).lean();
    assert.equal(stuckAcc.autoOnboarding.finalizationStatus, 'completed');
    const stuckJobs = await UgcHistoricalCollection.find({ accountId: stuck.account.id }).lean();
    assert.equal(stuckJobs.length, 1);
    assert.equal(stuckJobs[0].status, 'partially_completed');
    assert.equal(stuckJobs[0].stopReason, 'feed_exhausted');
    assert.equal(stuckJobs[0].providerReportedPosts, null);
    assert.equal(await UgcClassificationAttempt.countDocuments({}), 2);
    assert.equal(calls.profile, 0);
    const corrected = await UgcCreatorAccount.findById(privateAcc.account.id).lean();
    assert.equal(corrected.verification.publicAccessibility, 'restricted');
    assert.equal(corrected.autoOnboarding.finalizationCode, 'restricted_profile');
    assert.equal(await UgcHistoricalCollection.countDocuments({ accountId: privateAcc.account.id }), 0);
    assert.equal((await UgcSyncPolicy.findOne({ accountId: stuck.account.id }).lean()).enabled, false);
    await finalizeAutomaticOnboarding(stuck.account.id);
    assert.equal(await UgcHistoricalCollection.countDocuments({ accountId: stuck.account.id }), 1);
    assert.equal(stuckJobs[0].classifyAfterCollection, true);
  });

  test('safe retry endpoint finalizes an account blocked temporarily during emergency pause', async () => {
    const reg = await registerInfluencer(operator._id, {
      identity: 'retry.account',
      displayName: 'Retry Account',
      autoOnboarding: true,
    });
    const accountId = reg.account.id;
    const { engine } = makeMockProvider({ posts: 2, pid: '17841400008881' });

    process.env.UGC_EMERGENCY_PAUSE = 'true';
    const ver = await approveVerification(operator._id, accountId, { engine, env: process.env });
    assert.equal(ver.ok, true);
    assert.equal(ver.autoFinalization.finalizationStatus, 'failed');
    assert.equal(await UgcHistoricalCollection.countDocuments({ accountId }), 0);

    delete process.env.UGC_EMERGENCY_PAUSE;
    const retry = await request(`/api/admin/ugc/influencers/${accountId}/finalize`, {
      token: tokenFor(operator),
      method: 'POST',
      body: {},
    });
    assert.equal(retry.status, 200);
    assert.equal(retry.body.finalizationStatus, 'completed');
    assert.equal(await UgcHistoricalCollection.countDocuments({ accountId }), 1);
  });

  test('historical collection yields safely when a recurring sync is active on the same account', async () => {
    const reg = await registerInfluencer(operator._id, {
      identity: 'coexist.account',
      displayName: 'Coexist Account',
      autoOnboarding: true,
    });
    const { engine, calls } = makeMockProvider({ posts: 2, pid: '17841400007771' });
    await approveVerification(operator._id, reg.account.id, { engine });

    await UgcSynchronization.create({
      accountId: reg.account.id,
      creatorId: reg.account.creatorId,
      platform: 'instagram',
      scope: 'content',
      intent: 'scheduled',
      idempotencyKey: 'coexist-sync-1',
      status: 'processing',
      createdBy: operator._id,
      updatedBy: operator._id,
    });

    const tick = await advanceHistoricalCollections({ engine, workerId: 'coexist-worker' });
    assert.equal(calls.history, 0);
    assert.equal(tick.results[0].code, 'synchronization_in_progress');
  });

  test('skips already-classified content in historical queueing and preserves YouTube & accountless creator isolation', async () => {
    const execId = new mongoose.Types.ObjectId();
    const now = new Date('2026-12-01T00:00:00.000Z');
    const content = await UgcContent.create({
      schemaVersion: 1,
      platform: 'instagram',
      platformContentId: 'ig-classified-1',
      contentType: 'reel',
      contentTypeAvailability: 'present',
      shortsClassification: { value: null, availability: 'unsupported' },
      title: { value: null, availability: 'missing' },
      caption: { value: 'Already classified post', availability: 'present' },
      description: { value: null, availability: 'missing' },
      permalink: { value: 'https://www.instagram.com/reel/CLASSIFIED1/', availability: 'present' },
      publishedAt: now,
      publishedAtAvailability: 'present',
      durationSeconds: { value: 25, availability: 'present' },
      firstDiscoveredAt: now,
      lastObservedAt: now,
      provider: 'apify/instagram-scraper',
      collectionSource: 'historical_backfill',
      firstSourceExecutionId: execId,
      lastSourceExecutionId: execId,
      fieldAvailability: {},
    });
    await UgcContentClassification.create({
      contentId: content._id,
      platform: 'instagram',
      platformContentId: 'ig-classified-1',
      version: 1,
      active: true,
      primaryGenre: 'education',
      presentationStyle: 'talking_head',
      promotionalIntent: 'organic',
      evidenceMode: 'caption',
      evidenceFingerprint: 'fp-classified-1',
      modelId: 'gemini-2.5-flash',
      taxonomyVersion: 'v1',
      promptVersion: 'v1',
      classifiedAt: new Date('2026-12-01T00:05:00.000Z'),
      explanation: 'Educational study tip.',
      status: 'classified',
      modelOutput: { primaryGenre: 'education' },
      sourceAttemptId: new mongoose.Types.ObjectId(),
    });

    const queueRes = await enqueueHistoricalClassification(content);
    assert.equal(queueRes.duplicate, true);
    assert.equal(queueRes.reason, 'already_classified');
    assert.equal(await UgcClassificationAttempt.countDocuments({ contentId: content._id }), 0);

    // Accountless creator creates zero Instagram accounts, historical jobs, or provider requests
    const creatorRes = await request('/api/admin/ugc/creators', {
      token: tokenFor(operator),
      method: 'POST',
      body: { displayName: 'Campus Partner', organizationName: 'NIT', notes: 'No social handle yet' },
    });
    assert.equal(creatorRes.status, 201);
    assert.equal(creatorRes.body.creator.displayName, 'Campus Partner');
    assert.equal(await UgcCreatorAccount.countDocuments({}), 0);

    // YouTube account stays manual / outside Instagram 4-step pipeline
    const ytAccRes = await request(`/api/admin/ugc/creators/${creatorRes.body.creator.id}/accounts`, {
      token: tokenFor(operator),
      method: 'POST',
      body: { profileUrl: 'https://www.youtube.com/@campusyt' },
    });
    assert.equal(ytAccRes.status, 201);
    assert.equal(ytAccRes.body.account.platform, 'youtube');
    const ytFin = await finalizeAutomaticOnboarding(ytAccRes.body.account.id, { actorId: operator._id });
    assert.equal(ytFin.skipped, true);

    // Instagram onboarding endpoint rejects non-Instagram YouTube profile URLs cleanly
    const ytInfRes = await request('/api/admin/ugc/influencers', {
      token: tokenFor(operator),
      method: 'POST',
      body: { identity: 'https://www.youtube.com/@campus_yt', displayName: 'Campus YT', autoOnboarding: true },
    });
    assert.equal(ytInfRes.status, 409);
    assert.equal(await UgcHistoricalCollection.countDocuments({}), 0);
    assert.equal(await UgcProviderExecution.countDocuments({}), 0);
  });

  test('calling finalization again or retrying never overwrites a subsequent explicit administrator sync preference', async () => {
    // Case A: Registered with automaticSynchronization: false, finalized, then admin enables sync ON
    const reg = await registerInfluencer(operator._id, {
      identity: 'admin.override.on',
      displayName: 'Admin Override On',
      autoOnboarding: true,
      automaticSynchronization: false,
    });
    const { engine } = makeMockProvider({ posts: 4, pid: '17841400006601' });
    const ver = await approveVerification(operator._id, reg.account.id, { engine });
    assert.equal(ver.autoFinalization.finalizationStatus, 'completed');

    let policy = await UgcSyncPolicy.findOne({ accountId: reg.account.id }).lean();
    assert.equal(policy.enabled, false);
    assert.equal(policy.cadence, 'manual_only');

    await configureSchedule(operator._id, reg.account.id, { cadence: 'twice_daily_ist', enabled: true });
    policy = await UgcSyncPolicy.findOne({ accountId: reg.account.id }).lean();
    assert.equal(policy.enabled, true);
    assert.equal(policy.cadence, 'twice_daily_ist');

    // Re-running finalization directly or via HTTP retry must NOT revert admin's later ON choice
    const again = await finalizeAutomaticOnboarding(reg.account.id, { actorId: operator._id });
    assert.equal(again.ok, true);
    assert.equal(again.alreadyFinalized, true);
    const httpAgain = await request(`/api/admin/ugc/influencers/${reg.account.id}/finalize`, {
      token: tokenFor(operator),
      method: 'POST',
      body: {},
    });
    assert.equal(httpAgain.status, 200);
    assert.equal(httpAgain.body.alreadyFinalized, true);

    policy = await UgcSyncPolicy.findOne({ accountId: reg.account.id }).lean();
    assert.equal(policy.enabled, true);
    assert.equal(policy.cadence, 'twice_daily_ist');
    assert.equal(policy.preferenceSource, 'administrator');

    // Case B: no_public_posts completed, admin subsequently pauses sync -> repeat finalize stays paused
    const emptyReg = await registerInfluencer(operator._id, {
      identity: 'noposts.override',
      displayName: 'No Posts Override',
      autoOnboarding: true,
      automaticSynchronization: true,
    });
    const { engine: emptyEngine } = makeMockProvider({ posts: 0, pid: '17841400006602' });
    const emptyVer = await approveVerification(operator._id, emptyReg.account.id, { engine: emptyEngine });
    assert.equal(emptyVer.autoFinalization.code, 'no_public_posts');
    await configureSchedule(operator._id, emptyReg.account.id, { cadence: 'twice_daily_ist', enabled: false, paused: true });
    const emptyAgain = await finalizeAutomaticOnboarding(emptyReg.account.id, { actorId: operator._id });
    assert.equal(emptyAgain.alreadyFinalized, true);
    const emptyPolicy = await UgcSyncPolicy.findOne({ accountId: emptyReg.account.id }).lean();
    assert.equal(emptyPolicy.paused, true);
    assert.equal(emptyPolicy.enabled, false);

    // Case C: Failed finalization while paused -> admin edits sync ON before retry -> retry keeps sync ON
    const retryReg = await registerInfluencer(operator._id, {
      identity: 'failed.override.retry',
      displayName: 'Failed Override Retry',
      autoOnboarding: true,
      automaticSynchronization: false,
    });
    const { engine: retryEngine } = makeMockProvider({ posts: 2, pid: '17841400006603' });
    process.env.UGC_EMERGENCY_PAUSE = 'true';
    const pausedVer = await approveVerification(operator._id, retryReg.account.id, { engine: retryEngine, env: process.env });
    assert.equal(pausedVer.autoFinalization.finalizationStatus, 'failed');
    delete process.env.UGC_EMERGENCY_PAUSE;

    await configureSchedule(operator._id, retryReg.account.id, { cadence: 'twice_daily_ist', enabled: true });
    const retryFin = await finalizeAutomaticOnboarding(retryReg.account.id, { actorId: operator._id });
    assert.equal(retryFin.finalizationStatus, 'completed');
    const retryPolicy = await UgcSyncPolicy.findOne({ accountId: retryReg.account.id }).lean();
    assert.equal(retryPolicy.enabled, true);
    assert.equal(retryPolicy.cadence, 'twice_daily_ist');
    assert.equal(retryPolicy.preferenceSource, 'administrator');
  });
});
