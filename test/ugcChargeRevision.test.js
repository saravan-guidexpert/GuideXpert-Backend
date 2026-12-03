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
const UgcContentMetricSnapshot = require('../models/UgcContentMetricSnapshot');
const UgcAccountMetricSnapshot = require('../models/UgcAccountMetricSnapshot');
const { reviseSettledCharge } = require('../services/ugc/execution/budget');
const { applyChargeRevision } = require('../services/ugc/execution/chargeRevision');

describe('UGC charge revision recovery', { timeout: 180000, concurrency: 1 }, () => {
  let mongo;
  let adminId;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_charge_revision_test' });
    adminId = new mongoose.Types.ObjectId();
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  beforeEach(async () => {
    await Promise.all([
      UgcCreator.deleteMany({}),
      UgcCreatorAccount.deleteMany({}),
      UgcProviderExecution.deleteMany({}),
      UgcBudgetDay.deleteMany({}),
      UgcChargeRevision.deleteMany({}),
      UgcContentMetricSnapshot.deleteMany({}),
      UgcAccountMetricSnapshot.deleteMany({}),
    ]);
  });

  let sequence = 0;

  async function settledExecution(actualUsd, maxApprovedUsd) {
    sequence += 1;
    const creator = await UgcCreator.create({ displayName: `Creator ${sequence}`, createdBy: adminId, updatedBy: adminId });
    const account = await UgcCreatorAccount.create({
      creatorId: creator._id,
      platform: 'instagram',
      platformAccountId: `4431448750${sequence}`,
      canonicalProfileUrl: `https://www.instagram.com/example${sequence}/`,
      normalizedAccountKey: `instagram:id:revision-${sequence}`,
      identityStatus: 'verified',
      createdBy: adminId,
      updatedBy: adminId,
    });
    return UgcProviderExecution.create({
      creatorId: creator._id,
      accountId: account._id,
      platform: 'instagram',
      provider: 'instagram-data-api/instagram-scraper',
      operation: 'instagram_profile',
      idempotencyKey: new mongoose.Types.ObjectId().toString(),
      status: 'succeeded',
      estimatedUsd: 0.1,
      maxApprovedUsd,
      estimatedQuotaUnits: 0,
      actualUsd,
      chargeState: 'known',
      budgetStatus: 'settled',
      budgetDayKey: '2026-11-30',
      request: { profileUrl: account.canonicalProfileUrl },
      createdBy: adminId,
      updatedBy: adminId,
    });
  }

  async function dayFor(execution, settledUsd) {
    return UgcBudgetDay.create({
      dayKey: '2026-11-30',
      provider: execution.provider,
      limitUsd: 1,
      limitQuota: 20,
      settledUsd,
      executionIds: [execution._id],
      settledExecutionIds: [execution._id],
    });
  }

  test('applies one interrupted revision and does not apply it twice', async () => {
    const execution = await settledExecution(1, 2);
    await dayFor(execution, 1);
    const input = {
      revisionKey: 'revision-once',
      executionId: execution._id,
      provider: execution.provider,
      dayKey: '2026-11-30',
      previousActualUsd: 1,
      revisedActualUsd: 1.5,
      maxApprovedUsd: 2,
    };
    await assert.rejects(() => applyChargeRevision(input, { interruptAfter: 'execution' }), (err) => err.code === 'interrupted');
    const midway = await UgcProviderExecution.findById(execution._id).lean();
    const beforeLedger = await UgcBudgetDay.findOne().lean();
    assert.equal(midway.actualUsd, 1.5);
    assert.equal(beforeLedger.settledUsd, 1);
    const applied = await applyChargeRevision(input);
    const repeated = await applyChargeRevision(input);
    const day = await UgcBudgetDay.findOne().lean();
    assert.equal(applied.ok, true);
    assert.equal(repeated.already, true);
    assert.equal(day.settledUsd, 1.5);
    assert.equal(day.appliedRevisionIds.length, 1);
    assert.equal(await UgcChargeRevision.countDocuments(), 1);
    assert.equal(await UgcContentMetricSnapshot.countDocuments(), 0);
    assert.equal(await UgcAccountMetricSnapshot.countDocuments(), 0);
  });

  test('rejects a concurrent duplicate and a conflicting revision key', async () => {
    const execution = await settledExecution(1, 2);
    await dayFor(execution, 1);
    const input = {
      revisionKey: 'revision-race',
      executionId: execution._id,
      provider: execution.provider,
      dayKey: '2026-11-30',
      previousActualUsd: 1,
      revisedActualUsd: 1.5,
      maxApprovedUsd: 2,
    };
    const [first, second] = await Promise.all([applyChargeRevision(input), applyChargeRevision(input)]);
    const day = await UgcBudgetDay.findOne().lean();
    assert.equal([first, second].filter((item) => item.ok).length, 2);
    assert.equal(day.settledUsd, 1.5);
    assert.equal(await UgcChargeRevision.countDocuments(), 1);
    const conflict = await applyChargeRevision({ ...input, revisedActualUsd: 1.75 });
    const mismatch = await applyChargeRevision({
      ...input,
      revisionKey: 'revision-other',
      previousActualUsd: 1,
      revisedActualUsd: 1.75,
    });
    assert.equal(conflict.code, 'revision_conflict');
    assert.equal(mismatch.code, 'charge_mismatch');
    assert.equal((await UgcBudgetDay.findOne().lean()).settledUsd, 1.5);
  });

  test('records an over-cap revision as restricted and leaves a missing budget day recoverable', async () => {
    const capped = await settledExecution(1, 1);
    await dayFor(capped, 1);
    const closed = await reviseSettledCharge({
      dayKey: '2026-11-30',
      provider: capped.provider,
      executionId: capped._id,
      previousActualUsd: 1,
      revisedActualUsd: 1.5,
      maxApprovedUsd: 1,
    });
    assert.equal(closed.code, 'legacy_charge_revision');
    assert.equal((await UgcProviderExecution.findById(capped._id).lean()).actualUsd, 1);
    assert.equal((await UgcBudgetDay.findOne({ dayKey: '2026-11-30' }).lean()).settledUsd, 1);
    const legacy = await reviseSettledCharge({
      allowLegacy: true,
      dayKey: '2026-11-30',
      provider: capped.provider,
      executionId: capped._id,
      previousActualUsd: 1,
      revisedActualUsd: 2,
      maxApprovedUsd: 1,
    });
    assert.equal(legacy.code, 'budget_restriction');
    assert.equal((await UgcProviderExecution.findById(capped._id).lean()).actualUsd, 1);
    const corrected = await applyChargeRevision({
      revisionKey: 'revision-over',
      executionId: capped._id,
      provider: capped.provider,
      dayKey: '2026-11-30',
      previousActualUsd: 1,
      revisedActualUsd: 2,
      maxApprovedUsd: 1,
    });
    const restricted = await UgcBudgetDay.findOne().lean();
    assert.equal(corrected.ok, true);
    assert.equal(restricted.spendingRestricted, true);
    assert.equal(restricted.settledUsd, 2);
    assert.equal((await UgcProviderExecution.findById(capped._id).lean()).actualUsd, 2);

    const missing = await settledExecution(1, 2);
    const absent = await applyChargeRevision({
      revisionKey: 'revision-missing-day',
      executionId: missing._id,
      provider: missing.provider,
      dayKey: '2026-12-01',
      previousActualUsd: 1,
      revisedActualUsd: 1.5,
      maxApprovedUsd: 2,
    });
    assert.equal(absent.code, 'budget_missing');
    assert.equal((await UgcProviderExecution.findById(missing._id).lean()).actualUsd, 1.5);
    await UgcBudgetDay.create({
      dayKey: '2026-12-01',
      provider: missing.provider,
      limitUsd: 1,
      limitQuota: 20,
      settledUsd: 1,
      executionIds: [missing._id],
      settledExecutionIds: [missing._id],
    });
    const recovered = await applyChargeRevision({
      revisionKey: 'revision-missing-day',
      executionId: missing._id,
      provider: missing.provider,
      dayKey: '2026-12-01',
      previousActualUsd: 1,
      revisedActualUsd: 1.5,
      maxApprovedUsd: 2,
    });
    const restored = await UgcBudgetDay.findOne({ dayKey: '2026-12-01' }).lean();
    assert.equal(recovered.ok, true);
    assert.equal(restored.settledUsd, 1.5);
    assert.equal(restored.appliedRevisionIds.length, 1);
  });
});
