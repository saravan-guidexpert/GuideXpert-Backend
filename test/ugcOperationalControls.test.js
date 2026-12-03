'use strict';

const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');
const UgcCreator = require('../models/UgcCreator');
const UgcCreatorAccount = require('../models/UgcCreatorAccount');
const UgcProviderExecution = require('../models/UgcProviderExecution');
const UgcBudgetDay = require('../models/UgcBudgetDay');
const UgcChargeRevision = require('../models/UgcChargeRevision');
const UgcSyncAuthorization = require('../models/UgcSyncAuthorization');
const UgcOperationalAuthorization = require('../models/UgcOperationalAuthorization');
const UgcOperationRequest = require('../models/UgcOperationRequest');
const UgcSyncPolicy = require('../models/UgcSyncPolicy');
const UgcSynchronization = require('../models/UgcSynchronization');
const { decideOperation, issueOperatorGrant } = require('../services/ugc/operations/permissions');
const { evaluateFinancialReadiness } = require('../services/ugc/execution/financialLimits');
const { classifyProviderCharge, settleFinalCharge } = require('../services/ugc/execution/chargeSettlement');
const {
  issueOperationalAuthorization,
  consumeOperationalAuthorization,
  revokeOperationalAuthorization,
} = require('../services/ugc/execution/operationalAuthorization');
const { requestOperationalSynchronization } = require('../services/ugc/operations/manualWorkflow');
const { runMockedInstagramOnboarding } = require('../services/ugc/operations/instagramOnboarding');
const { createInstagramAdapter } = require('../services/ugc/providers/instagram/adapter');
const { createExecutionEngine } = require('../services/ugc/execution/engine');
const { createBudgetPolicy } = require('../services/ugc/execution/policy');
const { authorizePolicy } = require('../services/ugc/sync/policy');
const { runSchedulerOnce, runAuthorizedScheduler } = require('../services/ugc/sync/scheduler');
const { schedulerHttpResult, evaluateScheduleEligibility } = require('../services/ugc/sync/scheduleEligibility');
const { PRIMARY_ACTOR } = require('../services/ugc/providers/instagram/adapter');

const INSTAGRAM_ID = '44314487500';

function preflight(remainingUsd) {
  return {
    planId: 'FREE',
    isPaying: false,
    monthlyBasePriceUsd: 0,
    includedCreditsUsd: 5,
    usageCeilingUsd: 5,
    usageUsd: Number((5 - remainingUsd).toFixed(6)),
    remainingUsd,
    activeRunCount: 0,
    pricingModel: 'PAY_PER_EVENT',
    userId: 'fixture-account',
  };
}

function financial(remainingUsd, requestedUsd = 0.4) {
  return {
    preflight: preflight(remainingUsd),
    expectedAccountId: 'fixture-account',
    requestedUsd,
    unresolvedExposureUsd: 0.5,
    concurrentReservedUsd: 0,
    concurrentExecutions: 0,
  };
}

