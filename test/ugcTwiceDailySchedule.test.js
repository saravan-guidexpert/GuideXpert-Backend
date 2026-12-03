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
const UgcProviderExecution = require('../models/UgcProviderExecution');
const UgcBudgetDay = require('../models/UgcBudgetDay');
const UgcOperationalAuthorization = require('../models/UgcOperationalAuthorization');
const UgcSynchronization = require('../models/UgcSynchronization');
const UgcSyncPolicy = require('../models/UgcSyncPolicy');
const { createInstagramAdapter, PRIMARY_ACTOR } = require('../services/ugc/providers/instagram/adapter');
const { createExecutionEngine } = require('../services/ugc/execution/engine');
const { issueBoundedAuthorization } = require('../services/ugc/execution/operationalAuthorization');
const { proposedRecurringPilot, proposedTwiceDailyPilot, sharedMonthlyPlan } = require('../services/ugc/execution/recurringPilot');
const { issueOperatorGrant } = require('../services/ugc/operations/permissions');
const { acceptLocalOperation } = require('../services/ugc/operations/localOperation');
const { authorizePolicy } = require('../services/ugc/sync/policy');
const { MIN_SPACING_MS } = require('../services/ugc/sync/cadence');
const { reserveDueOccurrences, updateAutomaticSchedule } = require('../services/ugc/sync/scheduledOccurrence');
const { handleDispatchRequest, setScheduledSimulation } = require('../services/ugc/sync/scheduledHttp');

const MORNING = new Date('2026-12-05T00:30:00.000Z');
const LATE_MORNING = new Date('2026-12-05T02:00:00.000Z');
const AFTERNOON = new Date('2026-12-05T10:30:00.000Z');
const DEFERRED = new Date('2026-12-05T12:00:00.000Z');
const NEXT_MORNING = new Date('2026-12-06T00:30:00.000Z');
const NEXT_AFTERNOON = new Date('2026-12-06T10:30:00.000Z');

