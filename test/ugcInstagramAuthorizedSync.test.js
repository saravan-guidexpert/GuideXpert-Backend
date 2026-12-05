'use strict';

const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('path');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');
const UgcCreator = require('../models/UgcCreator');
const UgcCreatorAccount = require('../models/UgcCreatorAccount');
const UgcProviderExecution = require('../models/UgcProviderExecution');
const UgcBudgetDay = require('../models/UgcBudgetDay');
const UgcRetryAuthorization = require('../models/UgcRetryAuthorization');
const UgcSyncAuthorization = require('../models/UgcSyncAuthorization');
const UgcAccountMetricSnapshot = require('../models/UgcAccountMetricSnapshot');
const UgcContent = require('../models/UgcContent');
const UgcContentMetricSnapshot = require('../models/UgcContentMetricSnapshot');
const UgcChargeRevision = require('../models/UgcChargeRevision');
const UgcSyncPolicy = require('../models/UgcSyncPolicy');
const UgcSynchronization = require('../models/UgcSynchronization');
const UgcIngestion = require('../models/UgcIngestion');
const { createInstagramAdapter } = require('../services/ugc/providers/instagram/adapter');
const { createExecutionEngine } = require('../services/ugc/execution/engine');
const { createBudgetPolicy } = require('../services/ugc/execution/policy');
const { authorizePolicy } = require('../services/ugc/sync/policy');
const { runSynchronization } = require('../services/ugc/sync/run');
const { runAuthorizedSynchronization } = require('../services/ugc/sync/authorizedInstagram');
const { verifyProviderPreflight, readApifyPreflight } = require('../services/ugc/execution/providerPreflight');
const { PHASE_6B5, issueSyncAuthorization } = require('../services/ugc/execution/syncAuthorization');
const { issuePhase1F2Authorization, consumeRetryAuthorization, PHASE_1F2 } = require('../services/ugc/execution/retryAuthorization');
const { readAccountAnalytics } = require('../services/ugc/analytics');
const { runCli } = require('../scripts/ugcInstagramAuthorizedSync');

const PROVIDER = 'instagram-data-api/instagram-scraper';
const ACCOUNT_ID = PHASE_6B5.accountId;
const PROFILE_ID = '6b0d9c7f6485dc04190f76d1';
const CONTENT_ID = '6b0d9c7f6485dc04190f76d5';
const NOW = () => new Date('2026-12-02T12:00:00.000Z');

function ownerPreflight(patch = {}) {
  return {
    planId: 'FREE',
    isPaying: false,
    monthlyBasePriceUsd: 0,
    includedCreditsUsd: 5,
    usageCeilingUsd: 5,
    usageUsd: 0,
    remainingUsd: 5,
    activeRunCount: 0,
    ...patch,
  };
}