describe('UGC operational controls', { timeout: 180000, concurrency: 1 }, () => {
  let mongo;
  let adminId;
  let current;
  let runSequence;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_operational_controls' });
    adminId = new mongoose.Types.ObjectId();
    await Promise.all([
      UgcOperationalAuthorization.init(),
      UgcOperationRequest.init(),
    ]);
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  beforeEach(async () => {
    current = new Date('2026-12-03T12:00:00.000Z');
    runSequence = 0;
    await Promise.all([
      UgcCreator.deleteMany({}),
      UgcCreatorAccount.deleteMany({}),
      UgcProviderExecution.deleteMany({}),
      UgcBudgetDay.deleteMany({}),
      UgcChargeRevision.deleteMany({}),
      UgcSyncAuthorization.deleteMany({}),
      UgcOperationalAuthorization.deleteMany({}),
      UgcOperationRequest.deleteMany({}),
      UgcSyncPolicy.deleteMany({}),
      UgcSynchronization.deleteMany({}),
    ]);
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
          return { status: 201, body: { data: { id: `run-${mode}-${runNumber}`, status: 'SUCCEEDED', defaultDatasetId: `data-${mode}-${runNumber}`, usageTotalUsd: 0.0005 } } };
        }
        if (String(options.path).includes('/actor-runs/')) {
          const runId = decodeURIComponent(String(options.path).split('/').filter(Boolean).pop());
          return { status: 200, body: { data: { id: runId, status: 'SUCCEEDED', defaultDatasetId: runId.replace('run-', 'data-'), usageTotalUsd: 0.001193 } } };
        }
        const dataMode = String(options.path).includes('data-content') ? 'content' : 'profile';
        return { status: 200, body: dataMode === 'profile' ? [state.profile] : state.items };
      },
    });
  }

  function engineFor(state) {
    return createExecutionEngine({
      dailyLimitUsd: 1,
      dailyQuotaUnits: 20,
      now: () => current,
      leaseMs: 30000,
      pollIntervalMs: 60000,
      invocationBudgetMs: 25000,
      instagram: adapter(state),
    });
  }

  function profile(followers = 12) {
    return { id: INSTAGRAM_ID, username: 'example', fullName: 'Example', followersCount: followers, followsCount: 3, postsCount: 1, biography: 'bio', url: 'https://www.instagram.com/example/' };
  }

  function post() {
    return { id: 'post-1', type: 'Image', ownerId: INSTAGRAM_ID, caption: 'hello', likes: 5, comments: 1, timestamp: '2026-07-14T13:46:31.000Z', url: 'https://www.instagram.com/p/post-1/' };
  }

  async function verifiedAccount(key = 'example') {
    const creator = await UgcCreator.create({ displayName: key, status: 'active', createdBy: adminId, updatedBy: adminId });
    return UgcCreatorAccount.create({
      creatorId: creator._id,
      platform: 'instagram',
      platformAccountId: INSTAGRAM_ID,
      handle: key,
      canonicalProfileUrl: `https://www.instagram.com/${key}/`,
      normalizedAccountKey: `instagram:id:${key}`,
      identityStatus: 'verified',
      status: 'active',
      createdBy: adminId,
      updatedBy: adminId,
    });
  }

  async function grant(account, key, scope = 'single_use', uses = 1) {
    return issueOperationalAuthorization({
      authorizationKey: key,
      accountId: account._id,
      provider: PRIMARY_ACTOR,
      platform: 'instagram',
      operations: ['profile', 'content'],
      maxContentItems: 5,
      maxProfileExecutions: uses,
      maxContentExecutions: uses,
      maxExposureUsd: 0.5,
      expiresAt: new Date(current.getTime() + 86400000),
      scope,
      intervalMs: scope === 'recurring' ? 86400000 : undefined,
    }, adminId, current);
  }

  test('keeps existing administrators denied and does not let Super Admin bypass limits', async () => {
    const sectionAdmin = { isSuperAdmin: false, sectionAccess: ['ugc'] };
    const superAdmin = { isSuperAdmin: true, sectionAccess: [] };
    assert.equal(decideOperation(sectionAdmin, 'view_operations').allowed, true);
    assert.equal(decideOperation(sectionAdmin, 'view_analytics').allowed, true);
    assert.equal(decideOperation(superAdmin, 'verify_identity').code, 'live_execution_disabled');
    assert.equal(decideOperation(superAdmin, 'view_financials').code, 'financial_permission_undefined');
    assert.equal(decideOperation(superAdmin, 'request_synchronization').code, 'operational_permission_required');
    const granted = { ...superAdmin, ugcGrants: ['view_financials', 'approve_provider_execution'] };
    const finance = decideOperation(granted, 'view_financials');
    const approval = decideOperation(granted, 'approve_provider_execution');
    assert.equal(finance.allowed, true);
    assert.equal(finance.bypassesLimits, false);
    assert.equal(approval.providerSubmission, false);
    const stored = await issueOperatorGrant({ adminId, issuedBy: adminId, permissions: ['manage_privacy'] });
    assert.equal(stored.ok, true);
    assert.equal(stored.bypassesLimits, false);
  });

  test('rejects closed, expired, and revoked authorizations without reopening them', async () => {
    const account = await verifiedAccount('auth');
    const historical = await issueOperationalAuthorization({
      authorizationKey: 'phase-6b5-instagram-operational',
      accountId: account._id,
      platform: 'instagram',
      provider: PRIMARY_ACTOR,
    }, adminId, current);
    assert.equal(historical.code, 'closed_authorization_permanent');
    assert.equal(await UgcSyncAuthorization.countDocuments(), 0);
    assert.equal(await UgcOperationalAuthorization.countDocuments(), 0);
    const issued = await grant(account, 'phase-6c-one-account');
    assert.equal(issued.ok, true);
    const again = await grant(account, 'phase-6c-one-account');
    assert.equal(again.code, 'authorization_exists');
    const consumed = await consumeOperationalAuthorization({
      authorizationKey: 'phase-6c-one-account',
      operation: 'profile',
      idempotencyKey: 'phase-6c-one-account:profile',
      actorId: adminId,
      now: current,
    });
    await consumeOperationalAuthorization({
      authorizationKey: 'phase-6c-one-account',
      operation: 'content',
      idempotencyKey: 'phase-6c-one-account:content',
      actorId: adminId,
      now: current,
    });
    assert.equal(consumed.ok, true);
    const closed = await UgcOperationalAuthorization.findOne({ authorizationKey: 'phase-6c-one-account' }).lean();
    assert.equal(closed.status, 'consumed');
    const reopened = await grant(account, 'phase-6c-one-account');
    assert.equal(reopened.code, 'authorization_closed');
    assert.equal((await UgcOperationalAuthorization.findOne({ authorizationKey: 'phase-6c-one-account' }).lean()).status, 'consumed');

    const expiring = await grant(account, 'phase-6c-expiring');
    assert.equal(expiring.ok, true);
    const expired = await consumeOperationalAuthorization({
      authorizationKey: 'phase-6c-expiring',
      operation: 'profile',
      idempotencyKey: 'expired',
      now: new Date(current.getTime() + 172800000),
    });
    assert.equal(expired.code, 'authorization_expired');

    await grant(account, 'phase-6c-revoked');
    const revoked = await revokeOperationalAuthorization('phase-6c-revoked', adminId, current);
    assert.equal(revoked.ok, true);
    const afterRevoke = await consumeOperationalAuthorization({
      authorizationKey: 'phase-6c-revoked',
      operation: 'profile',
      idempotencyKey: 'revoked',
      now: current,
    });
    assert.equal(afterRevoke.code, 'authorization_closed');
  });

  test('fails closed on exposure, credit, pricing, and preflight gaps', () => {
    assert.equal(evaluateFinancialReadiness(financial(4)).ok, true);
    assert.equal(evaluateFinancialReadiness(financial(1.2)).code, 'insufficient_included_credit');
    const priced = financial(4);
    priced.preflight.pricingModel = 'FLAT_PRICE';
    assert.equal(evaluateFinancialReadiness(priced).code, 'provider_charge_control_unverified');
    const unpaid = financial(4);
    unpaid.preflight.planId = 'STARTER';
    assert.equal(evaluateFinancialReadiness(unpaid).code, 'preflight_failed');
    const missing = financial(4);
    delete missing.unresolvedExposureUsd;
    assert.equal(evaluateFinancialReadiness(missing).code, 'exposure_unverified');
    assert.equal(JSON.stringify(evaluateFinancialReadiness(financial(4))).includes('4.996713'), false);
  });

  test('settles a finalized charge once and preserves historical unknown charges', async () => {
    const classified = classifyProviderCharge({ pollUsageUsd: 0.0005, finalUsageUsd: 0.001193, runStatus: 'SUCCEEDED', accountUsageUsd: 0.003287 });
    assert.equal(classified.provisionalUsd, 0.0005);
    assert.equal(classified.finalizedUsd, 0.001193);
    assert.notEqual(classified.accountUsageUsd, classified.actorChargeUsd);
    const pending = classifyProviderCharge({ pollUsageUsd: 0.0005, runStatus: 'RUNNING' });
    assert.equal(pending.finalizedUsd, null);
    const creator = await UgcCreator.create({ displayName: 'Charge', status: 'active', createdBy: adminId, updatedBy: adminId });
    const account = await UgcCreatorAccount.create({
      creatorId: creator._id,
      platform: 'instagram',
      platformAccountId: '1000000000000000099',
      canonicalProfileUrl: 'https://www.instagram.com/charge/',
      normalizedAccountKey: 'instagram:id:charge',
      identityStatus: 'verified',
      createdBy: adminId,
      updatedBy: adminId,
    });
    const execution = await UgcProviderExecution.create({
      creatorId: creator._id,
      accountId: account._id,
      platform: 'instagram',
      provider: PRIMARY_ACTOR,
      operation: 'instagram_profile',
      idempotencyKey: 'phase-6c-provisional',
      status: 'succeeded',
      estimatedUsd: 0.001193,
      maxApprovedUsd: 0.1,
      estimatedQuotaUnits: 0,
      actualUsd: 0.0005,
      chargeState: 'known',
      budgetStatus: 'settled',
      request: { profileUrl: account.canonicalProfileUrl },
      createdBy: adminId,
      updatedBy: adminId,
    });
    await UgcBudgetDay.create({
      dayKey: '2026-12-03',
      provider: PRIMARY_ACTOR,
      limitUsd: 1,
      limitQuota: 1,
      settledUsd: 0.0005,
      executionIds: [execution._id],
      settledExecutionIds: [execution._id],
    });
    const input = {
      revisionKey: 'phase-6c-final-usage',
      executionId: execution._id,
      provider: PRIMARY_ACTOR,
      dayKey: '2026-12-03',
      previousActualUsd: 0.0005,
      finalUsageUsd: 0.001193,
      runStatus: 'SUCCEEDED',
      maxApprovedUsd: 0.1,
    };
    const settled = await settleFinalCharge(input);
    const repeated = await settleFinalCharge(input);
    assert.equal(settled.ok, true);
    assert.equal(settled.submissions, 0);
    assert.equal(repeated.already, true);
    assert.equal((await UgcProviderExecution.findById(execution._id).lean()).actualUsd, 0.001193);
    const historical = await settleFinalCharge({ ...input, executionId: '6b0d9c7f6485dc04190f76d1' });
    assert.equal(historical.code, 'historical_charge_preserved');
    assert.equal(await UgcChargeRevision.countDocuments({ executionId: '6b0d9c7f6485dc04190f76d1' }), 0);
    const polling = await settleFinalCharge({ ...input, revisionKey: 'phase-6c-polling', runStatus: 'RUNNING', pollUsageUsd: 0.0005, finalUsageUsd: null });
    assert.equal(polling.code, 'charge_not_finalized');
    assert.equal(polling.submissions, 0);
    assert.equal(await UgcProviderExecution.countDocuments(), 1);
  });

  test('onboards a public Instagram account with fixtures and blocks duplicate submissions', async () => {
    const state = { calls: [], posts: 0, profile: profile(642), items: [post()] };
    const onboarded = await runMockedInstagramOnboarding({
      actorId: adminId,
      displayName: 'Example creator',
      profileUrl: 'https://www.instagram.com/example/',
      authorizationKey: 'phase-6c-onboarding',
      recurringKey: 'phase-6c-onboarding-recurring',
      maxExposureUsd: 0.5,
      expiresAt: new Date(current.getTime() + 86400000),
      now: () => current,
      resolved: { source: 'fixture', platform: 'instagram', platformAccountId: INSTAGRAM_ID },
      engine: engineFor(state),
      budget: budget(),
    });
    assert.equal(onboarded.ok, true);
    assert.equal(onboarded.account.identityStatus, 'pending_verification');
    assert.equal(onboarded.verified.state, 'verified');
    assert.equal(onboarded.analytics.accountOverview.providerReported.followers.value, 642);
    assert.equal(onboarded.policy.policy.enabled, true);
    assert.equal((await UgcOperationalAuthorization.findOne({ authorizationKey: 'phase-6c-onboarding' }).lean()).status, 'consumed');
    assert.equal(state.posts, 2);

    const account = await UgcCreatorAccount.findById(onboarded.account.id);
    await grant(account, 'phase-6c-manual');
    const admin = { _id: adminId, isSuperAdmin: false, sectionAccess: ['ugc'], ugcGrants: ['request_synchronization'] };
    const first = requestOperationalSynchronization({
      admin,
      actorId: adminId,
      accountId: account._id,
      operation: 'full_synchronization',
      requestKey: 'browser-request-1',
      authorizationKey: 'phase-6c-manual',
      engine: engineFor(state),
      budget: budget(),
      now: () => current,
      financial: financial(4),
    });
    const second = requestOperationalSynchronization({
      admin,
      actorId: adminId,
      accountId: account._id,
      operation: 'full_synchronization',
      requestKey: 'browser-request-1',
      authorizationKey: 'phase-6c-manual',
      engine: engineFor(state),
      budget: budget(),
      now: () => current,
      financial: financial(4),
    });
    const results = await Promise.all([first, second]);
    assert.equal(results.filter((result) => result.duplicate).length, 1);
    assert.equal(state.posts, 4);

    const pendingCreator = await UgcCreator.create({ displayName: 'Pending', status: 'active', createdBy: adminId, updatedBy: adminId });
    const pending = await UgcCreatorAccount.create({
      creatorId: pendingCreator._id,
      platform: 'instagram',
      platformAccountId: null,
      handle: 'pending',
      canonicalProfileUrl: 'https://www.instagram.com/pending/',
      normalizedAccountKey: 'instagram:handle:pending',
      identityStatus: 'pending_verification',
      status: 'active',
      createdBy: adminId,
      updatedBy: adminId,
    });
    const missing = await requestOperationalSynchronization({
      admin,
      actorId: adminId,
      accountId: pending._id,
      operation: 'refresh_profile',
      requestKey: 'pending-request',
      authorizationKey: 'phase-6c-manual',
      engine: engineFor(state),
      budget: budget(),
      now: () => current,
      financial: financial(4),
    });
    assert.equal(missing.code, 'identity_unverified');
    assert.equal(state.posts, 4);

    const youtubeCreator = await UgcCreator.create({ displayName: 'Video', status: 'active', createdBy: adminId, updatedBy: adminId });
    const youtube = await UgcCreatorAccount.create({
      creatorId: youtubeCreator._id,
      platform: 'youtube',
      platformAccountId: 'UCNApqoVYJbYSrni4YsbXzyQ',
      canonicalProfileUrl: 'https://www.youtube.com/channel/UCNApqoVYJbYSrni4YsbXzyQ',
      normalizedAccountKey: 'youtube:id:aditya',
      identityStatus: 'verified',
      status: 'active',
      createdBy: adminId,
      updatedBy: adminId,
    });
    const youtubeRequest = await requestOperationalSynchronization({
      admin,
      actorId: adminId,
      accountId: youtube._id,
      operation: 'full_synchronization',
      requestKey: 'youtube-request',
      engine: engineFor(state),
      budget: budget(),
      financial: financial(4),
    });
    assert.equal(youtubeRequest.code, 'youtube_operational_restricted');
    assert.equal(state.posts, 4);
  });

  test('requires a recurring authorization before a due policy can run', async () => {
    const account = await verifiedAccount('scheduled');
    await authorizePolicy(account._id, {
      enabled: true,
      cooldownMs: 0,
      profileIntervalMs: 86400000,
      contentIntervalMs: 86400000,
      maxContentItems: 5,
      now: () => current,
    });
    const state = { calls: [], posts: 0, profile: profile(), items: [] };
    const blocked = await runAuthorizedScheduler({
      engine: engineFor(state),
      actorId: adminId,
      now: () => current,
      scope: 'profile',
      financial: financial(4, 0.1),
    });
    assert.equal(blocked.results[0].code, 'recurring_authorization_required');
    assert.equal(state.posts, 0);
    assert.equal(evaluateScheduleEligibility({ enabled: false, platform: 'instagram' }, null, current).code, 'policy_disabled');

    await grant(account, 'phase-6c-recurring', 'recurring', 2);
    const budgetStop = await runSchedulerOnce({
      engine: engineFor(state),
      actorId: adminId,
      now: () => current,
      invocationBudgetMs: 0,
      requireRecurringAuthorization: true,
      financial: financial(4, 0.1),
      scope: 'profile',
    });
    assert.equal(budgetStop.results[0].code, 'invocation_budget');
    assert.equal(state.posts, 0);

    const ran = await runAuthorizedScheduler({
      engine: engineFor(state),
      actorId: adminId,
      now: () => current,
      scope: 'profile',
      budget: budget(),
      financial: financial(4, 0.1),
    });
    assert.equal(ran.results.some((result) => result.status === 'completed'), true);
    assert.equal(state.posts, 1);
    const again = await runAuthorizedScheduler({
      engine: engineFor(state),
      actorId: adminId,
      now: () => current,
      scope: 'profile',
      budget: budget(),
      financial: financial(4, 0.1),
    });
    assert.equal(again.results.some((result) => result.status === 'completed'), false);
    assert.equal(state.posts, 1);

    const channel = await UgcCreator.create({ displayName: 'Channel', status: 'active', createdBy: adminId, updatedBy: adminId });
    const youtube = await UgcCreatorAccount.create({
      creatorId: channel._id,
      platform: 'youtube',
      platformAccountId: 'UCNApqoVYJbYSrni4YsbXzyQ',
      canonicalProfileUrl: 'https://www.youtube.com/channel/UCNApqoVYJbYSrni4YsbXzyQ',
      normalizedAccountKey: 'youtube:id:scheduled',
      identityStatus: 'verified',
      status: 'active',
      createdBy: adminId,
      updatedBy: adminId,
    });
    await authorizePolicy(youtube._id, { enabled: true, cooldownMs: 0, now: () => current, maxContentItems: 5 });
    const youtubeRun = await runSchedulerOnce({
      engine: engineFor(state),
      actorId: adminId,
      now: () => current,
      requireRecurringAuthorization: true,
      financial: financial(4, 0.1),
      scope: 'profile',
    });
    assert.equal(youtubeRun.results.some((result) => result.code === 'youtube_operational_restricted'), true);
    assert.equal(state.posts, 1);

    assert.equal(schedulerHttpResult({}).body.code, 'scheduler_not_activated');
    assert.equal(schedulerHttpResult({}).body.providerRequests, 0);
    const prepared = schedulerHttpResult({ UGC_SCHEDULER_ENABLED: 'true' });
    assert.equal(prepared.body.code, 'provider_execution_disabled');
    assert.equal(prepared.body.providerRequests, 0);
    const missingPreflight = await runAuthorizedScheduler({ engine: engineFor(state), actorId: adminId, now: () => current });
    assert.equal(missingPreflight.code, 'preflight_failed');
    assert.equal(missingPreflight.providerRequests, 0);
  });
});
