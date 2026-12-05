'use strict';

const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const express = require('express');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');
const UgcCreator = require('../models/UgcCreator');
const UgcCreatorAccount = require('../models/UgcCreatorAccount');
const UgcProviderExecution = require('../models/UgcProviderExecution');
const UgcBudgetDay = require('../models/UgcBudgetDay');
const UgcOperationalAuthorization = require('../models/UgcOperationalAuthorization');
const UgcOperationRequest = require('../models/UgcOperationRequest');
const UgcSynchronization = require('../models/UgcSynchronization');
const UgcSyncPolicy = require('../models/UgcSyncPolicy');
const UgcContent = require('../models/UgcContent');
const UgcContentAssociation = require('../models/UgcContentAssociation');
const UgcAccountMetricSnapshot = require('../models/UgcAccountMetricSnapshot');
const { createInstagramAdapter, PRIMARY_ACTOR } = require('../services/ugc/providers/instagram/adapter');
const { createExecutionEngine } = require('../services/ugc/execution/engine');
const { issueBoundedAuthorization, issueOperationalAuthorization, revokeOperationalAuthorization } = require('../services/ugc/execution/operationalAuthorization');
const { proposedRecurringPilot } = require('../services/ugc/execution/recurringPilot');
const { issueOperatorGrant } = require('../services/ugc/operations/permissions');
const { decideScheduledMode, evaluateScheduledProductionGate } = require('../services/ugc/sync/productionScheduleGate');
const { reserveDueOccurrences, updateAutomaticSchedule } = require('../services/ugc/sync/scheduledOccurrence');
const { handleDispatchRequest, handleScheduleRequest, setScheduledSimulation } = require('../services/ugc/sync/scheduledHttp');
const { readOperationsOverview } = require('../services/ugc/operations/readiness');

const PROVIDER = PRIMARY_ACTOR;
const ENV_KEYS = [
  'CRON_SECRET',
  'UGC_SCHEDULER_ENABLED',
  'UGC_DISPATCHER_ENABLED',
  'UGC_SCHEDULED_SIMULATION',
  'UGC_EMERGENCY_PAUSE',
  'VERCEL',
  'VERCEL_ENV',
  'UGC_ENABLED',
  'UGC_SCHEDULED_PRODUCTION',
  'UGC_PROVIDER_EXECUTION_ENABLED',
  'UGC_PRODUCTION_DB_HOST',
  'UGC_PRODUCTION_DB_NAME',
  'UGC_ATLAS_EXECUTION_ACK',
  'UGC_SCHEDULED_PRODUCTION_LIVE',
];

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

function financial(remainingUsd = 4.5) {
  return {
    preflight: preflight(remainingUsd),
    expectedAccountId: 'fixture-account',
    concurrentReservedUsd: 0,
    concurrentExecutions: 0,
  };
}

