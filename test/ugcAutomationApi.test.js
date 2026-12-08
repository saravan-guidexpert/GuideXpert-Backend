'use strict';

process.env.ADMIN_JWT_SECRET = 'automation-api-secret';

const assert = require('node:assert/strict');
const { after, before, beforeEach, describe, test } = require('node:test');
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

const Admin = require('../models/Admin');
const UgcOperatorGrant = require('../models/UgcOperatorGrant');
const UgcCreator = require('../models/UgcCreator');
const UgcCreatorAccount = require('../models/UgcCreatorAccount');
const UgcSyncPolicy = require('../models/UgcSyncPolicy');
const UgcAutomationSettings = require('../models/UgcAutomationSettings');
const UgcClassificationAttempt = require('../models/UgcClassificationAttempt');
const UgcClassificationSpendEntry = require('../models/UgcClassificationSpendEntry');
const UgcProviderExecution = require('../models/UgcProviderExecution');
const UgcBudgetDay = require('../models/UgcBudgetDay');
const UgcHistoricalCollection = require('../models/UgcHistoricalCollection');
const { buildOperationsRouter } = require('../routes/ugcOperationsRoutes');
const automation = require('../services/ugc/automation/settings');
const spendLedger = require('../services/ugc/classification/spendLedger');

const SECRET = 'automation-api-secret';
const LIVE_ENV = {
  ADMIN_JWT_SECRET: SECRET,
  VERCEL: '1', VERCEL_ENV: 'production',
  UGC_ENABLED: 'true',
  UGC_PROVIDER_EXECUTION_ENABLED: 'true',
  UGC_WATCHER_HANDOVER: 'released',
  UGC_SCOPED_VALIDATION_DB: 'true',
  UGC_LIVE_SYNC_ENABLED: 'true',
};
const ENV = { ADMIN_JWT_SECRET: SECRET, UGC_ENABLED: 'true' };
let creditReads = 0;
const readCredit = async () => {
  creditReads += 1;
  return { preflightOk: true, snapshot: { planId: 'FREE', remainingUsd: 4.25, usageUsd: 0.75, includedCreditsUsd: 5 } };
};

