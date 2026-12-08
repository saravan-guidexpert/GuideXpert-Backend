'use strict';

const assert = require('node:assert/strict');
const { after, before, beforeEach, describe, test } = require('node:test');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

const Settings = require('../models/UgcAutomationSettings');
const UgcBudgetDay = require('../models/UgcBudgetDay');
const UgcSyncPolicy = require('../models/UgcSyncPolicy');
const automation = require('../services/ugc/automation/settings');
const budget = require('../services/ugc/execution/budget');
const { ensurePermanentAutomation, MIGRATION_VERSION } = require('../services/ugc/migration/permanentAutomation');
const { evaluateScheduledProductionGate } = require('../services/ugc/sync/productionScheduleGate');
const { admitMultimedia } = require('../services/ugc/media/cost');
const { admitClassification } = require('../services/ugc/classification/budget');
const { classificationWritesBlocked } = require('../services/ugc/classification/writeGate');
const { handleScheduleRequest, handleDispatchRequest, setScheduledSimulation } = require('../services/ugc/sync/scheduledHttp');
const { FINANCIAL_MODE, financialAdmissionRequired } = require('../services/ugc/financial/mode');

describe('permanent unrestricted automation foundation', () => {
  let mongo;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_permanent_foundation_test' });
    await Promise.all([Settings.createIndexes(), UgcBudgetDay.createIndexes(), UgcSyncPolicy.createIndexes()]);
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  beforeEach(async () => {
    await Promise.all([Settings.deleteMany({}), UgcBudgetDay.deleteMany({}), UgcSyncPolicy.deleteMany({}), require('../models/UgcCreatorAccount').collection.deleteMany({}), require('../models/UgcCreator').collection.deleteMany({})]);
  });

  describe('mode', () => {
    test('is unrestricted and admission never depends on money', () => {
      assert.equal(FINANCIAL_MODE, 'unrestricted');
      assert.equal(financialAdmissionRequired(), false);
    });

    test('approval flags, ceilings and quotas no longer decide admission', () => {
      const env = { UGC_OPENAI_API_KEY: 'k' };
      const media = admitMultimedia({ durationSeconds: 90, frames: 12 }, env);
      assert.equal(media.admitted, true);
      assert.equal(media.configuredMaxExposureUsd, null);
      assert.equal(admitClassification({}, env).admitted, true);
      // Still closed for the reasons that are not financial.
      assert.equal(admitClassification({}, {}).admitted, false);
      assert.equal(admitClassification({}, { ...env, UGC_EMERGENCY_PAUSE: 'true' }).admitted, false);
      assert.equal(admitMultimedia({}, { ...env, UGC_EMERGENCY_PAUSE: 'true' }).admitted, false);
    });

    test('the production schedule gate has no approval acknowledgements', () => {
      const env = {
        VERCEL: '1', VERCEL_ENV: 'production',
        UGC_ENABLED: 'true',
        UGC_WATCHER_HANDOVER: 'released',
        UGC_SCOPED_VALIDATION_DB: 'true',
        UGC_PROVIDER_EXECUTION_ENABLED: 'true',
        UGC_PRODUCTION_DB_HOST: 'db.internal',
        UGC_PRODUCTION_DB_NAME: 'ugc_validation',
      };
      const result = evaluateScheduledProductionGate(env, { host: 'db.internal', name: 'ugc_validation' });
      assert.deepEqual(result, { ok: true, mode: 'production' });
      assert.equal(evaluateScheduledProductionGate({ ...env, UGC_EMERGENCY_PAUSE: 'true' }, { host: 'db.internal', name: 'ugc_validation' }).code, 'emergency_disabled');
    });

    test('classification writes are allowed on the scoped database without an approval flag', () => {
      assert.equal(classificationWritesBlocked({ UGC_SCOPED_VALIDATION_DB: 'true', UGC_VALIDATION_DB_NAME: 'ugc_validation' }), false);
    });
  });

  describe('automation settings', () => {
    test('default to everything on and nothing paused, without writing', async () => {
      const read = await automation.readSettings();
      assert.equal(read.source, 'default');
      assert.equal(read.automaticSyncEnabled, true);
      assert.equal(read.automaticClassificationEnabled, true);
      assert.equal(await Settings.countDocuments(), 0);
      assert.deepEqual(await automation.assertAutomationAllowed('any', { env: {} }), { ok: true });
    });

    test('toggle each automation, with an audit entry', async () => {
      const off = await automation.updateSettings({ automaticClassificationEnabled: false }, { actorId: 'admin1' });
      assert.equal(off.ok, true);
      assert.equal(off.settings.automaticClassificationEnabled, false);
      assert.equal((await automation.assertAutomationAllowed('classification', { env: {} })).code, 'automatic_classification_disabled');
      assert.equal((await automation.assertAutomationAllowed('sync', { env: {} })).ok, true);
      const row = await Settings.findOne({ key: 'global' }).lean();
      assert.equal(row.audit.length, 1);
      assert.equal(row.audit[0].actorId, 'admin1');
      assert.equal(row.audit[0].before.automaticClassificationEnabled, true);
      assert.equal(row.version, 1);
      assert.equal((await automation.updateSettings({ automaticSyncEnabled: 'no' })).code, 'invalid_value');
      assert.equal((await automation.updateSettings({})).code, 'nothing_to_change');
    });

    test('pause, resume and emergency stop refuse new work with distinct reasons', async () => {
      await automation.pauseAutomation({ actorId: 'a', reason: 'maintenance' });
      assert.equal((await automation.assertAutomationAllowed('sync', { env: {} })).code, 'automation_paused');
      await automation.resumeAutomation({ actorId: 'a' });
      assert.equal((await automation.assertAutomationAllowed('sync', { env: {} })).ok, true);
      await automation.emergencyStop({ actorId: 'a', reason: 'provider incident' });
      assert.equal((await automation.assertAutomationAllowed('classification', { env: {} })).code, 'emergency_stop');
      assert.equal((await automation.assertAutomationAllowed('any', { env: { UGC_EMERGENCY_PAUSE: 'true' } })).code, 'emergency_disabled');
      await automation.emergencyResume({ actorId: 'a' });
      assert.equal((await automation.assertAutomationAllowed('any', { env: {} })).ok, true);
      const row = await Settings.findOne({ key: 'global' }).lean();
      assert.deepEqual(row.audit.map((entry) => entry.action), ['paused', 'resumed', 'emergency_stop', 'emergency_resume']);
    });

    test('the audit trail is capped', async () => {
      for (let i = 0; i < 205; i += 1) await automation.updateSettings({ automaticSyncEnabled: i % 2 === 0 });
      const row = await Settings.findOne({ key: 'global' }).lean();
      assert.equal(row.audit.length, 200);
    });
  });

  describe('record-only ledger', () => {
    test('reserves without a limit and keeps counting past any former ceiling', async () => {
      for (let i = 0; i < 12; i += 1) {
        const result = await budget.reserveExecution({
          dayKey: '2026-12-05',
          provider: 'apify',
          executionId: new mongoose.Types.ObjectId(),
          usd: 5,
          quota: 3,
        });
        assert.equal(result.ok, true);
      }
      const day = await UgcBudgetDay.findOne({ dayKey: '2026-12-05', provider: 'apify' }).lean();
      assert.equal(day.reservedUsd, 60);
      assert.equal(day.reservedQuota, 36);
      assert.equal(day.executionIds.length, 12);
      assert.equal(day.limitUsd, null);
    });

    test('is idempotent per execution and safe under concurrency', async () => {
      const executionId = new mongoose.Types.ObjectId();
      const args = { dayKey: '2026-12-06', provider: 'apify', executionId, usd: 1, quota: 1 };
      const results = await Promise.all([
        budget.reserveExecution(args),
        budget.reserveExecution(args),
        budget.reserveExecution({ ...args, executionId: new mongoose.Types.ObjectId() }),
        budget.reserveExecution({ ...args, executionId: new mongoose.Types.ObjectId() }),
      ]);
      assert.ok(results.every((row) => row.ok === true));
      const day = await UgcBudgetDay.findOne({ dayKey: '2026-12-06', provider: 'apify' }).lean();
      assert.equal(day.executionIds.length, 3);
      assert.equal(day.reservedUsd, 3);
    });

    test('ignores a restriction and a limit left on an old day row', async () => {
      await UgcBudgetDay.create({ dayKey: '2026-12-07', provider: 'apify', limitUsd: 0.0528, limitQuota: 8, spendingRestricted: true });
      const result = await budget.reserveExecution({
        dayKey: '2026-12-07', provider: 'apify', executionId: new mongoose.Types.ObjectId(), usd: 10, quota: 50,
      });
      assert.equal(result.ok, true);
      const day = await UgcBudgetDay.findOne({ dayKey: '2026-12-07', provider: 'apify' }).lean();
      assert.equal(day.reservedUsd, 10);
      assert.equal(day.limitUsd, 0.0528, 'the old limit is kept as history');
    });
  });

  describe('migration', () => {
    const env = { UGC_SCOPED_VALIDATION_DB: 'true' };

    test('is additive, idempotent and leaves pilot data untouched', async () => {
      const now = new Date('2026-12-05T03:00:00.000Z');
      const accountId = new mongoose.Types.ObjectId();
      const kept = new Date('2026-12-06T00:30:00.000Z');
      const [needsWindow, hasWindow, disabled] = await UgcSyncPolicy.create([
        { accountId, creatorId: accountId, enabled: true, platform: 'instagram', cadence: 'twice_daily_ist', nextEligibleAt: null, maxContentItems: 5 },
        { accountId: new mongoose.Types.ObjectId(), creatorId: new mongoose.Types.ObjectId(), enabled: true, platform: 'instagram', cadence: 'twice_daily_ist', nextEligibleAt: kept, maxContentItems: 5 },
        { accountId: new mongoose.Types.ObjectId(), creatorId: new mongoose.Types.ObjectId(), enabled: false, platform: 'instagram', cadence: 'twice_daily_ist', nextEligibleAt: null, maxContentItems: 5 },
      ]);
      const first = await ensurePermanentAutomation({ env, now });
      assert.equal(first.migrated, true);
      assert.equal(first.policiesGivenFirstWindow, 1);
      const after = await UgcSyncPolicy.find({}).lean();
      const byId = new Map(after.map((row) => [String(row._id), row]));
      assert.ok(byId.get(String(needsWindow._id)).nextEligibleAt instanceof Date);
      assert.equal(byId.get(String(hasWindow._id)).nextEligibleAt.getTime(), kept.getTime());
      assert.equal(byId.get(String(disabled._id)).nextEligibleAt, null);
      assert.equal(byId.get(String(disabled._id)).enabled, false);

      const settings = await Settings.findOne({ key: 'global' }).lean();
      assert.equal(settings.migration.version, MIGRATION_VERSION);
      assert.equal(settings.automaticSyncEnabled, true);
      assert.equal(settings.audit.length, 1);

      const second = await ensurePermanentAutomation({ env, now });
      assert.equal(second.migrated, false);
      assert.equal(second.code, 'already_migrated');
      assert.equal(await Settings.countDocuments(), 1);
      assert.equal((await Settings.findOne({ key: 'global' }).lean()).audit.length, 1);
    });

    test('version 4 enables legacy registration defaults on verified active accounts only, and keeps every explicit choice', async () => {
      const UgcCreator = require('../models/UgcCreator');
      const UgcCreatorAccount = require('../models/UgcCreatorAccount');
      const now = new Date('2026-12-05T03:00:00.000Z');
      const make = () => new mongoose.Types.ObjectId();
      const seed = async (name, account, policy) => {
        const creatorId = make();
        const accountId = make();
        await UgcCreator.collection.insertOne({ _id: creatorId, displayName: name, status: 'active' });
        await UgcCreatorAccount.collection.insertOne({
          _id: accountId, creatorId, platform: 'instagram', handle: name, status: 'active', identityStatus: 'verified',
          platformAccountId: `id-${name}`, normalizedAccountKey: `key-${name}`, onboardingStage: 'active', ...account,
        });
        const [row] = await UgcSyncPolicy.create([{ accountId, creatorId, platform: 'instagram', enabled: false, cadence: 'twice_daily_ist', maxContentItems: 5, ...policy }]);
        return { accountId, policyId: row._id };
      };
      const legacy = await seed('legacy', {}, {});
      const adminOff = await seed('adminoff', {}, { preferenceSource: 'administrator' });
      const paused = await seed('paused', {}, { paused: true, pauseReason: 'paused_by_administrator' });
      const edited = await seed('edited', {}, {});
      await UgcSyncPolicy.collection.updateOne({ _id: edited.policyId }, { $set: { updatedAt: new Date(Date.now() + 60000) } });
      const audited = await seed('audited', {}, {});
      await automation.recordAudit('account_sync_changed', { accountId: String(audited.accountId), enabled: false, paused: false }, { actorId: 'a1' });
      const archived = await seed('archived', { onboardingStage: 'archived' }, {});
      const unverified = await seed('unverified', { identityStatus: 'unverified' }, {});
      const inactive = await seed('inactive', { status: 'archived' }, {});

      const first = await ensurePermanentAutomation({ env, now });
      assert.equal(first.migrated, true);
      const read = async (row) => UgcSyncPolicy.findById(row.policyId).lean();
      const enabled = await read(legacy);
      assert.equal(enabled.enabled, true);
      assert.equal(enabled.preferenceSource, 'default');
      assert.ok(enabled.nextEligibleAt instanceof Date);
      for (const kept of [adminOff, paused, edited, audited, archived, unverified, inactive]) {
        assert.equal((await read(kept)).enabled, false);
      }
      assert.equal((await read(paused)).paused, true);
      const second = await ensurePermanentAutomation({ env, now });
      assert.equal(second.code, 'already_migrated');
      assert.equal((await read(legacy)).enabled, true);
    });

    test('moves every enabled recurring policy onto the two daily windows and keeps earlier historical collections classified', async () => {
      const UgcHistoricalCollection = require('../models/UgcHistoricalCollection');
      const now = new Date('2026-12-05T03:00:00.000Z');
      const make = () => new mongoose.Types.ObjectId();
      const [weekly, off] = await UgcSyncPolicy.create([
        { accountId: make(), creatorId: make(), enabled: true, platform: 'instagram', cadence: 'weekly', nextEligibleAt: new Date('2026-12-12T00:00:00.000Z'), maxContentItems: 5 },
        { accountId: make(), creatorId: make(), enabled: false, platform: 'instagram', cadence: 'weekly', maxContentItems: 5 },
      ]);
      const legacyId = make();
      await UgcHistoricalCollection.collection.insertOne({ _id: legacyId, accountId: make(), creatorId: make(), platform: 'instagram', status: 'completed' });
      const result = await ensurePermanentAutomation({ env, now });
      assert.equal(result.policiesNormalized, 1);
      const moved = await UgcSyncPolicy.findById(weekly._id).lean();
      assert.equal(moved.cadence, 'twice_daily_ist');
      assert.ok(moved.nextEligibleAt.getTime() <= new Date('2026-12-05T10:30:00.000Z').getTime());
      assert.equal((await UgcSyncPolicy.findById(off._id).lean()).cadence, 'weekly', 'a disabled policy is an administrator choice');
      assert.equal((await UgcHistoricalCollection.collection.findOne({ _id: legacyId })).classifyAfterCollection, true);
      const again = await ensurePermanentAutomation({ env, now });
      assert.equal(again.code, 'already_migrated');
    });

    test('version 3 turns legacy budget_blocked attempts into queued posts, tags their source and never touches a paid attempt', async () => {
      const UgcClassificationAttempt = require('../models/UgcClassificationAttempt');
      const UgcContent = require('../models/UgcContent');
      const attemptBase = (contentId, extra) => ({
        idempotencyKey: `k-${contentId}`, contentId, platform: 'instagram', platformContentId: `p-${contentId}`, evidenceFingerprint: 'f',
        taxonomyVersion: 't', promptVersion: 'p', modelId: 'm', attemptCount: 0, maxAttempts: 1, ambiguous: false, submissionStarted: false,
        createdAt: new Date(), updatedAt: new Date(), ...extra,
      });
      const content = (collectionSource) => {
        const _id = new mongoose.Types.ObjectId();
        return UgcContent.collection.insertOne({ _id, platform: 'instagram', platformContentId: `c-${_id}`, contentType: 'reel', collectionSource }).then(() => _id);
      };
      const blockedId = await content(null);
      const queuedFresh = await content(null);
      const queuedHistorical = await content('historical_backfill');
      const paidId = await content(null);
      await UgcClassificationAttempt.collection.insertMany([
        attemptBase(blockedId, { status: 'budget_blocked' }),
        attemptBase(queuedFresh, { status: 'awaiting_evidence', failureReason: 'historical_video_queue' }),
        attemptBase(queuedHistorical, { status: 'awaiting_evidence', failureReason: 'historical_video_queue' }),
        attemptBase(paidId, { status: 'budget_blocked', submissionStarted: true, ambiguous: true }),
      ]);
      // An installation already migrated to version 2.
      await Settings.create({ key: 'global', migration: { version: 2, migratedAt: new Date() } });
      const result = await ensurePermanentAutomation({ env });
      assert.equal(result.migrated, true);
      assert.equal(result.legacyQueueReleased, 1);
      const byContent = async (id) => UgcClassificationAttempt.collection.findOne({ contentId: id });
      const blocked = await byContent(blockedId);
      assert.equal(blocked.status, 'awaiting_evidence');
      assert.equal(blocked.failureReason, 'historical_video_queue');
      assert.equal(blocked.queueSource, 'new_post');
      assert.equal((await byContent(queuedFresh)).queueSource, 'new_post');
      assert.equal((await byContent(queuedHistorical)).queueSource, 'historical');
      const paid = await byContent(paidId);
      assert.equal(paid.status, 'budget_blocked', 'an attempt that reached a provider is left exactly as it was');
      assert.equal(paid.ambiguous, true);
      const again = await ensurePermanentAutomation({ env });
      assert.equal(again.code, 'already_migrated');
    });

    test('concurrent runs apply it once and keep an operator change', async () => {
      await automation.updateSettings({ automaticSyncEnabled: false }, { actorId: 'admin' });
      const results = await Promise.all([
        ensurePermanentAutomation({ env }),
        ensurePermanentAutomation({ env }),
        ensurePermanentAutomation({ env }),
      ]);
      assert.ok(results.every((row) => row.ok));
      assert.equal(await Settings.countDocuments(), 1);
      const row = await Settings.findOne({ key: 'global' }).lean();
      assert.equal(row.automaticSyncEnabled, false, 'migration never overrides an operator choice');
      assert.equal(row.audit.filter((entry) => entry.action === 'migrated_permanent').length, 1);
    });
  });

  describe('cron handlers honour the automation settings', () => {
    const identity = { host: '127.0.0.1', name: 'ugc_scheduled_sync' };
    const ENV = {
      UGC_SCHEDULER_ENABLED: 'true',
      UGC_DISPATCHER_ENABLED: 'true',
      UGC_SCHEDULED_SIMULATION: 'fixture',
    };
    const base = (patch) => ({ ...automation.DEFAULTS, ...patch });
    const engineStub = { live: false, async pollDue() { return []; }, async submitExecution() { return { ok: true }; } };

    test('a disabled sync toggle, a pause and an emergency stop skip the schedule with a reason and no provider request', async () => {
      setScheduledSimulation({ financial: { preflight: { ok: true } }, engine: engineStub, now: () => new Date('2026-12-05T00:31:00.000Z') });
      try {
        for (const [patch, code] of [
          [{ automaticSyncEnabled: false }, 'automatic_sync_disabled'],
          [{ paused: { active: true } }, 'automation_paused'],
          [{ emergencyStop: { active: true } }, 'emergency_stop'],
        ]) {
          const result = await handleScheduleRequest({ env: ENV, identity, automationSettings: base(patch), migrate: false });
          assert.equal(result.status, 200);
          assert.equal(result.body.code, code);
          assert.equal(result.body.skipped, true);
          assert.equal(result.body.providerRequests, 0);
        }
      } finally {
        setScheduledSimulation(null);
      }
    });

    test('the dispatcher stops entirely on emergency stop and only reports automation state on a pause', async () => {
      setScheduledSimulation({ financial: { preflight: { ok: true } }, engine: engineStub, now: () => new Date('2026-12-05T00:31:00.000Z') });
      try {
        const stopped = await handleDispatchRequest({ env: ENV, identity, automationSettings: base({ emergencyStop: { active: true } }), migrate: false });
        assert.equal(stopped.body.code, 'emergency_stop');
        assert.equal(stopped.body.skipped, true);
        const paused = await handleDispatchRequest({
          env: ENV,
          identity,
          automationSettings: base({ paused: { active: true } }),
          migrate: false,
          invocationBudgetMs: 1000,
        });
        assert.equal(paused.status, 200);
        assert.equal(paused.body.automation.sync, 'automation_paused');
        assert.equal(paused.body.automation.classification, 'automation_paused');
        assert.equal(paused.body.recovered, 0);
        assert.equal(paused.body.historicalQueue.processed, 0, 'a pause stops the classification queue');
        assert.equal(paused.body.classification, null);
        assert.equal(paused.body.historicalQueue.queued, 0);
      } finally {
        setScheduledSimulation(null);
      }
    });
  });
});
