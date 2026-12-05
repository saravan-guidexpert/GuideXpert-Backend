'use strict';

const { describe, test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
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
const UgcOperationRequest = require('../models/UgcOperationRequest');
const { issueBoundedAuthorization } = require('../services/ugc/execution/operationalAuthorization');
const { issueOperatorGrant } = require('../services/ugc/operations/permissions');
const { authorizePolicy } = require('../services/ugc/sync/policy');
const { reserveDueOccurrences } = require('../services/ugc/sync/scheduledOccurrence');
const { MIN_SPACING_MS } = require('../services/ugc/sync/cadence');
const { PRIMARY_ACTOR } = require('../services/ugc/providers/instagram/adapter');
const {
  isValidUgcExternalCronSecret,
  isRejectedExternalSecretValue,
  ugcExternalAuthVerificationResult,
} = require('../utils/ugcExternalCronAuth');
const { isValidCronSecret, getAcceptableCronSecrets } = require('../utils/cronSecret');

const EXTERNAL = 'ugc-external-cron-secret-key-24ch';
const SHARED = 'shared-vercel-cron-secret-key';
const MORNING = new Date('2026-12-05T00:30:00.000Z');

function financial(overrides = {}) {
  return {
    preflight: {
      planId: 'FREE',
      isPaying: false,
      monthlyBasePriceUsd: 0,
      includedCreditsUsd: 5,
      usageCeilingUsd: 5,
      usageUsd: 0.5,
      remainingUsd: 4.5,
      activeRunCount: 0,
      pricingModel: 'PAY_PER_EVENT',
      userId: 'fixture-account',
    },
    expectedAccountId: 'fixture-account',
    concurrentReservedUsd: 0,
    concurrentExecutions: 0,
    ...overrides,
  };
}

async function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

describe('UGC external cron authentication', { timeout: 120000, concurrency: 1 }, () => {
  let mongo;
  let adminId;
  let previousEnv;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_external_cron' });
    adminId = new mongoose.Types.ObjectId();
    await Promise.all([
      UgcCreator.init(),
      UgcCreatorAccount.init(),
      UgcProviderExecution.init(),
      UgcBudgetDay.init(),
      UgcOperationalAuthorization.init(),
      UgcSynchronization.init(),
      UgcSyncPolicy.init(),
      UgcOperationRequest.init(),
    ]);
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  beforeEach(async () => {
    previousEnv = { ...process.env };
    process.env.CRON_SECRET = SHARED;
    delete process.env.GUIDEXPERT_CRON_SECRET;
    process.env.UGC_EXTERNAL_CRON_SECRET = EXTERNAL;
    process.env.UGC_SCHEDULER_ENABLED = 'true';
    process.env.UGC_SCHEDULED_SIMULATION = 'fixture';
    await Promise.all([
      UgcCreator.deleteMany({}),
      UgcCreatorAccount.deleteMany({}),
      UgcProviderExecution.deleteMany({}),
      UgcBudgetDay.deleteMany({}),
      UgcOperationalAuthorization.deleteMany({}),
      UgcSynchronization.deleteMany({}),
      UgcSyncPolicy.deleteMany({}),
      UgcOperationRequest.deleteMany({}),
    ]);
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in previousEnv)) delete process.env[key];
    }
    Object.assign(process.env, previousEnv);
  });

  test('rejects missing, empty, and placeholder external secrets', () => {
    assert.equal(isRejectedExternalSecretValue(''), true);
    assert.equal(isRejectedExternalSecretValue('short'), true);
    assert.equal(isRejectedExternalSecretValue('your_ugc_external_cron_secret_key'), true);
    assert.equal(isRejectedExternalSecretValue(EXTERNAL), false);
    assert.equal(isValidUgcExternalCronSecret(EXTERNAL, { UGC_EXTERNAL_CRON_SECRET: 'your_placeholder_value_here_long' }), false);
    assert.equal(isValidUgcExternalCronSecret(EXTERNAL, { UGC_EXTERNAL_CRON_SECRET: EXTERNAL }), true);
    assert.equal(getAcceptableCronSecrets().includes(EXTERNAL), false);
  });

  test('valid dedicated secret authenticates GET ugc-schedule; invalid/missing returns 401', async () => {
    const app = express();
    app.use('/api/cron', require('../routes/cronRoutes'));
    const server = await listen(app);
    try {
      const port = server.address().port;
      const base = `http://127.0.0.1:${port}/api/cron/ugc-schedule`;

      const missing = await fetch(base, { method: 'GET' });
      assert.equal(missing.status, 401);

      const wrong = await fetch(base, {
        method: 'GET',
        headers: { Authorization: 'Bearer not-the-external-secret-value!!!!' },
      });
      assert.equal(wrong.status, 401);

      const accepted = await fetch(base, {
        method: 'GET',
        headers: { Authorization: `Bearer ${EXTERNAL}` },
      });
      const body = await accepted.json();
      // The schedule needs no provider preflight: with nothing due it answers 200 and reserves nothing.
      assert.equal(accepted.status, 200);
      assert.equal(body.code, 'no_work');
      assert.equal(body.providerRequests, 0);
      assert.equal(body.executed, false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('dedicated secret cannot authenticate unrelated cron endpoints including ugc-dispatch', async () => {
    const app = express();
    app.use('/api/cron', require('../routes/cronRoutes'));
    const server = await listen(app);
    try {
      const port = server.address().port;
      const headers = { Authorization: `Bearer ${EXTERNAL}` };
      const paths = [
        '/api/cron/ugc-dispatch',
        '/api/cron/send-reminders',
        '/api/cron/send-guidance-reminders',
        '/api/cron/send-iit-reminders',
        '/api/cron/support-email-reconcile',
        '/api/cron/process-chatbot-inbound',
        '/api/cron/ugc-scheduler',
      ];
      for (const path of paths) {
        const res = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'GET', headers });
        assert.equal(res.status, 401, path);
      }
      const postSchedule = await fetch(`http://127.0.0.1:${port}/api/cron/ugc-schedule`, {
        method: 'POST',
        headers,
      });
      assert.equal(postSchedule.status, 401);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('existing Vercel shared authentication continues working on schedule and dispatch', async () => {
    const app = express();
    app.use('/api/cron', require('../routes/cronRoutes'));
    const server = await listen(app);
    try {
      const port = server.address().port;
      const schedule = await fetch(`http://127.0.0.1:${port}/api/cron/ugc-schedule`, {
        method: 'GET',
        headers: { 'x-cron-key': SHARED },
      });
      const scheduleBody = await schedule.json();
      assert.equal(schedule.status, 200);
      assert.equal(scheduleBody.code, 'no_work');
      assert.equal(scheduleBody.providerRequests, 0);

      const dispatch = await fetch(`http://127.0.0.1:${port}/api/cron/ugc-dispatch`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${SHARED}` },
      });
      const dispatchBody = await dispatch.json();
      assert.equal(dispatch.status, 403);
      assert.ok(['dispatcher_not_activated', 'provider_execution_disabled'].includes(dispatchBody.code));
      assert.equal(dispatchBody.providerRequests, 0);

      assert.equal(isValidCronSecret(SHARED), true);
      assert.equal(isValidCronSecret(EXTERNAL), false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('authentication verification endpoint causes zero provider calls and zero mutations', async () => {
    const beforeSync = await UgcSynchronization.countDocuments({});
    const beforeReq = await UgcOperationRequest.countDocuments({});
    const beforeAuth = await UgcOperationalAuthorization.countDocuments({});
    const beforeExec = await UgcProviderExecution.countDocuments({});

    const app = express();
    app.use('/api/cron', require('../routes/cronRoutes'));
    const server = await listen(app);
    try {
      const port = server.address().port;
      const denied = await fetch(`http://127.0.0.1:${port}/api/cron/ugc-external-auth`, { method: 'GET' });
      assert.equal(denied.status, 401);

      const sharedDenied = await fetch(`http://127.0.0.1:${port}/api/cron/ugc-external-auth`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${SHARED}` },
      });
      assert.equal(sharedDenied.status, 401);

      const ok = await fetch(`http://127.0.0.1:${port}/api/cron/ugc-external-auth`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${EXTERNAL}` },
      });
      const body = await ok.json();
      assert.equal(ok.status, 200);
      assert.equal(body.code, 'ugc_external_cron_ok');
      assert.equal(body.providerRequests, 0);
      assert.equal(body.openaiRequests, 0);
      assert.equal(body.apifyRequests, 0);
      assert.equal(body.mutations, false);
      assert.equal(body.executed, false);
      assert.deepEqual(body, ugcExternalAuthVerificationResult());
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }

    assert.equal(await UgcSynchronization.countDocuments({}), beforeSync);
    assert.equal(await UgcOperationRequest.countDocuments({}), beforeReq);
    assert.equal(await UgcOperationalAuthorization.countDocuments({}), beforeAuth);
    assert.equal(await UgcProviderExecution.countDocuments({}), beforeExec);
  });

  test('concurrent scheduler invocations cannot create duplicate paid operations', async () => {
    const creator = await UgcCreator.create({
      displayName: 'External cron creator',
      status: 'active',
      createdBy: adminId,
      updatedBy: adminId,
    });
    const account = await UgcCreatorAccount.create({
      creatorId: creator._id,
      platform: 'instagram',
      handle: 'external.cron',
      platformAccountId: '44314487599',
      canonicalProfileUrl: 'https://www.instagram.com/external.cron/',
      normalizedAccountKey: `instagram:id:external:${new mongoose.Types.ObjectId().toString()}`,
      identityStatus: 'verified',
      status: 'active',
      createdBy: adminId,
      updatedBy: adminId,
    });
    const historical = [];
    for (const [operation, reservedUsd] of [['instagram_profile', 0.1], ['instagram_content', 0.4]]) {
      historical.push(await UgcProviderExecution.create({
        accountId: account._id,
        creatorId: creator._id,
        platform: 'instagram',
        provider: PRIMARY_ACTOR,
        operation,
        idempotencyKey: `external-historical-${operation}-${account._id.toString()}`,
        providerRunId: null,
        status: 'failed',
        estimatedUsd: reservedUsd,
        reservedUsd,
        actualUsd: null,
        maxApprovedUsd: reservedUsd,
        chargeState: 'unknown',
        estimatedQuotaUnits: 0,
        budgetStatus: 'unsettled',
        request: { profileUrl: 'https://www.instagram.com/external.cron/' },
        createdBy: adminId,
        updatedBy: adminId,
      }));
    }
    await issueOperatorGrant({
      adminId,
      issuedBy: adminId,
      permissions: ['request_synchronization', 'manage_schedules'],
    });
    const issued = await issueBoundedAuthorization({
      authorizationKey: `external-cron-${account._id.toString()}`,
      accountId: account._id,
      provider: PRIMARY_ACTOR,
      platform: 'instagram',
      operations: ['profile', 'content'],
      maxContentItems: 5,
      maxProfileExecutions: 3,
      maxContentExecutions: 3,
      maxOccurrences: 3,
      maxExposureUsd: 0.5,
      profileCapUsd: 0.1,
      contentCapUsd: 0.4,
      cumulativeExposureUsd: 1.5,
      historicalExposure: { executionIds: historical.map((charge) => charge._id), amountUsd: 0.5 },
      expiresAt: new Date(MORNING.getTime() + (7 * 86400000)),
      startsAt: new Date('2026-12-01T00:00:00.000Z'),
      scope: 'recurring',
      intervalMs: MIN_SPACING_MS,
      cadence: 'twice_daily_ist',
      continuationApproved: false,
      dailyAccountCapUsd: 1,
      dailyProviderAllowanceUsd: 1,
    }, adminId, new Date(MORNING.getTime() - 60000));
    assert.equal(issued.ok, true, issued.message || issued.code);
    await UgcOperationalAuthorization.updateOne(
      { _id: issued.authorization._id },
      { $set: { continuationApproved: true } }
    );
    await authorizePolicy(account._id, {
      enabled: true,
      cadence: 'twice_daily_ist',
      profileIntervalMs: MIN_SPACING_MS,
      contentIntervalMs: MIN_SPACING_MS,
      cooldownMs: MIN_SPACING_MS,
      maxContentItems: 5,
      nextEligibleAt: MORNING,
      now: () => MORNING,
    });

    const input = { now: MORNING, ...financial() };
    const [first, second] = await Promise.all([
      reserveDueOccurrences(input),
      reserveDueOccurrences(input),
    ]);
    const created = [first, second].reduce((sum, result) => sum + Number(result.created || 0), 0);
    assert.equal(created, 1);
    assert.equal(await UgcSynchronization.countDocuments({ accountId: account._id }), 1);
    assert.equal(await UgcOperationRequest.countDocuments({ accountId: account._id }), 1);
    const newExecutions = await UgcProviderExecution.countDocuments({
      accountId: account._id,
      _id: { $nin: historical.map((row) => row._id) },
    });
    assert.equal(newExecutions, 0);
  });
});