describe('Instagram provider preflight', () => {
  test('fails closed unless the free-plan conditions are present', () => {
    assert.equal(verifyProviderPreflight(null).ok, false);
    assert.ok(verifyProviderPreflight(ownerPreflight({ isPaying: true })).errors.includes('paid_account'));
    assert.ok(verifyProviderPreflight(ownerPreflight({ usageCeilingUsd: 10 })).errors.includes('overage_possible'));
    assert.ok(verifyProviderPreflight(ownerPreflight({ remainingUsd: 0.99 })).errors.includes('insufficient_included_credit'));
    assert.ok(verifyProviderPreflight(ownerPreflight({ activeRunCount: 1 })).errors.includes('active_run'));
    assert.ok(verifyProviderPreflight(ownerPreflight(), { actor: 'other', parameter: 'maxTotalChargeUsd', enforcedBy: 'adapter_query' }).errors.includes('provider_charge_control_unverified'));
    assert.equal(verifyProviderPreflight(ownerPreflight()).ok, true);
  });

  test('reads a supplied provider payload without using the live network', async () => {
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(url);
      const data = url.endsWith('/users/me')
        ? { plan: { id: 'FREE', monthlyBasePriceUsd: 0, monthlyUsageCreditsUsd: 5, maxMonthlyUsageUsd: 5 }, isPaying: false }
        : url.includes('/limits')
          ? { current: { monthlyUsageUsd: 0 } }
          : { items: [] };
      return { status: 200, json: async () => ({ data }) };
    };
    const result = await readApifyPreflight(fetchImpl, 'test-token-value');
    assert.equal(result.ok, true);
    assert.equal(result.liveCall, true);
    assert.equal(calls.length, 3);
    assert.equal(calls.some((url) => url.startsWith('https://api.apify.com/')), true);
  });

  test('the adapter sends no charge cap when none is given and still rejects a malformed one', async () => {
    const queries = [];
    const adapter = createInstagramAdapter({
      request: async (options) => {
        queries.push(options.query);
        return { status: 201, body: { data: { id: 'run', status: 'SUCCEEDED' } } };
      },
    });
    const uncapped = await adapter.submitRun({ profileUrl: PHASE_6B5.profileUrl, mode: 'profile' });
    assert.equal(uncapped.runId, 'run');
    assert.equal(Object.prototype.hasOwnProperty.call(queries[0], 'maxTotalChargeUsd'), false);
    await assert.rejects(() => adapter.submitRun({ profileUrl: PHASE_6B5.profileUrl, mode: 'profile', maxTotalChargeUsd: -1 }), (err) => err.code === 'budget_restriction');
    assert.equal(queries.length, 1);
    const capped = await adapter.submitRun({ profileUrl: PHASE_6B5.profileUrl, mode: 'profile', maxTotalChargeUsd: 0.1 });
    assert.equal(capped.runId, 'run');
    assert.equal(queries[1].maxTotalChargeUsd, 0.1);
  });
});