function preflight(remainingUsd = 4.5) {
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

function financial(overrides = {}) {
  return {
    preflight: preflight(),
    expectedAccountId: 'fixture-account',
    concurrentReservedUsd: 0,
    concurrentExecutions: 0,
    ...overrides,
  };
}

describe('twice-daily Instagram scheduling', { timeout: 180000, concurrency: 1 }, () => {
  let mongo;
  let adminId;
  let current;
  let posts;
  let accountSerial;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_twice_daily' });
    adminId = new mongoose.Types.ObjectId();
    await Promise.all([
      UgcCreator.init(),
      UgcCreatorAccount.init(),
      UgcProviderExecution.init(),
      UgcBudgetDay.init(),
      UgcOperationalAuthorization.init(),
      UgcSynchronization.init(),
      UgcSyncPolicy.init(),
    ]);
  });

  after(async () => {
    setScheduledSimulation(null);
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  beforeEach(async () => {
    current = new Date(MORNING);
    posts = 0;
    accountSerial = 0;
    setScheduledSimulation(null);
    await Promise.all([
      UgcCreator.deleteMany({}),
      UgcCreatorAccount.deleteMany({}),
      UgcProviderExecution.deleteMany({}),
      UgcBudgetDay.deleteMany({}),
      UgcOperationalAuthorization.deleteMany({}),
      UgcSynchronization.deleteMany({}),
      UgcSyncPolicy.deleteMany({}),
    ]);
  });

  async function account() {
    accountSerial += 1;
    const creator = await UgcCreator.create({ displayName: 'Fixture creator', status: 'active', createdBy: adminId, updatedBy: adminId });
    return UgcCreatorAccount.create({
      creatorId: creator._id,
      platform: 'instagram',
      platformAccountId: `4431448750${accountSerial}`,
      handle: `fixture.sample.${accountSerial}`,
      canonicalProfileUrl: 'https://www.instagram.com/fixture.sample/',
      normalizedAccountKey: `instagram:id:fixture:${new mongoose.Types.ObjectId().toString()}`,
      identityStatus: 'verified',
      status: 'active',
      createdBy: adminId,
      updatedBy: adminId,
    });
  }

  async function charges(row) {
    const profile = await UgcProviderExecution.create({
      creatorId: row.creatorId,
      accountId: row._id,
      platform: 'instagram',
      provider: PRIMARY_ACTOR,
      operation: 'instagram_profile',
      idempotencyKey: `historical-profile-${new mongoose.Types.ObjectId().toString()}`,
      providerRunId: null,
      status: 'failed',
      estimatedUsd: 0.1,
      reservedUsd: 0.1,
      actualUsd: null,
      maxApprovedUsd: 0.1,
      chargeState: 'unknown',
      estimatedQuotaUnits: 0,
      budgetStatus: 'unsettled',
      request: { profileUrl: row.canonicalProfileUrl },
      createdBy: adminId,
      updatedBy: adminId,
    });
    const content = await UgcProviderExecution.create({
      creatorId: row.creatorId,
      accountId: row._id,
      platform: 'instagram',
      provider: PRIMARY_ACTOR,
      operation: 'instagram_content',
      idempotencyKey: `historical-content-${new mongoose.Types.ObjectId().toString()}`,
      providerRunId: null,
      status: 'failed',
      estimatedUsd: 0.4,
      reservedUsd: 0.4,
      actualUsd: null,
      maxApprovedUsd: 0.4,
      chargeState: 'unknown',
      estimatedQuotaUnits: 0,
      budgetStatus: 'unsettled',
      request: { profileUrl: row.canonicalProfileUrl },
      createdBy: adminId,
      updatedBy: adminId,
    });
    return [profile, content];
  }

  async function authorize(row, historical, patch = {}) {
    await issueOperatorGrant({ adminId, issuedBy: adminId, permissions: ['request_synchronization', 'manage_schedules'] });
    const issued = await issueBoundedAuthorization({
      authorizationKey: patch.authorizationKey || `twice-${new mongoose.Types.ObjectId().toString()}`,
      accountId: row._id,
      provider: PRIMARY_ACTOR,
      platform: 'instagram',
      operations: ['profile', 'content'],
      maxContentItems: 5,
      maxProfileExecutions: patch.maxOccurrences || 3,
      maxContentExecutions: patch.maxOccurrences || 3,
      maxOccurrences: patch.maxOccurrences || 3,
      maxExposureUsd: 0.5,
      profileCapUsd: 0.1,
      contentCapUsd: 0.4,
      cumulativeExposureUsd: Number(((patch.maxOccurrences || 3) * 0.5).toFixed(6)),
      historicalExposure: { executionIds: historical.map((charge) => charge._id), amountUsd: 0.5 },
      expiresAt: new Date(current.getTime() + (7 * 86400000)),
      startsAt: new Date('2026-12-01T00:00:00.000Z'),
      scope: 'recurring',
      intervalMs: patch.intervalMs == null ? MIN_SPACING_MS : patch.intervalMs,
      cadence: patch.cadence === undefined ? 'twice_daily_ist' : patch.cadence,
      continuationApproved: patch.continuationApproved === undefined ? false : patch.continuationApproved,
      dailyAccountCapUsd: patch.dailyAccountCapUsd,
      dailyProviderAllowanceUsd: patch.dailyProviderAllowanceUsd,
    }, adminId, new Date(current.getTime() - 60000));
    assert.equal(issued.ok, true, issued.message || issued.code);
    return issued.authorization;
  }

  async function policy(row, when) {
    return authorizePolicy(row._id, {
      enabled: true,
      cadence: 'twice_daily_ist',
      profileIntervalMs: MIN_SPACING_MS,
      contentIntervalMs: MIN_SPACING_MS,
      cooldownMs: MIN_SPACING_MS,
      maxContentItems: 5,
      nextEligibleAt: when,
      now: () => current,
    });
  }

  async function reserve(overrides = {}) {
    return reserveDueOccurrences({ now: current, ...financial(), ...overrides });
  }

  async function completePending(row) {
    await UgcSynchronization.updateMany(
      { accountId: row._id, status: 'pending' },
      { $set: { status: 'completed', completedAt: current } }
    );
  }

  test('keeps the 24-hour pilot unissued and does not authorize the revised pilot', () => {
    const daily = proposedRecurringPilot(MORNING);
    const revised = proposedTwiceDailyPilot(MORNING);
    assert.equal(daily.issued, false);
    assert.equal(daily.intervalMs, 86400000);
    assert.equal(daily.authorizationKey, 'phase-6e-instagram-recurring-pilot');
    assert.equal(revised.issued, false);
    assert.equal(revised.persisted, false);
    assert.equal(revised.cadence, 'twice_daily_ist');
    assert.equal(revised.intervalMs, MIN_SPACING_MS);
    assert.equal(revised.maxOccurrences, 3);
    assert.equal(revised.cumulativeExposureUsd, 1.5);
    assert.equal(revised.combinedPotentialUsd, 2);
    assert.equal(revised.requiredHistoricalExposure.persisted, false);
    assert.equal(revised.requiredHistoricalExposure.approved, false);
    assert.equal(revised.continuationApproved, false);
    assert.equal(revised.dailyAccountCapUsd, 1);
    assert.equal(revised.dailyProviderAllowanceUsd, 1);
    assert.equal(revised.globalDailyCapUsd, 0.5);
    const { localPilotWatchPlan } = require('../services/ugc/sync/localPilotWatch');
    assert.equal(localPilotWatchPlan().armed, false);
    assert.equal(revised.estimates.label, 'estimate_not_authorization');
    assert.equal(revised.estimates.twoPerDayUsd, 0.006466);
    assert.equal(sharedMonthlyPlan({}).code, 'preflight_failed');
    const plan = sharedMonthlyPlan({ preflightPresent: true });
    assert.equal(plan.combinedPlanningUsd, 0.69398);
    assert.equal(plan.dailyCapUsd, 0.5);
    const vercel = JSON.parse(fs.readFileSync(path.join(__dirname, '../vercel.json'), 'utf8'));
    const ugcCrons = (vercel.crons || []).filter((cron) => String(cron.path).includes('ugc-'));
    for (const cron of ugcCrons) {
      assert.match(String(cron.path), /^\/api\/cron\/ugc-(schedule|dispatch)$/);
    }
  });

  test('reserves morning and afternoon once each and does not catch up a missed morning', async () => {
    const row = await account();
    const historical = await charges(row);
    const issued = await authorize(row, historical);
    await UgcOperationalAuthorization.updateOne({ _id: issued._id }, { $set: { continuationApproved: true } });
    await policy(row, MORNING);
    current = new Date(MORNING);
    const morning = await reserve();
    assert.equal(morning.created, 1);
    assert.match(morning.results[0].requestKey, /:2026-12-05:morning$/);
    const repeat = await reserve();
    assert.equal(repeat.created, 0);
    assert.equal(await UgcSynchronization.countDocuments({ intent: 'scheduled' }), 1);
    await UgcSyncPolicy.updateOne({ accountId: row._id }, { $set: { nextEligibleAt: MORNING } });
    const duplicate = await reserve();
    assert.equal(duplicate.results[0].duplicate, true);
    assert.equal(await UgcSynchronization.countDocuments({ intent: 'scheduled' }), 1);
    await completePending(row);
    current = new Date(AFTERNOON);
    const afternoon = await reserve();
    assert.equal(afternoon.created, 1);
    assert.match(afternoon.results[0].requestKey, /:2026-12-05:afternoon$/);
    assert.equal(await UgcSynchronization.countDocuments({ occurrenceWindow: 'morning' }), 1);

    const missed = await account();
    const missedCharges = await charges(missed);
    const missedAuth = await authorize(missed, missedCharges, { authorizationKey: `twice-missed-${new mongoose.Types.ObjectId().toString()}` });
    await UgcOperationalAuthorization.updateOne({ _id: missedAuth._id }, { $set: { continuationApproved: true } });
    await policy(missed, MORNING);
    current = new Date(AFTERNOON);
    const onlyAfternoon = await reserve();
    assert.equal(onlyAfternoon.created, 1);
    assert.equal(await UgcSynchronization.countDocuments({ accountId: missed._id, occurrenceWindow: 'morning' }), 0);
    assert.equal(await UgcSynchronization.countDocuments({ accountId: missed._id, occurrenceWindow: 'afternoon' }), 1);
  });

  test('defers an afternoon start inside the permissible window and skips one that cannot fit', async () => {
    const row = await account();
    const historical = await charges(row);
    const issued = await authorize(row, historical);
    await UgcOperationalAuthorization.updateOne({ _id: issued._id }, { $set: { continuationApproved: true } });
    await policy(row, LATE_MORNING);
    current = new Date(LATE_MORNING);
    assert.equal((await reserve()).created, 1);
    await completePending(row);
    current = new Date(AFTERNOON);
    const deferred = await reserve();
    assert.equal(deferred.created, 1);
    assert.equal(deferred.results[0].code, 'spacing_deferred');
    const waiting = await UgcSynchronization.findOne({ accountId: row._id, status: 'pending' }).lean();
    assert.equal(new Date(waiting.notBefore).toISOString(), DEFERRED.toISOString());
    process.env.UGC_SCHEDULER_ENABLED = 'true';
    process.env.UGC_DISPATCHER_ENABLED = 'true';
    process.env.UGC_SCHEDULED_SIMULATION = 'fixture';
    const engine = createExecutionEngine({
      dailyLimitUsd: 0.5,
      dailyQuotaUnits: 2,
      now: () => current,
      leaseMs: 30000,
      pollIntervalMs: 1,
      invocationBudgetMs: 20000,
      instagram: createInstagramAdapter({
        request: async (options) => {
          const mode = options.body && options.body.resultsType === 'posts' ? 'content' : 'profile';
          if (options.method === 'POST') {
            posts += 1;
            return { status: 201, body: { data: { id: `run-${mode}-${posts}`, status: 'SUCCEEDED', defaultDatasetId: `data-${mode}-${posts}`, usageTotalUsd: 0.001 } } };
          }
          if (String(options.path).includes('/actor-runs/')) {
            return { status: 200, body: { data: { id: 'run', status: 'SUCCEEDED', defaultDatasetId: 'data-profile-1', usageTotalUsd: 0.001 } } };
          }
          if (mode === 'profile' || String(options.path).includes('data-profile')) {
            return { status: 200, body: [{ id: row.platformAccountId, username: row.handle, fullName: 'Fixture', followersCount: 12, followsCount: 3, postsCount: 1, biography: 'fixture', url: row.canonicalProfileUrl }] };
          }
          return { status: 200, body: [{ id: 'fixture-post-1', type: 'Image', ownerId: row.platformAccountId, likes: 5, comments: 1, timestamp: '2026-07-14T13:46:31.000Z', url: 'https://www.instagram.com/p/fixture-post-1/' }] };
        },
      }),
    });
    setScheduledSimulation({ financial: financial(), engine, now: () => current });
    const early = await handleDispatchRequest({ env: process.env, invocationBudgetMs: 20000 });
    assert.equal(early.body.providerRequests, 0);
    assert.equal(posts, 0);
    assert.equal(early.body.code, 'spacing_deferred');
    current = new Date(DEFERRED);
    setScheduledSimulation({ financial: financial(), engine, now: () => current });
    const submitted = await handleDispatchRequest({ env: process.env, invocationBudgetMs: 20000 });
    assert.equal(submitted.body.providerRequests, 0);
    assert.equal(posts, 2);
    delete process.env.UGC_SCHEDULER_ENABLED;
    delete process.env.UGC_DISPATCHER_ENABLED;
    delete process.env.UGC_SCHEDULED_SIMULATION;

    const blocked = await account();
    const blockedCharges = await charges(blocked);
    const blockedAuth = await authorize(blocked, blockedCharges, { authorizationKey: `twice-skip-${new mongoose.Types.ObjectId().toString()}` });
    await UgcOperationalAuthorization.updateOne({ _id: blockedAuth._id }, { $set: { continuationApproved: true } });
    await policy(blocked, AFTERNOON);
    await UgcSynchronization.create({
      accountId: blocked._id,
      creatorId: blocked.creatorId,
      platform: 'instagram',
      intent: 'manual',
      scope: 'full',
      status: 'completed',
      startedAt: new Date('2026-12-05T06:30:00.000Z'),
      completedAt: new Date('2026-12-05T06:40:00.000Z'),
    });
    current = new Date(AFTERNOON);
    const skipped = await reserve();
    assert.equal(skipped.created, 0);
    assert.equal(skipped.results[0].code, 'spacing_skipped');
    assert.equal(await UgcSynchronization.countDocuments({ accountId: blocked._id, intent: 'scheduled' }), 0);
  });

  test('refuses a fourth pilot occurrence and does not widen a 24-hour authorization', async () => {
    const row = await account();
    const historical = await charges(row);
    const authorization = await authorize(row, historical, { continuationApproved: false });
    await policy(row, MORNING);
    current = new Date(MORNING);
    assert.equal((await reserve()).created, 1);
    await completePending(row);
    current = new Date(AFTERNOON);
    const review = await reserve();
    assert.equal(review.created, 0);
    assert.equal(review.results[0].code, 'first_occurrence_review_required');
    await UgcOperationalAuthorization.updateOne({ _id: authorization._id }, { $set: { continuationApproved: true } });
    assert.equal((await reserve()).created, 1);
    await completePending(row);
    current = new Date(NEXT_MORNING);
    assert.equal((await reserve()).created, 1);
    await completePending(row);
    current = new Date(NEXT_AFTERNOON);
    const fourth = await reserve();
    assert.equal(fourth.created, 0);
    assert.equal(fourth.results[0].code, 'authorization_exhausted');
    assert.equal(await UgcSynchronization.countDocuments({ accountId: row._id, intent: 'scheduled' }), 3);

    const legacy = await account();
    const legacyCharges = await charges(legacy);
    const daily = await authorize(legacy, legacyCharges, {
      authorizationKey: `daily-${new mongoose.Types.ObjectId().toString()}`,
      cadence: null,
      intervalMs: 86400000,
      continuationApproved: undefined,
    });
    assert.equal(daily.intervalMs, 86400000);
    assert.equal(daily.cadence, null);
    const refused = await updateAutomaticSchedule(legacy._id, { enabled: true, cadence: 'twice_daily_ist' }, adminId);
    assert.equal(refused.code, 'schedule_outside_authorization');
    const stored = await UgcOperationalAuthorization.findById(daily._id).lean();
    assert.equal(stored.intervalMs, 86400000);
    assert.equal(stored.maxOccurrences, 3);
    assert.equal(stored.cumulativeExposureUsd, 1.5);

    const twelve = await account();
    await UgcSyncPolicy.create({
      accountId: twelve._id,
      creatorId: twelve.creatorId,
      platform: 'instagram',
      enabled: true,
      profileIntervalMs: 12 * 60 * 60 * 1000,
      contentIntervalMs: 12 * 60 * 60 * 1000,
      cooldownMs: 12 * 60 * 60 * 1000,
      maxContentItems: 5,
      nextEligibleAt: MORNING,
    });
    await UgcOperationalAuthorization.create({
      authorizationKey: `twelve-${new mongoose.Types.ObjectId().toString()}`,
      accountId: twelve._id,
      provider: PRIMARY_ACTOR,
      platform: 'instagram',
      operations: ['profile', 'content'],
      maxContentItems: 5,
      maxProfileExecutions: 3,
      maxContentExecutions: 3,
      remainingProfile: 3,
      remainingContent: 3,
      maxExposureUsd: 0.5,
      expiresAt: new Date(current.getTime() + 86400000),
      issuedBy: adminId,
      scope: 'recurring',
      intervalMs: 12 * 60 * 60 * 1000,
      status: 'active',
    });
    current = new Date(MORNING);
    const inactive = await reserve();
    const twelveResult = inactive.results.find((result) => String(result.accountId) === String(twelve._id));
    assert.equal(twelveResult.code, 'schedule_outside_authorization');
    assert.equal(await UgcSynchronization.countDocuments({ accountId: twelve._id }), 0);
  });

  test('reports budget, spacing, and active-sync blocks without changing cadence', async () => {
    const row = await account();
    const historical = await charges(row);
    const issued = await authorize(row, historical);
    await UgcOperationalAuthorization.updateOne({ _id: issued._id }, { $set: { continuationApproved: true } });
    await policy(row, MORNING);
    const blocked = await reserve({ concurrentReservedUsd: 0.5 });
    assert.equal(blocked.created, 0);
    assert.equal(blocked.results[0].code, 'budget_blocked');
    const saved = await UgcSyncPolicy.findOne({ accountId: row._id }).lean();
    assert.equal(saved.cadence, 'twice_daily_ist');
    assert.equal(saved.profileIntervalMs, MIN_SPACING_MS);
    await UgcSynchronization.create({
      accountId: row._id,
      creatorId: row.creatorId,
      platform: 'instagram',
      intent: 'manual',
      scope: 'full',
      status: 'completed',
      startedAt: new Date(MORNING.getTime() - (60 * 60 * 1000)),
      completedAt: MORNING,
    });
    const manual = await acceptLocalOperation({
      operation: 'synchronize',
      accountId: row._id,
      actorId: adminId,
      admin: { _id: adminId, ugcGrants: ['request_synchronization'] },
      body: { requestKey: 'manual-spacing-01' },
      now: () => current,
      readPreflight: async () => { throw new Error('preflight should not be read'); },
    });
    assert.equal(manual.code, 'minimum_spacing');
    assert.equal(manual.providerRequests, 0);
    await UgcSynchronization.create({
      accountId: row._id,
      creatorId: row.creatorId,
      platform: 'instagram',
      intent: 'manual',
      scope: 'full',
      status: 'pending',
      startedAt: current,
    });
    const overlap = await acceptLocalOperation({
      operation: 'synchronize',
      accountId: row._id,
      actorId: adminId,
      admin: { _id: adminId, ugcGrants: ['request_synchronization'] },
      body: { requestKey: 'manual-overlap-01' },
      now: () => current,
      readPreflight: async () => { throw new Error('preflight should not be read'); },
    });
    assert.equal(overlap.code, 'synchronization_in_progress');
  });

  test('allows two pilot collections on one IST day and refuses a third without raising the global cap', async () => {
    const row = await account();
    const historical = await charges(row);
    const issued = await authorize(row, historical, { dailyAccountCapUsd: 1, dailyProviderAllowanceUsd: 1 });
    await UgcOperationalAuthorization.updateOne({ _id: issued._id }, { $set: { continuationApproved: true } });
    await policy(row, MORNING);
    current = new Date(MORNING);
    const morning = await reserve({ concurrentReservedUsd: 0 });
    assert.equal(morning.created, 1);
    await completePending(row);
    current = new Date(AFTERNOON);
    const afternoon = await reserve({ concurrentReservedUsd: 0.5 });
    assert.equal(afternoon.created, 1);
    await completePending(row);
    await UgcSyncPolicy.updateOne({ accountId: row._id }, { $set: { nextEligibleAt: AFTERNOON } });
    const third = await reserve({ concurrentReservedUsd: 1 });
    assert.equal(third.created, 0);
    assert.equal(third.results[0].code, 'duplicate_occurrence');
    await UgcSyncPolicy.updateOne({ accountId: row._id }, { $set: { lastAttemptedAt: new Date(0) } });
    const manualThird = await acceptLocalOperation({
      operation: 'synchronize',
      accountId: row._id,
      actorId: adminId,
      admin: { _id: adminId, ugcGrants: ['request_synchronization'] },
      body: { requestKey: 'manual-third-01' },
      now: () => current,
      readPreflight: async () => { throw new Error('preflight should not be read'); },
    });
    assert.equal(manualThird.code, 'daily_collection_limit');
    assert.equal(manualThird.providerRequests, 0);
    const priced = await account();
    const pricedCharges = await charges(priced);
    const pricedAuth = await authorize(priced, pricedCharges, {
      authorizationKey: `twice-priced-${new mongoose.Types.ObjectId().toString()}`,
      dailyAccountCapUsd: 1,
      dailyProviderAllowanceUsd: 1,
    });
    await UgcOperationalAuthorization.updateOne({ _id: pricedAuth._id }, { $set: { continuationApproved: true } });
    await policy(priced, AFTERNOON);
    const pricedBlock = await reserve({ concurrentReservedUsd: 1 });
    const pricedResult = pricedBlock.results.find((result) => String(result.accountId) === String(priced._id));
    assert.equal(pricedResult.code, 'budget_blocked');
    const ordinary = await account();
    const ordinaryCharges = await charges(ordinary);
    const ordinaryAuth = await authorize(ordinary, ordinaryCharges, { authorizationKey: `twice-global-${new mongoose.Types.ObjectId().toString()}` });
    await UgcOperationalAuthorization.updateOne({ _id: ordinaryAuth._id }, { $set: { continuationApproved: true } });
    await policy(ordinary, AFTERNOON);
    const stillGlobal = await reserve({ concurrentReservedUsd: 0.5 });
    const ordinaryResult = stillGlobal.results.find((result) => String(result.accountId) === String(ordinary._id));
    assert.equal(ordinaryResult.code, 'budget_blocked');
    const { DEFAULT_LIMITS } = require('../services/ugc/execution/financialLimits');
    assert.equal(DEFAULT_LIMITS.maxAccountDayUsd, 0.5);
    assert.equal(DEFAULT_LIMITS.maxProviderDayUsd, 0.5);
  });

  test('recovers one eligible occurrence from a bounded scheduler batch during the open window', async () => {
    const rows = [];
    for (let index = 0; index < 2; index += 1) {
      const row = await account();
      const historical = await charges(row);
      const issued = await authorize(row, historical, { authorizationKey: `twice-batch-${index}-${new mongoose.Types.ObjectId().toString()}`, dailyAccountCapUsd: 1, dailyProviderAllowanceUsd: 1 });
      await UgcOperationalAuthorization.updateOne({ _id: issued._id }, { $set: { continuationApproved: true } });
      await policy(row, MORNING);
      rows.push(row);
    }
    current = new Date(MORNING);
    const first = await reserveDueOccurrences({ now: current, ...financial(), batchSize: 1 });
    assert.equal(first.created, 1);
    assert.equal(await UgcSynchronization.countDocuments({ intent: 'scheduled' }), 1);
    await UgcSynchronization.updateMany(
      { intent: 'scheduled' },
      { $set: { status: 'completed', completedAt: current } }
    );
    process.env.UGC_SCHEDULER_ENABLED = 'true';
    process.env.UGC_DISPATCHER_ENABLED = 'true';
    process.env.UGC_SCHEDULED_SIMULATION = 'fixture';
    const engine = createExecutionEngine({
      dailyLimitUsd: 1,
      dailyQuotaUnits: 2,
      now: () => current,
      leaseMs: 30000,
      pollIntervalMs: 1,
      invocationBudgetMs: 20000,
      instagram: createInstagramAdapter({
        request: async () => ({ status: 200, body: [] }),
      }),
    });
    setScheduledSimulation({ financial: financial(), engine, now: () => current });
    const recovered = await handleDispatchRequest({ env: process.env, invocationBudgetMs: 20000 });
    assert.equal(recovered.body.providerRequests, 0);
    assert.equal(recovered.body.recovered, 1);
    assert.equal(await UgcSynchronization.countDocuments({ intent: 'scheduled' }), 2);
    const again = await handleDispatchRequest({ env: process.env, invocationBudgetMs: 20000 });
    assert.equal(again.body.recovered, 0);
    assert.equal(await UgcSynchronization.countDocuments({ intent: 'scheduled' }), 2);
  });
});