describe('permanent automation API', { timeout: 120000 }, () => {
  let mongo;
  let server;
  let baseUrl;
  const realFindById = Admin.findById;
  const admins = new Map();
  const viewer = { _id: new mongoose.Types.ObjectId(), isSuperAdmin: false, sectionAccess: ['ugc'] };
  const manager = { _id: new mongoose.Types.ObjectId(), isSuperAdmin: false, sectionAccess: ['ugc'] };
  const finance = { _id: new mongoose.Types.ObjectId(), isSuperAdmin: false, sectionAccess: ['ugc'] };
  const superAdmin = { _id: new mongoose.Types.ObjectId(), isSuperAdmin: true, sectionAccess: [] };
  const outsider = { _id: new mongoose.Types.ObjectId(), isSuperAdmin: false, sectionAccess: ['leads'] };
  let savedEnabled;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_automation_api_test' });
    await Promise.all([UgcOperatorGrant.createIndexes(), UgcAutomationSettings.createIndexes(), UgcSyncPolicy.createIndexes(), UgcClassificationSpendEntry.createIndexes()]);
    for (const admin of [viewer, manager, finance, superAdmin, outsider]) admins.set(String(admin._id), admin);
    Admin.findById = (id) => Promise.resolve(admins.get(String(id)) || null);
    savedEnabled = process.env.UGC_ENABLED;
    process.env.UGC_ENABLED = 'true';
    const app = express();
    app.use(express.json());
    app.use('/api/admin/ugc/operations', buildOperationsRouter({ env: ENV, readCredit }));
    app.use('/api/admin/ugc/live', buildOperationsRouter({ env: LIVE_ENV, readCredit }));
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    Admin.findById = realFindById;
    if (savedEnabled === undefined) delete process.env.UGC_ENABLED;
    else process.env.UGC_ENABLED = savedEnabled;
    if (server) await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  beforeEach(async () => {
    creditReads = 0;
    await Promise.all([
      UgcOperatorGrant.deleteMany({}), UgcAutomationSettings.deleteMany({}), UgcCreator.deleteMany({}), UgcCreatorAccount.deleteMany({}),
      UgcSyncPolicy.deleteMany({}), UgcClassificationAttempt.deleteMany({}), UgcClassificationSpendEntry.deleteMany({}),
      UgcProviderExecution.deleteMany({}), UgcBudgetDay.deleteMany({}), UgcHistoricalCollection.deleteMany({}),
    ]);
    await UgcOperatorGrant.create({ adminId: manager._id, permissions: ['manage_schedules'], issuedBy: superAdmin._id });
    await UgcOperatorGrant.create({ adminId: finance._id, permissions: ['view_financials'], issuedBy: superAdmin._id });
  });

  function request(method, route, admin, body, prefix = 'operations') {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? null : JSON.stringify(body);
      const req = http.request(`${baseUrl}/api/admin/ugc/${prefix}${route}`, {
        method,
        headers: {
          ...(admin ? { Authorization: `Bearer ${jwt.sign({ adminId: String(admin._id) }, SECRET)}` } : {}),
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
      }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { parsed = null; }
          resolve({ status: res.statusCode, body: parsed });
        });
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  async function verifiedAccount(handle = 'creator.one') {
    const creator = await UgcCreator.create({ displayName: `Creator ${handle}`, status: 'active', createdBy: superAdmin._id, updatedBy: superAdmin._id });
    return UgcCreatorAccount.create({
      creatorId: creator._id,
      platform: 'instagram',
      platformAccountId: `id-${handle}`,
      handle,
      canonicalProfileUrl: `https://www.instagram.com/${handle}/`,
      normalizedAccountKey: `instagram:id:${handle}`,
      identityStatus: 'verified',
      status: 'active',
      createdBy: superAdmin._id,
      updatedBy: superAdmin._id,
    });
  }

  describe('settings', () => {
    test('are readable by the UGC section and default to everything on', async () => {
      assert.equal((await request('GET', '/automation-settings', null)).status, 401);
      assert.equal((await request('GET', '/automation-settings', outsider)).status, 403);
      const response = await request('GET', '/automation-settings', viewer);
      assert.equal(response.status, 200);
      assert.equal(response.body.settings.automaticSyncEnabled, true);
      assert.equal(response.body.settings.automaticClassificationEnabled, true);
      assert.equal(response.body.settings.paused.active, false);
      assert.deepEqual(response.body.effective.sync, { ok: true });
      assert.equal(response.body.providerRequests, 0);
    });

    test('changing them needs the manage_schedules grant or a super administrator, and is audited', async () => {
      const denied = await request('PUT', '/automation-settings', viewer, { automaticSyncEnabled: false });
      assert.equal(denied.status, 403);
      assert.equal(denied.body.code, 'operational_permission_required');
      assert.equal((await automation.readSettings()).automaticSyncEnabled, true);

      const allowed = await request('PUT', '/automation-settings', manager, { automaticSyncEnabled: false });
      assert.equal(allowed.status, 200);
      assert.equal(allowed.body.settings.automaticSyncEnabled, false);
      assert.equal(allowed.body.effective.sync.code, 'automatic_sync_disabled');
      assert.equal(allowed.body.effective.classification.ok, true);
      assert.equal(allowed.body.audit[0].action, 'settings_changed');
      assert.equal(allowed.body.audit[0].actorId, String(manager._id));

      const bySuper = await request('PUT', '/automation-settings', superAdmin, { automaticSyncEnabled: true, automaticClassificationEnabled: false });
      assert.equal(bySuper.status, 200);
      assert.equal(bySuper.body.settings.automaticSyncEnabled, true);
      assert.equal(bySuper.body.effective.classification.code, 'automatic_classification_disabled');
    });

    test('reject a non-boolean value, an empty change, and any money field', async () => {
      const bad = await request('PUT', '/automation-settings', manager, { automaticSyncEnabled: 'no' });
      assert.equal(bad.status, 400);
      assert.equal(bad.body.code, 'invalid_value');
      const empty = await request('PUT', '/automation-settings', manager, { budget: 5, dailyLimitUsd: 1 });
      assert.equal(empty.status, 400);
      assert.equal(empty.body.code, 'nothing_to_change');
      const stored = await UgcAutomationSettings.findOne({ key: 'global' }).lean();
      assert.equal(stored, null);
    });
  });

  describe('pause and emergency stop', () => {
    test('pause, resume, emergency stop and emergency resume change what automation may do', async () => {
      const paused = await request('POST', '/automation/pause', manager, { reason: 'maintenance' });
      assert.equal(paused.status, 200);
      assert.equal(paused.body.settings.paused.active, true);
      assert.equal(paused.body.settings.paused.reason, 'maintenance');
      assert.equal(paused.body.effective.sync.code, 'automation_paused');
      assert.equal(paused.body.effective.classification.code, 'automation_paused');

      const stopped = await request('POST', '/automation/emergency-stop', manager, { reason: 'provider incident' });
      assert.equal(stopped.body.settings.emergencyStop.active, true);
      assert.equal(stopped.body.effective.sync.code, 'emergency_stop');

      const resumedOnly = await request('POST', '/automation/resume', manager, {});
      assert.equal(resumedOnly.body.settings.paused.active, false);
      assert.equal(resumedOnly.body.effective.sync.code, 'emergency_stop');

      const cleared = await request('POST', '/automation/emergency-resume', manager, {});
      assert.equal(cleared.body.settings.emergencyStop.active, false);
      assert.deepEqual(cleared.body.effective.sync, { ok: true });
      assert.deepEqual(cleared.body.audit.map((entry) => entry.action), ['emergency_resume', 'resumed', 'emergency_stop', 'paused']);
    });

    test('are refused for a viewer and a user outside the UGC section', async () => {
      for (const path of ['pause', 'resume', 'emergency-stop', 'emergency-resume']) {
        assert.equal((await request('POST', `/automation/${path}`, viewer, {})).status, 403);
        assert.equal((await request('POST', `/automation/${path}`, outsider, {})).status, 403);
        assert.equal((await request('POST', `/automation/${path}`, null, {})).status, 401);
      }
      assert.equal((await automation.readSettings()).paused.active, false);
    });

    test('the environment emergency pause is reported as effective even when settings allow work', async () => {
      const state = await automation.readSettings();
      assert.equal(automation.decide(state, 'sync', { UGC_EMERGENCY_PAUSE: 'true' }).code, 'emergency_disabled');
    });
  });

  describe('per-influencer sync', () => {
    test('turns one account on, pauses it and turns it off, with an audit line and no amount', async () => {
      const account = await verifiedAccount();
      const other = await verifiedAccount('creator.two');
      const on = await request('PUT', `/automation/accounts/${account._id}`, manager, { enabled: true });
      assert.equal(on.status, 200);
      assert.equal(on.body.enabled, true);
      assert.equal(on.body.paused, false);
      assert.equal(on.body.providerRequests, 0);

      const pausedOnly = await request('PUT', `/automation/accounts/${account._id}`, manager, { paused: true });
      assert.equal(pausedOnly.body.enabled, true);
      assert.equal(pausedOnly.body.paused, true);

      const off = await request('PUT', `/automation/accounts/${account._id}`, manager, { enabled: false, paused: false });
      assert.equal(off.body.enabled, false);
      assert.equal(await UgcSyncPolicy.countDocuments({ accountId: other._id, enabled: true }), 0);

      const settings = await request('GET', '/automation-settings', viewer);
      assert.equal(settings.body.audit[0].action, 'account_sync_changed');
      assert.equal(settings.body.audit[0].after.accountId, String(account._id));
    });

    test('the influencer directory reports an account as paused, enabled or off', async () => {
      const { listInfluencers } = require('../services/ugc/onboarding/registration');
      const account = await verifiedAccount();
      const stateOf = async () => (await listInfluencers({})).influencers.find((row) => row.id === String(account._id)).automaticSynchronization;
      assert.equal(await stateOf(), 'disabled');
      await request('PUT', `/automation/accounts/${account._id}`, manager, { enabled: true });
      assert.equal(await stateOf(), 'enabled');
      await request('PUT', `/automation/accounts/${account._id}`, manager, { paused: true });
      assert.equal(await stateOf(), 'paused');
      await request('PUT', `/automation/accounts/${account._id}`, manager, { paused: false });
      assert.equal(await stateOf(), 'enabled');
    });

    test('refuses an unverified or missing account, bad input, and a viewer', async () => {
      const account = await verifiedAccount();
      await UgcCreatorAccount.updateOne({ _id: account._id }, { $set: { identityStatus: 'unverified' } });
      assert.equal((await request('PUT', `/automation/accounts/${account._id}`, manager, { enabled: true })).status, 409);
      assert.equal((await request('PUT', `/automation/accounts/${new mongoose.Types.ObjectId()}`, manager, { enabled: true })).status, 404);
      assert.equal((await request('PUT', '/automation/accounts/not-an-id', manager, { enabled: true })).status, 400);
      assert.equal((await request('PUT', `/automation/accounts/${account._id}`, manager, {})).status, 400);
      assert.equal((await request('PUT', `/automation/accounts/${account._id}`, manager, { enabled: 'yes' })).status, 400);
      assert.equal((await request('PUT', `/automation/accounts/${account._id}`, viewer, { enabled: true })).status, 403);
    });
  });

  describe('overview', () => {
    test('shows accounts, queue, historical progress, schedule and providers without amounts', async () => {
      const account = await verifiedAccount();
      await request('PUT', `/automation/accounts/${account._id}`, manager, { enabled: true });
      await UgcClassificationAttempt.collection.insertMany([
        { idempotencyKey: 'a1', platform: 'instagram', contentId: new mongoose.Types.ObjectId(), platformContentId: 'q1', status: 'awaiting_evidence', failureReason: 'historical_video_queue', queueSource: 'new_post', attemptCount: 0, maxAttempts: 3, rateLimitedCount: 1, queueNextAt: new Date(Date.now() + 600000), createdAt: new Date(), updatedAt: new Date() },
        { idempotencyKey: 'a2', platform: 'instagram', contentId: new mongoose.Types.ObjectId(), platformContentId: 'q2', status: 'awaiting_evidence', failureReason: 'historical_video_queue', queueSource: 'historical', attemptCount: 0, maxAttempts: 3, createdAt: new Date(), updatedAt: new Date() },
        { idempotencyKey: 'a3', platform: 'instagram', contentId: new mongoose.Types.ObjectId(), platformContentId: 'q3', status: 'skipped', error: { code: 'media_expired' }, attemptCount: 1, maxAttempts: 3, createdAt: new Date(), updatedAt: new Date() },
      ]);
      await UgcHistoricalCollection.collection.insertOne({
        accountId: account._id, creatorId: account.creatorId, platform: 'instagram', status: 'collecting', requestedBy: manager._id,
        classifyAfterCollection: true, progress: { retrievedUnique: 40, newlyStored: 30, batchesCompleted: 2 },
        budget: { spentUsd: 1.5 }, createdAt: new Date(), updatedAt: new Date(),
      });

      const response = await request('GET', '/automation-overview', viewer);
      assert.equal(response.status, 200);
      const body = response.body;
      assert.equal(body.accounts.total, 1);
      assert.equal(body.accounts.rows[0].automaticSync.enabled, true);
      assert.equal(body.accounts.rows[0].creatorName, 'Creator creator.one');
      assert.equal(body.classification.queue.queued, 2);
      assert.deepEqual(body.classification.queue.bySource, { new_post: 1, historical: 1 });
      assert.equal(body.classification.queue.waitingForProviderRateLimit, 1);
      assert.ok(body.classification.queue.nextRetryAt);
      assert.equal(body.classification.queue.failureReasons7d.media_expired, 1);
      assert.equal(body.historical.active.length, 1);
      assert.equal(body.historical.active[0].retrieved, 40);
      assert.equal(body.historical.active[0].classifyAfterCollection, true);
      assert.deepEqual(body.sync.schedule.windows.map((w) => w.hour), [6, 16]);
      assert.equal(body.sync.schedule.timezone, 'Asia/Kolkata');
      assert.ok(body.sync.schedule.nextWindowAt);
      assert.equal(typeof body.providers.apify.configured, 'boolean');
      assert.equal(body.effective.sync.ok, true);
      assert.equal(body.providerRequests, 0);
      const text = JSON.stringify(body);
      assert.equal(/Usd|spentUsd|budget/i.test(text), false, 'no amount may appear in the overview');
    });

    test('reports the pause in the effective state and is refused outside the UGC section', async () => {
      await request('POST', '/automation/pause', manager, { reason: 'check' });
      const response = await request('GET', '/automation-overview', viewer);
      assert.equal(response.body.effective.sync.code, 'automation_paused');
      assert.equal(response.body.settings.paused.active, true);
      assert.equal((await request('GET', '/automation-overview', outsider)).status, 403);
    });
  });

  describe('financial summary', () => {
    test('needs the view_financials grant', async () => {
      assert.equal((await request('GET', '/financial-summary', null)).status, 401);
      const denied = await request('GET', '/financial-summary', viewer);
      assert.equal(denied.status, 403);
      assert.equal(denied.body.code, 'financial_permission_undefined');
      assert.equal(creditReads, 0);
    });

    test('reports Apify and OpenAI spend, confirmed versus estimated, unresolved exposure and the balance without blocking', async () => {
      const account = await verifiedAccount();
      const now = new Date();
      const day = now.toISOString().slice(0, 10);
      const base = {
        creatorId: account.creatorId, accountId: account._id, platform: 'instagram', provider: 'apify/instagram-scraper',
        idempotencyKey: 'x', maxApprovedUsd: 0, estimatedQuotaUnits: 0, request: { profileUrl: 'https://www.instagram.com/a/' },
        budgetDayKey: day, createdAt: now, updatedAt: now,
      };
      await UgcProviderExecution.collection.insertMany([
        { ...base, idempotencyKey: 'k1', operation: 'instagram_content', status: 'succeeded', chargeState: 'known', actualUsd: 0.12, estimatedUsd: 0.1, reservedUsd: 0 },
        { ...base, idempotencyKey: 'k2', operation: 'instagram_content_history', status: 'succeeded', chargeState: 'known', actualUsd: 0.5, estimatedUsd: 0.4, reservedUsd: 0 },
        { ...base, idempotencyKey: 'k3', operation: 'instagram_profile', status: 'ambiguous_submission', chargeState: 'unknown', actualUsd: null, estimatedUsd: 0.03, reservedUsd: 0.03, budgetStatus: 'unsettled' },
      ]);
      await UgcBudgetDay.create({ dayKey: day, provider: 'apify-media-recovery', settledUsd: 0.07, reservedUsd: 0 });

      const contentId = new mongoose.Types.ObjectId();
      const reservation = await spendLedger.reserveSpend({ contentId, platformContentId: 'post-1', estimateUsd: 0.01, now });
      assert.equal(reservation.ok, true);
      await spendLedger.markPaidRisk({ reservationToken: reservation.reservationToken, now });
      const settled = await spendLedger.settleSpend({
        reservationToken: reservation.reservationToken,
        settlement: {
          confirmedUsd: 0.004,
          estimatedUsd: 0.002,
          unresolvedExposureUsd: 0.001,
          classification: { submitted: true, state: 'done' },
          transcription: { submitted: true, state: 'done' },
        },
        now,
      });
      assert.equal(settled.ok, true);

      const response = await request('GET', '/financial-summary', finance);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      const body = response.body;
      assert.equal(body.informationalOnly, true);
      assert.equal(body.blocksWork, false);
      assert.equal(body.apify.today.sync.confirmedUsd, 0.12);
      assert.equal(body.apify.today.historical.confirmedUsd, 0.5);
      assert.equal(body.apify.allTime.sync.unresolvedRequests, 1);
      assert.equal(body.apify.allTime.sync.unresolvedUsd, 0.03);
      assert.equal(body.apify.allTime.requests, 3);
      assert.equal(body.apify.mediaRecovery.todayUsd, 0.07);
      assert.deepEqual(body.apify.credit, { status: 'available', planId: 'FREE', remainingUsd: 4.25, usageUsd: 0.75, includedCreditsUsd: 5 });
      assert.equal(body.openai.today.items, 1);
      assert.equal(body.openai.today.classificationRequests, 1);
      assert.equal(body.openai.today.transcriptionRequests, 1);
      assert.equal(body.openai.breakdown.contentWithTranscription.items, 1);
      assert.equal(body.openai.costPerContentUsd > 0, true);
      assert.equal(body.openai.allTime.confirmedUsd, 0.004);
      assert.equal(body.openai.allTime.unresolvedUsd > 0, true);
      assert.equal(body.unresolvedExposure.openaiUsd > 0, true);
      assert.equal(body.openai.balance.status, 'unavailable');
      assert.equal(body.estimatedVersusActual.apifyConfirmedUsd, 0.62);
      assert.equal(body.unresolvedExposure.apifyUsd, 0.03);
      assert.equal(body.unresolvedExposure.unresolvedProviderRequests, 1);
      assert.equal(body.providerRequests, 0);
      assert.equal(creditReads, 1);
    });

    test('a spend total of any size never changes the automation decision', async () => {
      const now = new Date();
      for (let i = 0; i < 12; i += 1) {
        const result = await spendLedger.reserveSpend({ contentId: new mongoose.Types.ObjectId(), platformContentId: `big-${i}`, estimateUsd: 50, now });
        assert.equal(result.ok, true);
      }
      const settings = await automation.readSettings();
      assert.deepEqual(automation.decide(settings, 'classification', {}), { ok: true });
      assert.deepEqual(automation.decide(settings, 'sync', {}), { ok: true });
    });
  });

  describe('account overview without authorization', () => {
    test('manual actions and the schedule are available with no authorization of any kind on record', async () => {
      await UgcOperatorGrant.create({ adminId: viewer._id, permissions: ['request_synchronization', 'manage_schedules'], issuedBy: superAdmin._id });
      const account = await verifiedAccount();
      await request('PUT', `/automation/accounts/${account._id}`, manager, { enabled: true });
      const response = await request('GET', '/overview', viewer, undefined, 'live');
      assert.equal(response.status, 200, JSON.stringify(response.body));
      const row = response.body.accounts.find((entry) => entry.accountId === String(account._id));
      assert.equal(row.authorization.required, false);
      assert.equal(row.authorization.code, 'not_required');
      assert.equal(row.actions.refresh_content.available, true);
      assert.equal(row.actions.full_synchronization.available, true);
      assert.equal(row.schedule.automatic, 'enabled');
      assert.equal(row.schedule.executionAvailable, true);
      assert.equal(row.schedule.manageable, true);
      assert.equal(row.blockers.some((text) => /authoriz/i.test(text)), false);
      const text = JSON.stringify(response.body);
      assert.equal(/recurring|remainingOccurrences|authorizationStatus/i.test(text), false);
    });
  });

  describe('provider readiness', () => {
    test('unresolved provider charges are listed for information and never block', async () => {
      const account = await verifiedAccount();
      const now = new Date();
      await UgcProviderExecution.collection.insertOne({
        creatorId: account.creatorId, accountId: account._id, platform: 'instagram', provider: 'apify/instagram-scraper',
        idempotencyKey: 'unknown-1', operation: 'instagram_content', status: 'ambiguous_submission', chargeState: 'unknown',
        estimatedUsd: 0.03, reservedUsd: 0.03, maxApprovedUsd: 0, estimatedQuotaUnits: 0, budgetStatus: 'unsettled',
        request: { profileUrl: 'https://www.instagram.com/a/' }, createdAt: now, updatedAt: now,
      });
      const saved = process.env.APIFY_API_TOKEN;
      delete process.env.APIFY_API_TOKEN;
      try {
        const response = await request('GET', '/providers', viewer);
        assert.equal(response.status, 200);
        assert.equal(response.body.instagram.unknownChargeBlocked, false);
        assert.equal(response.body.instagram.unknownChargeCount, 1);
        assert.equal(response.body.gates.historicalExposure.status, 'informational');
        assert.equal(response.body.gates.historicalExposure.exposure.admissionBlocked, false);
        assert.equal(JSON.stringify(response.body).includes('recurring authorization'), false);
        const overview = await request('GET', '/overview', viewer);
        assert.equal('recurringAuthorizationRequired' in overview.body, false);
      } finally {
        if (saved !== undefined) process.env.APIFY_API_TOKEN = saved;
      }
    });
  });
});
