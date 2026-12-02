'use strict';

const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');
const UgcCreatorAccount = require('../models/UgcCreatorAccount');
const UgcAccountMetricSnapshot = require('../models/UgcAccountMetricSnapshot');
const UgcProviderExecution = require('../models/UgcProviderExecution');
const UgcBudgetDay = require('../models/UgcBudgetDay');
const UgcSynchronization = require('../models/UgcSynchronization');
const creators = require('../services/ugc/creatorService');
const { loadEligibleAccount } = require('../services/ugc/sync/policy');
const { verifyWithFixture, collectWithFixture } = require('../services/ugc/operations/onboarding');
const { decideOperation } = require('../services/ugc/operations/permissions');
const { createInstagramAdapter } = require('../services/ugc/providers/instagram/adapter');
const { createYouTubeAdapter } = require('../services/ugc/providers/youtube/adapter');
const { createExecutionEngine } = require('../services/ugc/execution/engine');
const { createBudgetPolicy } = require('../services/ugc/execution/policy');
const { readAccountAnalytics } = require('../services/ugc/analytics');

const INSTAGRAM_ID = '44314487500';

describe('UGC operational onboarding', { timeout: 180000, concurrency: 1 }, () => {
  let mongo;
  let adminId;
  let current;
  let runSequence;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_operations' });
    adminId = new mongoose.Types.ObjectId();
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  beforeEach(() => {
    current = new Date('2026-12-02T12:00:00.000Z');
    runSequence = 0;
  });

  function budget() {
    return createBudgetPolicy({ dailyLimitUsd: 1, dailyQuotaUnits: 20 });
  }

  function adapter(state) {
    return createInstagramAdapter({
      request: async (options) => {
        state.calls.push(options);
        const mode = options.body && options.body.resultsType === 'posts' ? 'content' : 'profile';
        if (options.method === 'POST') {
          state.posts += 1;
          const runNumber = ++runSequence;
          return { status: 201, body: { data: { id: `run-${mode}-${runNumber}`, status: 'SUCCEEDED', defaultDatasetId: `data-${mode}-${runNumber}`, usageTotalUsd: 0.001 } } };
        }
        if (String(options.path).includes('/actor-runs/')) {
          const runId = decodeURIComponent(String(options.path).split('/').filter(Boolean).pop());
          return { status: 200, body: { data: { id: runId, status: 'SUCCEEDED', defaultDatasetId: runId.replace('run-', 'data-'), usageTotalUsd: 0.001 } } };
        }
        const dataMode = String(options.path).includes('data-content') ? 'content' : 'profile';
        return { status: 200, body: dataMode === 'profile' ? [state.profile] : state.items };
      },
    });
  }

  function engineFor(state, extra = {}) {
    return createExecutionEngine({
      dailyLimitUsd: extra.dailyLimitUsd == null ? 1 : extra.dailyLimitUsd,
      dailyQuotaUnits: extra.dailyQuotaUnits == null ? 20 : extra.dailyQuotaUnits,
      now: () => current,
      leaseMs: 30000,
      pollIntervalMs: 60000,
      invocationBudgetMs: 25000,
      instagram: adapter(state),
    });
  }

  function profile(followers) {
    return { id: INSTAGRAM_ID, username: 'example', fullName: 'Example', followersCount: followers, followsCount: 3, postsCount: 1, biography: 'bio', url: 'https://www.instagram.com/example/' };
  }

  function post() {
    return { id: 'post-1', type: 'Image', ownerId: INSTAGRAM_ID, caption: 'hello', likes: 5, comments: 1, timestamp: '2026-07-14T13:46:31.000Z', url: 'https://www.instagram.com/p/post-1/' };
  }

  test('registers, verifies, collects, and refreshes through fixture providers only', async () => {
    const creator = await creators.createCreator(adminId, { displayName: 'Example' });
    const account = await creators.createAccount(adminId, creator.id, { profileUrl: 'https://www.instagram.com/example/' });
    assert.equal(account.identityStatus, 'pending_verification');
    assert.equal(account.platformAccountId, null);
    assert.equal((await loadEligibleAccount(account.id)).code, 'identity_unverified');

    const missing = await verifyWithFixture({ accountId: account.id, live: false, resolved: { source: 'fixture', platform: 'instagram' } });
    assert.equal(missing.state, 'verification_failed');
    assert.equal((await UgcCreatorAccount.findById(account.id).lean()).identityStatus, 'pending_verification');

    const live = await verifyWithFixture({ accountId: account.id, live: true, resolved: { source: 'fixture', platform: 'instagram', platformAccountId: INSTAGRAM_ID } });
    assert.equal(live.code, 'live_execution_disabled');

    const verified = await verifyWithFixture({
      accountId: account.id,
      resolved: { source: 'fixture', platform: 'instagram', platformAccountId: INSTAGRAM_ID },
    });
    assert.equal(verified.state, 'verified');
    assert.equal((await loadEligibleAccount(account.id)).ok, true);

    const state = { calls: [], posts: 0, profile: profile(12), items: [post()] };
    const collected = await collectWithFixture({
      accountId: account.id,
      actorId: adminId,
      engine: engineFor(state),
      budget: budget(),
      now: () => current,
    });
    assert.equal(collected.status, 'completed');
    const analytics = await readAccountAnalytics({ accountId: account.id });
    assert.equal(analytics.accountOverview.providerReported.followers.value, 12);
    assert.equal(state.posts, 2);

    current = new Date('2026-12-03T12:00:00.000Z');
    state.profile = profile(20);
    const refreshed = await collectWithFixture({
      accountId: account.id,
      actorId: adminId,
      engine: engineFor(state),
      budget: budget(),
      now: () => current,
      workerId: 'refresh-worker',
    });
    assert.equal(refreshed.status, 'completed');
    assert.equal(await UgcAccountMetricSnapshot.countDocuments({ accountId: account.id }), 2);
    assert.equal(state.posts, 4);
  });

  test('blocks conflicts, archived accounts, spending, unknown charges, and a second submission', async () => {
    const creator = await creators.createCreator(adminId, { displayName: 'Other' });
    const first = await creators.createAccount(adminId, creator.id, { profileUrl: 'https://www.instagram.com/first.example/' });
    const second = await creators.createAccount(adminId, creator.id, { profileUrl: 'https://www.instagram.com/second.example/' });
    await verifyWithFixture({ accountId: first.id, resolved: { source: 'fixture', platform: 'instagram', platformAccountId: '1000000000000000001' } });
    const conflict = await verifyWithFixture({ accountId: second.id, resolved: { source: 'fixture', platform: 'instagram', platformAccountId: '1000000000000000001' } });
    assert.equal(conflict.code, 'identity_conflict');

    const archivedCreator = await creators.createCreator(adminId, { displayName: 'Old' });
    const archived = await creators.createAccount(adminId, archivedCreator.id, { profileUrl: 'https://www.instagram.com/old.example/' });
    await creators.archiveAccount(adminId, archivedCreator.id, archived.id);
    const archivedResult = await verifyWithFixture({ accountId: archived.id, resolved: { source: 'fixture', platform: 'instagram', platformAccountId: '1000000000000000008' } });
    assert.equal(archivedResult.code, 'account_archived');

    const restrictedCreator = await creators.createCreator(adminId, { displayName: 'Restricted' });
    const restricted = await creators.createAccount(adminId, restrictedCreator.id, { profileUrl: 'https://www.instagram.com/restricted.example/' });
    await verifyWithFixture({ accountId: restricted.id, resolved: { source: 'fixture', platform: 'instagram', platformAccountId: '1000000000000000002' } });
    await UgcBudgetDay.updateOne(
      { dayKey: '2026-12-02', provider: 'instagram-data-api/instagram-scraper' },
      { $set: { limitUsd: 1, limitQuota: 20, spendingRestricted: true } },
      { upsert: true }
    );
    const state = { calls: [], posts: 0, profile: profile(1), items: [post()] };
    const spending = await collectWithFixture({ accountId: restricted.id, actorId: adminId, engine: engineFor(state), budget: budget(), now: () => current });
    assert.equal(spending.code, 'spending_restricted');
    assert.equal(state.posts, 0);
    await UgcBudgetDay.updateOne({ provider: 'instagram-data-api/instagram-scraper' }, { $set: { spendingRestricted: false } });

    const unknownCreator = await creators.createCreator(adminId, { displayName: 'Unknown' });
    const unknown = await creators.createAccount(adminId, unknownCreator.id, { profileUrl: 'https://www.instagram.com/unknown.example/' });
    await verifyWithFixture({ accountId: unknown.id, resolved: { source: 'fixture', platform: 'instagram', platformAccountId: '1000000000000000003' } });
    await UgcProviderExecution.create({
      creatorId: unknown.creatorId,
      accountId: unknown.id,
      platform: 'instagram',
      provider: 'instagram-data-api/instagram-scraper',
      operation: 'instagram_profile',
      idempotencyKey: `unknown-${unknown.id}`,
      status: 'failed',
      estimatedUsd: 0.1,
      maxApprovedUsd: 0.1,
      estimatedQuotaUnits: 0,
      actualUsd: null,
      chargeState: 'unknown',
      budgetStatus: 'unsettled',
      request: { profileUrl: unknown.canonicalProfileUrl },
      createdBy: adminId,
      updatedBy: adminId,
    });
    const charge = await collectWithFixture({ accountId: unknown.id, actorId: adminId, engine: engineFor(state), budget: budget(), now: () => current });
    assert.equal(charge.code, 'unknown_charge');
    assert.equal(await UgcProviderExecution.countDocuments({ accountId: unknown.id }), 1);

    const superAdmin = { isSuperAdmin: true, sectionAccess: [] };
    assert.equal(decideOperation(superAdmin, 'verify_identity').code, 'live_execution_disabled');
    assert.equal(decideOperation(superAdmin, 'view_financials').code, 'financial_permission_undefined');
    assert.equal(decideOperation({ isSuperAdmin: false, sectionAccess: ['ugc'] }, 'view_operations').allowed, true);
    assert.equal(await UgcSynchronization.countDocuments({ accountId: restricted.id }), 0);
  });

  test('does not call YouTube when the quota ceiling is already exhausted', async () => {
    const creator = await creators.createCreator(adminId, { displayName: 'Quota' });
    const account = await creators.createAccount(adminId, creator.id, {
      profileUrl: 'https://www.youtube.com/channel/UCABCDEFGHIJKLMNOPQRSTUV',
    });
    const verified = await verifyWithFixture({
      accountId: account.id,
      resolved: { source: 'fixture', platform: 'youtube', platformAccountId: 'UCABCDEFGHIJKLMNOPQRSTUV' },
    });
    assert.equal(verified.state, 'verified');
    const state = { calls: 0 };
    const result = await collectWithFixture({
      accountId: account.id,
      actorId: adminId,
      scope: 'profile',
      engine: createExecutionEngine({
        dailyLimitUsd: 1,
        dailyQuotaUnits: 0,
        now: () => current,
        leaseMs: 30000,
        pollIntervalMs: 60000,
        invocationBudgetMs: 25000,
        youtube: createYouTubeAdapter({
          request: async () => {
            state.calls += 1;
            return { status: 200, body: { items: [] } };
          },
        }),
      }),
      budget: budget(),
      now: () => current,
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'failed');
    assert.equal(state.calls, 0);
    const executions = await UgcProviderExecution.find({ accountId: account.id }).lean();
    assert.equal(executions.every((execution) => !execution.providerRunId), true);
  });
});
