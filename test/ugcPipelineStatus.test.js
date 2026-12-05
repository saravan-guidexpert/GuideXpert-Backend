'use strict';

const assert = require('node:assert/strict');
const { after, before, beforeEach, describe, test } = require('node:test');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

const Policy = require('../models/UgcRecurringClassificationPolicy');
const UgcBudgetDay = require('../models/UgcBudgetDay');
const UgcDispatchStatus = require('../models/UgcDispatchStatus');
const { PROMPT_VERSION } = require('../services/ugc/classification/prompt');
const { TAXONOMY_VERSION } = require('../services/ugc/classification/taxonomy');
const { readPipelineStatus, recordDispatchOutcome } = require('../services/ugc/classification/pipelineStatus');
const svc = require('../services/ugc/media/recurringPolicy');

const OPEN_ENV = {
  UGC_DISPATCHER_ENABLED: 'true',
  UGC_CLASSIFICATION_ENABLED: 'true',
  UGC_MEDIA_DOWNLOAD_ENABLED: 'true',
};

function blockedIds(status) {
  return status.gates.filter((row) => row.state === 'blocked').map((row) => `${row.id}:${row.code}`);
}

describe('classification pipeline status', () => {
  let mongo;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_pipeline_status_test' });
    await Promise.all([Policy.createIndexes(), UgcBudgetDay.createIndexes(), UgcDispatchStatus.createIndexes()]);
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  beforeEach(async () => {
    await Promise.all([Policy.deleteMany({}), UgcBudgetDay.deleteMany({}), UgcDispatchStatus.deleteMany({})]);
  });

  async function preparePolicy(activate) {
    await Policy.create({
      code: svc.DEFAULT_CODE,
      status: 'prepared_inactive',
      promptVersion: PROMPT_VERSION,
      taxonomyVersion: TAXONOMY_VERSION,
      monthlyCeilingUsd: 1,
      dailyCeilingUsd: 0.05,
      maxPerContentUsd: 0.05,
      maxClassificationRequestsPerDay: 8,
      maxTranscriptionRequestsPerDay: 8,
      maxConcurrentJobs: 1,
      maxDurationSeconds: 60,
      historicalBackfill: false,
    });
    if (activate) {
      const activated = await svc.activatePolicy({ explicitOwnerApproval: true });
      assert.equal(activated.ok, true, activated.code);
    }
  }

  test('reports every closed switch and a missing policy, in plain words', async () => {
    const status = await readPipelineStatus({ env: {} });
    assert.equal(status.running, false);
    const ids = blockedIds(status);
    assert.ok(ids.includes('dispatcher:dispatcher_not_activated'));
    assert.ok(ids.includes('flags:classification_disabled'));
    assert.ok(ids.includes('policy:recurring_policy_missing'));
    assert.equal(status.blocking.id, 'dispatcher');
    assert.match(status.blocking.message, /UGC_DISPATCHER_ENABLED/);
  });

  test('reports a media download switch that is off separately from the classification switch', async () => {
    const status = await readPipelineStatus({ env: { ...OPEN_ENV, UGC_MEDIA_DOWNLOAD_ENABLED: 'false' } });
    assert.ok(blockedIds(status).includes('flags:media_download_disabled'));
  });

  test('reports a prepared but inactive policy', async () => {
    await preparePolicy(false);
    const status = await readPipelineStatus({ env: OPEN_ENV });
    assert.ok(blockedIds(status).includes('policy:recurring_policy_inactive'));
  });

  test('reports an expired policy', async () => {
    await preparePolicy(true);
    await Policy.updateOne({}, { $set: { expiresAt: new Date(Date.now() - 60 * 1000) } });
    const status = await readPipelineStatus({ env: OPEN_ENV });
    assert.ok(blockedIds(status).includes('policy:recurring_policy_expired'));
  });

  test('reports a closed cap while the policy is active', async () => {
    await preparePolicy(true);
    const dayKey = new Date().toISOString().slice(0, 10);
    await UgcBudgetDay.create({ dayKey, provider: 'openai-multimedia-classification', limitUsd: 0.05, limitQuota: 8, reservedUsd: 0.05, settledUsd: 0, reservedQuota: 1, consumedQuota: 0 });
    const status = await readPipelineStatus({ env: OPEN_ENV, dispatcherGate: null });
    const ids = blockedIds(status);
    assert.ok(ids.includes('caps:budget_blocked'), ids.join(','));
    assert.ok(!ids.some((row) => row.startsWith('policy:')));
  });

  test('stores only result codes for a dispatcher run and reports a stale heartbeat', async () => {
    const ran = new Date('2026-12-05T04:00:00.000Z');
    const stored = await recordDispatchOutcome(
      { success: true, code: 'no_work', historicalQueue: { code: 'budget_blocked', processed: 0, queued: 3 }, secret: 'must-not-be-stored' },
      { env: {}, now: ran }
    );
    assert.equal(stored, true);
    const doc = await UgcDispatchStatus.findOne({ key: 'dispatch' }).lean();
    assert.equal(doc.lastCode, 'no_work');
    assert.equal(doc.queueCode, 'budget_blocked');
    assert.equal(doc.queueQueued, 3);
    assert.equal(JSON.stringify(doc).includes('must-not-be-stored'), false);

    const stale = await readPipelineStatus({ env: OPEN_ENV, dispatcherGate: null, now: new Date(ran.getTime() + 60 * 60 * 1000) });
    assert.ok(blockedIds(stale).includes('cron:cron_not_running'));
    const fresh = await readPipelineStatus({ env: OPEN_ENV, dispatcherGate: null, now: new Date(ran.getTime() + 60 * 1000) });
    assert.ok(!blockedIds(fresh).some((row) => row.startsWith('cron:')));
    assert.equal(fresh.lastRun.queueCode, 'budget_blocked');
  });
});