describe('Independent Instagram synchronization authorization', { timeout: 180000, concurrency: 1 }, () => {
  let mongo;
  let adminId;
  let runSequence;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_instagram_sync_auth_test' });
    adminId = new mongoose.Types.ObjectId();
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  beforeEach(async () => {
    runSequence = 0;
    await Promise.all([
      UgcCreator.deleteMany({}),
      UgcCreatorAccount.deleteMany({}),
      UgcProviderExecution.deleteMany({}),
      UgcBudgetDay.deleteMany({}),
      UgcRetryAuthorization.deleteMany({}),
      UgcSyncAuthorization.deleteMany({}),
      UgcAccountMetricSnapshot.deleteMany({}),
      UgcContent.deleteMany({}),
      UgcContentMetricSnapshot.deleteMany({}),
      UgcChargeRevision.deleteMany({}),
      UgcSyncPolicy.deleteMany({}),
      UgcSynchronization.deleteMany({}),
      UgcIngestion.deleteMany({}),
    ]);
    const creator = await UgcCreator.create({ displayName: 'Validation creator', createdBy: adminId, updatedBy: adminId });
    await UgcCreatorAccount.create({
      _id: ACCOUNT_ID,
      creatorId: creator._id,
      platform: 'instagram',
      platformAccountId: PHASE_6B5.platformAccountId,
      handle: PHASE_6B5.handle,
      canonicalProfileUrl: PHASE_6B5.profileUrl,
      normalizedAccountKey: 'instagram:id:44314487500',
      identityStatus: 'verified',
      status: 'active',
      createdBy: adminId,
      updatedBy: adminId,
    });
    await failedExecution(PROFILE_ID, 'instagram_profile', 0.1, 'validation-instagram-profile');
    await failedExecution(CONTENT_ID, 'instagram_content', 0.4, 'validation-instagram-content');
    await UgcBudgetDay.create({
      dayKey: '2026-11-30',
      provider: PROVIDER,
      limitUsd: 1,
      limitQuota: 1,
      reservedUsd: 0.5,
      settledUsd: 0.003233,
      executionIds: [PROFILE_ID, CONTENT_ID],
      unsettledExecutionIds: [PROFILE_ID, CONTENT_ID],
      spendingRestricted: false,
    });
    await UgcRetryAuthorization.create({
      authorizationKey: PHASE_1F2.authorizationKey,
      accountId: ACCOUNT_ID,
      provider: PROVIDER,
      supersedes: [PROFILE_ID, CONTENT_ID],
      remaining: { instagram_profile: 0, instagram_content: 0 },
      status: 'closed',
      ownerAcceptance: 'unresolved_exposure_retained',
      priorExposureUsd: 0.5,
      newCapUsd: 0.5,
      combinedCeilingUsd: 1,
      closeReason: 'completed',
    });
  });

  async function failedExecution(id, operation, reservedUsd, idempotencyKey) {
    const account = await UgcCreatorAccount.findById(ACCOUNT_ID).lean();
    await UgcProviderExecution.create({
      _id: id,
      creatorId: account.creatorId,
      accountId: account._id,
      platform: 'instagram',
      provider: PROVIDER,
      operation,
      idempotencyKey,
      status: 'failed',
      estimatedUsd: reservedUsd === 0.1 ? 0.001193 : 0.00204,
      reservedUsd,
      actualUsd: null,
      maxApprovedUsd: reservedUsd,
      estimatedQuotaUnits: 0,
      chargeState: 'unknown',
      budgetStatus: 'unsettled',
      budgetDayKey: '2026-11-30',
      providerRunId: null,
      request: { profileUrl: PHASE_6B5.profileUrl, resultsLimit: operation === 'instagram_content' ? 5 : null },
      createdBy: adminId,
      updatedBy: adminId,
    });
  }

  function adapter(state) {
    return createInstagramAdapter({
      request: async (options) => {
        state.calls.push(options);
        const mode = options.body && options.body.resultsType === 'posts' ? 'content' : 'profile';
        if (options.method === 'POST') {
          if (!options.query || options.query.maxTotalChargeUsd == null) throw new Error('cap_missing');
          state.posts += 1;
          if (state.fail === mode) return { status: 500, body: { error: { type: 'server', message: 'failed' } } };
          const runNumber = ++runSequence;
          return {
            status: 201,
            body: { data: { id: `run-${mode}-${runNumber}`, status: 'SUCCEEDED', defaultDatasetId: `data-${mode}-${runNumber}`, usageTotalUsd: mode === 'profile' ? 0.001193 : 0.00204 } },
          };
        }
        if (String(options.path).includes('/actor-runs/')) {
          const runId = String(options.path).split('/').filter(Boolean).pop();
          const runMode = runId.includes('content') ? 'content' : 'profile';
          return { status: 200, body: { data: { id: runId, status: 'SUCCEEDED', defaultDatasetId: runId.replace('run-', 'data-'), usageTotalUsd: runMode === 'profile' ? 0.001193 : 0.00204 } } };
        }
        const dataMode = String(options.path).includes('data-content') ? 'content' : 'profile';
        return { status: 200, body: dataMode === 'profile' ? [state.profile] : state.items };
      },
    });
  }

  function engineFor(state, extra = {}) {
    return createExecutionEngine({
      dailyLimitUsd: extra.dailyLimitUsd == null ? 0.5 : extra.dailyLimitUsd,
      dailyQuotaUnits: 1,
      now: NOW,
      leaseMs: 30000,
      pollIntervalMs: 60000,
      invocationBudgetMs: 25000,
      instagram: adapter(state),
    });
  }

  async function historicalUnchanged() {
    const rows = await UgcProviderExecution.find({ _id: { $in: [PROFILE_ID, CONTENT_ID] } }).lean();
    assert.equal(rows.length, 2);
    assert.ok(rows.every((row) => row.actualUsd == null && row.chargeState === 'unknown' && row.providerRunId == null));
    const budget = await UgcBudgetDay.findOne({ dayKey: '2026-11-30', provider: PROVIDER }).lean();
    assert.equal(budget.reservedUsd, 0.5);
    assert.equal(budget.settledUsd, 0.003233);
    const closed = await UgcRetryAuthorization.findOne({ authorizationKey: PHASE_1F2.authorizationKey }).lean();
    assert.equal(closed.status, 'closed');
    assert.equal(closed.remaining.instagram_profile, 0);
    assert.equal(await UgcChargeRevision.countDocuments(), 0);
  }

  test('a missing or weak preflight does not issue an authorization or clear the exposure', async () => {
    const refused = await issueSyncAuthorization(PHASE_6B5, ownerPreflight({ remainingUsd: 0.5 }), '2026-12-02');
    assert.equal(refused.ok, false);
    assert.equal(await UgcSyncAuthorization.countDocuments(), 0);
    await historicalUnchanged();
  });

  test('the closed retry cannot authorize a new synchronization', async () => {
    const issued = await issuePhase1F2Authorization(ACCOUNT_ID);
    assert.equal(issued.already, true);
    assert.equal(issued.authorization.status, 'closed');
    const consumed = await consumeRetryAuthorization({
      authorizationKey: PHASE_1F2.authorizationKey,
      accountId: ACCOUNT_ID,
      operation: 'instagram_profile',
      idempotencyKey: PHASE_1F2.profileIdempotencyKey,
      supersededExecutionId: PROFILE_ID,
    });
    assert.equal(consumed.code, 'retry_not_authorized');
    const state = { calls: [], posts: 0, profile: { id: PHASE_6B5.platformAccountId, username: PHASE_6B5.handle, followersCount: 12, followsCount: 3, postsCount: 2 }, items: [] };
    const blocked = await engineFor(state).createExecution({
      creatorId: (await UgcCreatorAccount.findById(ACCOUNT_ID).lean()).creatorId,
      accountId: ACCOUNT_ID,
      operation: 'instagram_profile',
      idempotencyKey: 'phase-6b5-new-profile',
      maxApprovedUsd: 0.1,
      actorId: adminId,
      syncAuthorizationKey: PHASE_1F2.authorizationKey,
      preflight: ownerPreflight(),
    });
    assert.equal(blocked.code, 'closed_authorization_permanent');
    assert.equal(state.posts, 0);
    await historicalUnchanged();
  });

  test('a historical idempotency key is refused and one new use cannot be consumed twice', async () => {
    const issued = await issueSyncAuthorization(PHASE_6B5, ownerPreflight(), '2026-12-02');
    assert.equal(issued.ok, true);
    const account = await UgcCreatorAccount.findById(ACCOUNT_ID).lean();
    const state = { calls: [], posts: 0, profile: { id: PHASE_6B5.platformAccountId }, items: [] };
    const engine = engineFor(state);
    const historical = await engine.createExecution({
      creatorId: account.creatorId,
      accountId: account._id,
      operation: 'instagram_profile',
      idempotencyKey: 'validation-instagram-profile',
      maxApprovedUsd: 0.1,
      actorId: adminId,
      syncAuthorizationKey: PHASE_6B5.authorizationKey,
      preflight: ownerPreflight(),
    });
    assert.equal(historical.code, 'historical_retry_refused');
    const [first, second] = await Promise.all([
      engine.createExecution({
        creatorId: account.creatorId,
        accountId: account._id,
        operation: 'instagram_profile',
        idempotencyKey: 'phase-6b5-race-a',
        maxApprovedUsd: 0.1,
        actorId: adminId,
        syncAuthorizationKey: PHASE_6B5.authorizationKey,
        preflight: ownerPreflight(),
      }),
      engine.createExecution({
        creatorId: account.creatorId,
        accountId: account._id,
        operation: 'instagram_profile',
        idempotencyKey: 'phase-6b5-race-b',
        maxApprovedUsd: 0.1,
        actorId: adminId,
        syncAuthorizationKey: PHASE_6B5.authorizationKey,
        preflight: ownerPreflight(),
      }),
    ]);
    const created = [first, second].filter((result) => result.ok);
    assert.equal(created.length, 1);
    assert.equal([first, second].some((result) => result.code === 'duplicate_operation'), true);
    const submitted = await engine.submitExecution(created[0].execution._id, 'worker-a');
    assert.equal(submitted.ok, true);
    assert.equal(state.posts, 1);
    const repeated = await engine.createExecution({
      creatorId: account.creatorId,
      accountId: account._id,
      operation: 'instagram_profile',
      idempotencyKey: created[0].execution.idempotencyKey,
      maxApprovedUsd: 0.1,
      actorId: adminId,
      syncAuthorizationKey: PHASE_6B5.authorizationKey,
      preflight: ownerPreflight(),
    });
    assert.equal(repeated.created, false);
    assert.equal(state.posts, 1);
    await historicalUnchanged();
  });

  test('a legacy daily limit option does not stop an authorized run', async () => {
    await issueSyncAuthorization(PHASE_6B5, ownerPreflight(), '2026-12-02');
    await authorizePolicy(ACCOUNT_ID, { enabled: true, cooldownMs: 0, maxContentItems: 5, now: NOW });
    const state = { calls: [], posts: 0, profile: { id: PHASE_6B5.platformAccountId, username: PHASE_6B5.handle, followersCount: 12, followsCount: 1, postsCount: 1 }, items: [] };
    const result = await runSynchronization({
      accountId: ACCOUNT_ID,
      engine: engineFor(state, { dailyLimitUsd: 0.05 }),
      actorId: adminId,
      syncAuthorizationKey: PHASE_6B5.authorizationKey,
      preflight: ownerPreflight(),
      scope: 'profile',
      intent: 'manual',
      now: NOW,
      workerId: 'budget-worker',
    });
    assert.notEqual(result.code, 'budget_restriction');
    await historicalUnchanged();
  });

  test('a new synchronization ingests results and a closed authorization cannot submit again', async () => {
    const state = {
      calls: [],
      posts: 0,
      profile: { id: PHASE_6B5.platformAccountId, username: PHASE_6B5.handle, fullName: 'Example', followersCount: 12, followsCount: 3, postsCount: 2, biography: 'note' },
      items: [{ id: 'post-1', type: 'Image', ownerId: PHASE_6B5.platformAccountId, caption: 'hello', likes: 5, comments: 1, timestamp: '2026-07-14T13:46:31.000Z', url: 'https://www.instagram.com/p/post-1/' }],
    };
    const engine = engineFor(state);
    const completed = await runAuthorizedSynchronization({
      engine,
      preflight: ownerPreflight(),
      actorId: adminId,
      enablePolicy: true,
      dayKey: '2026-12-02',
      now: NOW,
    });
    assert.equal(completed.status, 'completed');
    assert.equal(state.posts, 2);
    assert.equal(await UgcAccountMetricSnapshot.countDocuments({ accountId: ACCOUNT_ID }), 1);
    assert.equal(await UgcContent.countDocuments({ platformContentId: 'post-1' }), 1);
    assert.equal(await UgcContentMetricSnapshot.countDocuments(), 1);
    const report = await readAccountAnalytics({ accountId: ACCOUNT_ID, platform: 'instagram', now: NOW });
    assert.equal(report.ok, true);
    assert.equal(report.accountOverview.providerReported.followers.value, 12);
    const authorization = await UgcSyncAuthorization.findOne({ authorizationKey: PHASE_6B5.authorizationKey }).lean();
    assert.equal(authorization.status, 'closed');
    assert.equal(authorization.remaining.instagram_profile, 0);
    assert.equal(authorization.remaining.instagram_content, 0);
    await historicalUnchanged();

    const again = await runSynchronization({
      accountId: ACCOUNT_ID,
      engine,
      actorId: adminId,
      syncAuthorizationKey: PHASE_6B5.authorizationKey,
      preflight: ownerPreflight(),
      scope: 'full',
      intent: 'manual',
      now: () => new Date('2026-12-03T12:00:00.000Z'),
      workerId: 'second-worker',
    });
    assert.equal(again.code, 'authorization_missing');
    assert.equal(state.posts, 2);
  });

  test('an ingestion failure is resumed without another Actor submission', async () => {
    await issueSyncAuthorization(PHASE_6B5, ownerPreflight(), '2026-12-02');
    await authorizePolicy(ACCOUNT_ID, { enabled: true, cooldownMs: 0, maxContentItems: 5, now: NOW });
    const state = {
      calls: [],
      posts: 0,
      profile: { id: PHASE_6B5.platformAccountId, username: PHASE_6B5.handle, followersCount: 12, followsCount: 3, postsCount: 2 },
      items: [],
    };
    const engine = engineFor(state);
    await assert.rejects(
      () => runSynchronization({
        accountId: ACCOUNT_ID,
        engine,
        actorId: adminId,
        syncAuthorizationKey: PHASE_6B5.authorizationKey,
        preflight: ownerPreflight(),
        scope: 'profile',
        intent: 'manual',
        now: NOW,
        interruptAfter: 'provider',
      }),
      (err) => err.code === 'interrupted'
    );
    assert.equal(state.posts, 1);
    const account = await UgcCreatorAccount.findById(ACCOUNT_ID).lean();
    await UgcCreator.updateOne({ _id: account.creatorId }, { $set: { status: 'archived' } });
    const failed = await runSynchronization({
      accountId: ACCOUNT_ID,
      engine,
      actorId: adminId,
      syncAuthorizationKey: PHASE_6B5.authorizationKey,
      preflight: ownerPreflight(),
      scope: 'profile',
      intent: 'manual',
      now: NOW,
    });
    assert.equal(failed.status, 'awaiting_ingestion');
    assert.equal(state.posts, 1);
    assert.equal(await UgcProviderExecution.countDocuments({ idempotencyKey: { $ne: 'validation-instagram-profile' }, operation: 'instagram_profile', accountId: ACCOUNT_ID }), 1);
    await historicalUnchanged();
  });

  test('without an authorization an unknown charge no longer blocks a collection', async () => {
    await authorizePolicy(ACCOUNT_ID, { enabled: true, cooldownMs: 0, maxContentItems: 5, now: NOW });
    const state = { calls: [], posts: 0, profile: { id: PHASE_6B5.platformAccountId }, items: [] };
    const blocked = await runSynchronization({
      accountId: ACCOUNT_ID,
      engine: engineFor(state),
      actorId: adminId,
      scope: 'profile',
      intent: 'manual',
      now: NOW,
    });
    assert.notEqual(blocked.code, 'unknown_charge');
    // The run was created and submitted to the provider double. It is not refused for an earlier unknown charge.
    assert.equal(await UgcProviderExecution.countDocuments({ accountId: ACCOUNT_ID, idempotencyKey: /:instagram_profile$/ }), 1);
  });

  test('a failed profile does not submit the content run', async () => {
    await issueSyncAuthorization(PHASE_6B5, ownerPreflight(), '2026-12-02');
    await authorizePolicy(ACCOUNT_ID, { enabled: true, cooldownMs: 0, maxContentItems: 5, now: NOW });
    const state = { calls: [], posts: 0, fail: 'profile', profile: { id: PHASE_6B5.platformAccountId }, items: [] };
    const result = await runSynchronization({
      accountId: ACCOUNT_ID,
      engine: engineFor(state),
      actorId: adminId,
      syncAuthorizationKey: PHASE_6B5.authorizationKey,
      preflight: ownerPreflight(),
      scope: 'full',
      intent: 'manual',
      now: NOW,
      workerId: 'profile-guard',
    });
    assert.equal(result.ok, false);
    assert.equal(state.posts, 1);
    await historicalUnchanged();
  });

  test('the command process does not execute unless the owner runs the approved command', () => {
    const planned = runCli([]);
    assert.equal(planned.mode, 'plan');
    assert.equal(planned.body.providerRequests, 0);
    const refused = runCli(['--execute', '--approve', 'wrong']);
    assert.equal(refused.body.code, 'approval_required');
    const offline = runAuthorizedSynchronization({});
    return offline.then((result) => {
      assert.equal(result.code, 'live_execution_not_started');
      assert.equal(result.providerRequests, 0);
    }).then(() => {
      const script = path.join(__dirname, '..', 'scripts', 'ugcInstagramAuthorizedSync.js');
      const spawned = spawnSync(process.execPath, [script], { encoding: 'utf8' });
      assert.equal(spawned.status, 0);
      assert.equal(JSON.parse(spawned.stdout).executed, false);
    });
  });
});