describe('scheduled Instagram synchronization', { timeout: 180000, concurrency: 1 }, () => {
  let mongo;
  let adminId;
  let current;
  let state;
  const previousEnv = {};

  before(async () => {
    ENV_KEYS.forEach((key) => { previousEnv[key] = process.env[key]; });
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_scheduled_sync' });
    adminId = new mongoose.Types.ObjectId();
    await Promise.all([
      UgcCreator.init(),
      UgcCreatorAccount.init(),
      UgcProviderExecution.init(),
      UgcBudgetDay.init(),
      UgcOperationalAuthorization.init(),
      UgcOperationRequest.init(),
      UgcSynchronization.init(),
      UgcSyncPolicy.init(),
      UgcContent.init(),
      UgcAccountMetricSnapshot.init(),
    ]);
  });

  after(async () => {
    ENV_KEYS.forEach((key) => {
      if (previousEnv[key] == null) delete process.env[key];
      else process.env[key] = previousEnv[key];
    });
    setScheduledSimulation(null);
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  beforeEach(async () => {
    current = new Date('2026-12-04T02:15:00.000Z');
    state = { posts: 0, sequence: 0, hold: false, reject: false, ambiguous: false, profileFollowers: 12 };
    setScheduledSimulation(null);
    delete process.env.UGC_SCHEDULER_ENABLED;
    delete process.env.UGC_DISPATCHER_ENABLED;
    delete process.env.UGC_SCHEDULED_SIMULATION;
    delete process.env.UGC_EMERGENCY_PAUSE;
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    await Promise.all([
      UgcCreator.deleteMany({}),
      UgcCreatorAccount.deleteMany({}),
      UgcProviderExecution.deleteMany({}),
      UgcBudgetDay.deleteMany({}),
      UgcOperationalAuthorization.deleteMany({}),
      UgcOperationRequest.deleteMany({}),
      UgcSynchronization.deleteMany({}),
      UgcSyncPolicy.deleteMany({}),
      UgcContent.deleteMany({}),
      UgcContentAssociation.deleteMany({}),
      UgcAccountMetricSnapshot.deleteMany({}),
    ]);
  });

  function adapter() {
    return createInstagramAdapter({
      request: async (options) => {
        const mode = options.body && options.body.resultsType === 'posts' ? 'content' : 'profile';
        if (options.method === 'POST') {
          state.posts += 1;
          if (state.ambiguous) {
            const error = new Error('provider timed out before a run id was stored');
            error.code = 'temporary_provider_failure';
            throw error;
          }
          if (state.reject) return { status: 400, body: { error: { message: 'rejected' } } };
          const runNumber = ++state.sequence;
          return {
            status: 201,
            body: { data: { id: `run-${mode}-${runNumber}`, status: state.hold ? 'RUNNING' : 'SUCCEEDED', defaultDatasetId: `data-${mode}-${runNumber}`, usageTotalUsd: 0.001 } },
          };
        }
        if (String(options.path).includes('/actor-runs/')) {
          const runId = decodeURIComponent(String(options.path).split('/').filter(Boolean).pop());
          return { status: 200, body: { data: { id: runId, status: state.hold ? 'RUNNING' : 'SUCCEEDED', defaultDatasetId: runId.replace('run-', 'data-'), usageTotalUsd: 0.001193 } } };
        }
        const dataMode = String(options.path).includes('data-content') ? 'content' : 'profile';
        if (dataMode === 'profile') {
          return { status: 200, body: [state.profile] };
        }
        return { status: 200, body: state.items };
      },
    });
  }

  function engine() {
    return createExecutionEngine({
      dailyLimitUsd: 0.5,
      dailyQuotaUnits: 2,
      now: () => current,
      leaseMs: 30000,
      pollIntervalMs: 1,
      invocationBudgetMs: 20000,
      instagram: adapter(),
    });
  }

  async function account(handle = 'fixture.sample') {
    const creator = await UgcCreator.create({ displayName: 'Fixture creator', status: 'active', createdBy: adminId, updatedBy: adminId });
    const row = await UgcCreatorAccount.create({
      creatorId: creator._id,
      platform: 'instagram',
      platformAccountId: '44314487500',
      handle,
      canonicalProfileUrl: `https://www.instagram.com/${handle}/`,
      normalizedAccountKey: `instagram:id:${handle}:${new mongoose.Types.ObjectId().toString()}`,
      identityStatus: 'verified',
      status: 'active',
      createdBy: adminId,
      updatedBy: adminId,
    });
    state.profile = {
      id: row.platformAccountId,
      username: row.handle,
      fullName: 'Fixture creator',
      followersCount: state.profileFollowers,
      followsCount: 3,
      postsCount: 1,
      biography: 'fixture schedule observation',
      url: row.canonicalProfileUrl,
    };
    state.items = [{
      id: `fixture-post-${state.sequence + 1}`,
      type: 'Image',
      ownerId: row.platformAccountId,
      caption: 'fixture schedule observation',
      likes: 5,
      comments: 1,
      timestamp: '2026-07-14T13:46:31.000Z',
      url: 'https://www.instagram.com/p/fixture-post-1/',
    }];
    return row;
  }

  async function charges(row) {
    const profile = await UgcProviderExecution.create({
      creatorId: row.creatorId,
      accountId: row._id,
      platform: 'instagram',
      provider: PROVIDER,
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
      provider: PROVIDER,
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
    await UgcBudgetDay.create({
      dayKey: '2026-11-30',
      provider: PROVIDER,
      limitUsd: 0.5,
      limitQuota: 2,
      reservedUsd: 0.5,
      settledUsd: 0,
      unsettledExecutionIds: [profile._id, content._id],
      spendingRestricted: false,
    });
    return [profile, content];
  }

  async function authorize(row, historical, patch = {}) {
    await issueOperatorGrant({ adminId, issuedBy: adminId, permissions: ['request_synchronization', 'manage_schedules'] });
    const issued = await issueBoundedAuthorization({
      authorizationKey: patch.authorizationKey || `scheduled-${new mongoose.Types.ObjectId().toString()}`,
      accountId: row._id,
      provider: PROVIDER,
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
      historicalExposure: {
        executionIds: historical.map((charge) => charge._id),
        amountUsd: 0.5,
      },
      expiresAt: patch.expiresAt || new Date(current.getTime() + (7 * 86400000)),
      startsAt: patch.startsAt || new Date(current.getTime() - 1000),
      scope: 'recurring',
      intervalMs: 86400000,
    }, adminId, new Date(current.getTime() - 60000));
    assert.equal(issued.ok, true, issued.code || issued.message);
    return issued.authorization;
  }

  async function duePolicy(row, when = new Date(current.getTime() - 86400000)) {
    const { authorizePolicy } = require('../services/ugc/sync/policy');
    return authorizePolicy(row._id, {
      enabled: true,
      paused: false,
      cooldownMs: 86400000,
      profileIntervalMs: 86400000,
      contentIntervalMs: 86400000,
      maxContentItems: 5,
      nextEligibleAt: when,
      now: () => current,
    });
  }

  function armSimulation() {
    process.env.UGC_SCHEDULER_ENABLED = 'true';
    process.env.UGC_DISPATCHER_ENABLED = 'true';
    process.env.UGC_SCHEDULED_SIMULATION = 'fixture';
    setScheduledSimulation({
      financial: financial(),
      engine: engine(),
      now: () => current,
    });
  }

  test('keeps production closed and permits only a disposable simulation', async () => {
    const proposal = proposedRecurringPilot(current);
    assert.equal(proposal.issued, false);
    assert.equal(proposal.maxOccurrences, 3);
    assert.equal(proposal.cumulativeExposureUsd, 1.5);
    assert.deepEqual(proposal.historicalExposure.executionIds, ['6b0d9c7f6485dc04190f76d1', '6b0d9c7f6485dc04190f76d5']);
    assert.equal(decideScheduledMode({}, { host: '127.0.0.1', name: 'ugc_scheduled_sync' }).code, 'provider_execution_disabled');
    // The Atlas execution acknowledgement is gone: a matching Atlas identity no longer needs an approval flag.
    assert.equal(evaluateScheduledProductionGate({
      VERCEL: '1',
      UGC_ENABLED: 'true',
      UGC_WATCHER_HANDOVER: 'released',
      UGC_SCOPED_VALIDATION_DB: 'true',
      UGC_SCHEDULER_ENABLED: 'true',
      UGC_PROVIDER_EXECUTION_ENABLED: 'true',
      UGC_PRODUCTION_DB_HOST: 'example.mongodb.net',
      UGC_PRODUCTION_DB_NAME: 'ugc_validation',
    }, { host: 'example.mongodb.net', name: 'ugc_validation' }).ok, true);
    assert.equal(evaluateScheduledProductionGate({
      VERCEL: '1',
      UGC_ENABLED: 'true',
      UGC_WATCHER_HANDOVER: 'released',
      UGC_SCOPED_VALIDATION_DB: 'true',
      UGC_SCHEDULED_PRODUCTION: 'approved',
      UGC_PROVIDER_EXECUTION_ENABLED: 'true',
      UGC_PRODUCTION_DB_HOST: 'db.internal',
      UGC_PRODUCTION_DB_NAME: 'ugc_validation',
      UGC_SCHEDULED_PRODUCTION_LIVE: 'true',
    }, { host: 'other.internal', name: 'ugc_validation' }).code, 'production_database_mismatch');
    assert.equal(evaluateScheduledProductionGate({
      VERCEL: '1',
      UGC_ENABLED: 'true',
      UGC_WATCHER_HANDOVER: 'released',
      UGC_SCOPED_VALIDATION_DB: 'true',
      UGC_SCHEDULED_PRODUCTION: 'approved',
      UGC_PROVIDER_EXECUTION_ENABLED: 'true',
      UGC_PRODUCTION_DB_HOST: 'db.internal',
      UGC_PRODUCTION_DB_NAME: 'guidexpert',
      UGC_SCHEDULED_PRODUCTION_LIVE: 'true',
    }, { host: 'db.internal', name: 'guidexpert' }).code, 'ugc_database_mismatch');
    assert.equal(decideScheduledMode({ UGC_EMERGENCY_PAUSE: 'true', UGC_SCHEDULED_SIMULATION: 'fixture' }, { host: '127.0.0.1', name: 'ugc_scheduled_sync' }).code, 'emergency_disabled');
    const vercel = JSON.parse(fs.readFileSync(path.join(__dirname, '../vercel.json'), 'utf8'));
    assert.equal(vercel.crons.some((cron) => String(cron.path).includes('/api/cron/ugc-schedule')), true);
    assert.equal(vercel.crons.some((cron) => String(cron.path).includes('/api/cron/ugc-dispatch')), true);
    const idle = await handleScheduleRequest({ env: {} });
    assert.equal(idle.body.code, 'scheduler_not_activated');
    assert.equal(idle.body.providerRequests, 0);
  });

  test('runs a mocked multi-day schedule through the cron handlers without a second submission', async () => {
    const row = await account();
    const historical = await charges(row);
    await authorize(row, historical);
    await duePolicy(row, new Date(current.getTime() - (3 * 86400000)));
    armSimulation();
    const first = await handleScheduleRequest({ env: process.env });
    assert.equal(first.body.providerRequests, 0);
    assert.equal(first.body.created, 1);
    const repeat = await handleScheduleRequest({ env: process.env });
    assert.equal(repeat.body.created, 0);
    assert.equal(await UgcSynchronization.countDocuments({ intent: 'scheduled' }), 1);
    state.hold = true;
    const started = await handleDispatchRequest({ env: process.env, invocationBudgetMs: 30 });
    assert.equal(started.body.providerRequests, 0);
    assert.equal(state.posts, 1);
    const duringHold = await handleDispatchRequest({ env: process.env, invocationBudgetMs: 20 });
    assert.equal(state.posts, 1);
    assert.equal(duringHold.body.providerRequests, 0);
    state.hold = false;
    current = new Date(current.getTime() + 60000);
    const finished = await handleDispatchRequest({ env: process.env, invocationBudgetMs: 20000 });
    assert.equal(finished.body.providerRequests, 0);
    assert.equal(state.posts, 2);
    const sync = await UgcSynchronization.findOne({ accountId: row._id, intent: 'scheduled' }).lean();
    assert.equal(sync.status, 'completed');
    const snapshot = await UgcAccountMetricSnapshot.findOne({ accountId: row._id }).sort({ observedAt: -1 }).lean();
    assert.equal(snapshot.followerCount.value, 12);
    const overview = await readOperationsOverview({ accountId: String(row._id) }, current);
    assert.equal(overview.accounts[0].followers, 12);
    assert.equal(overview.accounts[0].policy.enabled, true);
    assert.equal(overview.accounts[0].policy.paused, false);
    const historicalDay = await UgcBudgetDay.findOne({ dayKey: '2026-11-30' }).lean();
    assert.equal(historicalDay.reservedUsd, 0.5);
    assert.equal(await UgcProviderExecution.countDocuments({ _id: { $in: historical.map((charge) => charge._id) }, actualUsd: null, chargeState: 'unknown' }), 2);
    const next = await UgcSyncPolicy.findOne({ accountId: row._id }).lean();
    current = new Date(new Date(next.nextEligibleAt).getTime() + 1000);
    state.items[0].id = 'fixture-post-2';
    const second = await handleScheduleRequest({ env: process.env });
    assert.equal(second.body.created, 1);
    const secondRun = await handleDispatchRequest({ env: process.env, invocationBudgetMs: 20000 });
    assert.equal(secondRun.body.providerRequests, 0);
    assert.equal(state.posts, 4);
    assert.equal(await UgcSynchronization.countDocuments({ intent: 'scheduled', status: 'completed' }), 2);
    const missed = await UgcSyncPolicy.updateOne({ accountId: row._id }, { $set: { nextEligibleAt: new Date(current.getTime() - (5 * 86400000)) } });
    assert.equal(missed.modifiedCount, 1);
    const catchup = await handleScheduleRequest({ env: process.env });
    assert.equal(catchup.body.created, 1);
    assert.equal(await UgcSynchronization.countDocuments({ intent: 'scheduled' }), 3);
    const idleStarted = Date.now();
    const idle = await handleScheduleRequest({ env: process.env });
    assert.equal(idle.body.created, 0);
    assert.ok(Date.now() - idleStarted < 1000);
    assert.equal(idle.body.providerRequests, 0);
  });

  test('blocks unsafe schedule conditions before any provider submission', async () => {
    const row = await account();
    const historical = await charges(row);
    const authorization = await authorize(row, historical);
    await duePolicy(row);
    armSimulation();
    process.env.UGC_EMERGENCY_PAUSE = 'true';
    const emergency = await handleScheduleRequest({ env: process.env });
    assert.equal(emergency.body.code, 'emergency_disabled');
    delete process.env.UGC_EMERGENCY_PAUSE;
    await UgcSyncPolicy.updateOne({ accountId: row._id }, { $set: { paused: true } });
    const paused = await handleScheduleRequest({ env: process.env });
    assert.equal(paused.body.created, 0);
    await UgcSyncPolicy.updateOne({ accountId: row._id }, { $set: { paused: false } });
    await UgcProviderExecution.create({
      creatorId: row.creatorId,
      accountId: row._id,
      platform: 'instagram',
      provider: PROVIDER,
      operation: 'instagram_profile',
      idempotencyKey: `changed-${new mongoose.Types.ObjectId().toString()}`,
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
    const changed = await handleScheduleRequest({ env: process.env });
    assert.equal(changed.body.results[0].code, 'exposure_changed');
    await UgcProviderExecution.deleteOne({ idempotencyKey: /^changed-/ });
    await UgcOperationalAuthorization.updateOne({ _id: authorization._id }, { $set: { expiresAt: new Date(current.getTime() - 1000) } });
    const expired = await handleScheduleRequest({ env: process.env });
    assert.equal(expired.body.results[0].code, 'authorization_expired');
    await UgcOperationalAuthorization.updateOne({ _id: authorization._id }, { $set: { expiresAt: new Date(current.getTime() + 86400000), status: 'active' } });
    await revokeOperationalAuthorization(authorization.authorizationKey, adminId, current);
    const revoked = await handleScheduleRequest({ env: process.env });
    assert.equal(revoked.body.results[0].code, 'authorization_revoked');
    assert.equal(state.posts, 0);
    assert.equal(await UgcSynchronization.countDocuments({}), 0);
  });

  test('does not submit when money, manual work, ambiguity, or rejection blocks the run', async () => {
    const row = await account();
    const historical = await charges(row);
    await authorize(row, historical);
    await duePolicy(row);
    armSimulation();
    setScheduledSimulation({ financial: financial(1), engine: engine(), now: () => current });
    const poor = await handleScheduleRequest({ env: process.env });
    assert.equal(poor.body.created, 0);
    assert.equal(poor.body.results[0].code, 'insufficient_included_credit');
    setScheduledSimulation({ financial: financial(), engine: engine(), now: () => current });
    await UgcSynchronization.create({
      accountId: row._id,
      creatorId: row.creatorId,
      platform: 'instagram',
      intent: 'manual',
      scope: 'full',
      status: 'pending',
      claimExpiresAt: new Date(0),
    });
    const conflict = await handleScheduleRequest({ env: process.env });
    assert.equal(conflict.body.results[0].code, 'synchronization_in_progress');
    await UgcSynchronization.deleteMany({});
    const reserved = await handleScheduleRequest({ env: process.env });
    assert.equal(reserved.body.created, 1);
    const sync = await UgcSynchronization.findOne({ intent: 'scheduled' });
    sync.claimExpiresAt = new Date(current.getTime() + 60000);
    sync.claimOwner = 'other-worker';
    await sync.save();
    const stale = await handleDispatchRequest({ env: process.env, invocationBudgetMs: 20000 });
    assert.equal(stale.body.code, 'no_work');
    assert.equal(state.posts, 0);
    await UgcSynchronization.updateOne({ _id: sync._id }, { $set: { claimExpiresAt: new Date(0), claimOwner: null, claimToken: null } });
    state.ambiguous = true;
    const ambiguous = await handleDispatchRequest({ env: process.env, invocationBudgetMs: 20000 });
    assert.equal(ambiguous.body.providerRequests, 0);
    const postsAfterAmbiguous = state.posts;
    assert.equal(postsAfterAmbiguous, 1);
    state.ambiguous = false;
    const again = await handleDispatchRequest({ env: process.env, invocationBudgetMs: 20000 });
    assert.equal(again.body.providerRequests, 0);
    assert.equal(state.posts, postsAfterAmbiguous);
    const saved = await updateAutomaticSchedule(row._id, { enabled: true, paused: false, budget: { amount: 5 } }, adminId);
    assert.equal(saved.code, 'ignored_client_budget');
    const policyOnly = await updateAutomaticSchedule(row._id, { enabled: true, paused: true }, adminId);
    assert.equal(policyOnly.executionAvailable, false);
    assert.equal(policyOnly.providerRequests, 0);
  });

  test('rejects a second use of a completed one-time authorization and an unaccepted exposure', async () => {
    const row = await account();
    await issueOperatorGrant({ adminId, issuedBy: adminId, permissions: ['request_synchronization'] });
    const single = await issueOperationalAuthorization({
      authorizationKey: 'single-use-finished-01',
      accountId: row._id,
      provider: PROVIDER,
      platform: 'instagram',
      operations: ['profile', 'content'],
      maxContentItems: 5,
      maxProfileExecutions: 1,
      maxContentExecutions: 1,
      maxExposureUsd: 0.5,
      expiresAt: new Date(current.getTime() + 86400000),
      scope: 'single_use',
    }, adminId, current);
    assert.equal(single.ok, true);
    await UgcOperationalAuthorization.updateOne({ _id: single.authorization._id }, { $set: { status: 'consumed', remainingProfile: 0, remainingContent: 0 } });
    await duePolicy(row);
    const blocked = await reserveDueOccurrences({ now: current, ...financial(), preflight: financial().preflight });
    assert.equal(blocked.results[0].code, 'recurring_authorization_required');
    const historical = await charges(row);
    const open = await issueOperationalAuthorization({
      authorizationKey: 'recurring-without-exposure-01',
      accountId: row._id,
      provider: PROVIDER,
      platform: 'instagram',
      operations: ['profile', 'content'],
      maxContentItems: 5,
      maxProfileExecutions: 1,
      maxContentExecutions: 1,
      maxExposureUsd: 0.5,
      profileCapUsd: 0.1,
      contentCapUsd: 0.4,
      expiresAt: new Date(current.getTime() + 86400000),
      scope: 'recurring',
      intervalMs: 86400000,
    }, adminId, current);
    assert.equal(open.ok, true);
    const unapproved = await reserveDueOccurrences({ now: current, ...financial(), preflight: financial().preflight });
    assert.equal(unapproved.results[0].code, 'exposure_unapproved');
    assert.equal(await UgcProviderExecution.countDocuments({ _id: { $in: historical.map((charge) => charge._id) }, actualUsd: null }), 2);
    assert.equal(state.posts, 0);
  });

  test('authenticates the cron route and does not read a browser body', async () => {
    process.env.CRON_SECRET = 'scheduled-test-secret';
    process.env.UGC_SCHEDULER_ENABLED = 'true';
    process.env.UGC_SCHEDULED_SIMULATION = 'fixture';
    const app = express();
    app.use(express.json());
    app.use('/api/cron', require('../routes/cronRoutes'));
    const server = await new Promise((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    try {
      const port = server.address().port;
      const denied = await fetch(`http://127.0.0.1:${port}/api/cron/ugc-schedule`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ preflight: { remainingUsd: 4 } }) });
      assert.equal(denied.status, 401);
      const accepted = await fetch(`http://127.0.0.1:${port}/api/cron/ugc-schedule`, { method: 'POST', headers: { 'x-cron-key': process.env.CRON_SECRET } });
      const body = await accepted.json();
      assert.equal(accepted.status, 403);
      assert.equal(body.code, 'preflight_failed');
      assert.equal(body.providerRequests, 0);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
