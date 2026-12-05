'use strict';

const assert = require('node:assert/strict');
const { after, before, beforeEach, describe, test } = require('node:test');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

const UgcBudgetDay = require('../models/UgcBudgetDay');
const UgcDispatchStatus = require('../models/UgcDispatchStatus');
const UgcAutomationSettings = require('../models/UgcAutomationSettings');
const { readPipelineStatus, recordDispatchOutcome } = require('../services/ugc/classification/pipelineStatus');

const OPEN_ENV = {
  UGC_DISPATCHER_ENABLED: 'true',
  UGC_OPENAI_API_KEY: 'test-key-not-used',
  APIFY_API_TOKEN: 'test-token-not-used',
};

function blockedIds(status) {
  return status.gates.filter((row) => row.state === 'blocked').map((row) => `${row.id}:${row.code}`);
}

describe('classification pipeline status', () => {
  let mongo;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_pipeline_status_test' });
    await Promise.all([UgcBudgetDay.createIndexes(), UgcDispatchStatus.createIndexes(), UgcAutomationSettings.createIndexes()]);
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  beforeEach(async () => {
    await Promise.all([UgcBudgetDay.deleteMany({}), UgcDispatchStatus.deleteMany({}), UgcAutomationSettings.deleteMany({})]);
  });

  test('reports every closed switch and missing credentials, in plain words, and never a policy', async () => {
    const status = await readPipelineStatus({ env: {} });
    assert.equal(status.running, false);
    const ids = blockedIds(status);
    assert.ok(ids.includes('dispatcher:dispatcher_not_activated'));
    assert.ok(ids.includes('keys:openai_key_missing'));
    assert.equal(status.gates.some((row) => row.id === 'policy' || row.id === 'caps'), false, 'no policy or spending gate exists');
    assert.equal(status.blocking.id, 'dispatcher');
    assert.match(status.blocking.message, /UGC_DISPATCHER_ENABLED/);
  });

  test('the classification and video download switches are open without any environment value', async () => {
    const status = await readPipelineStatus({ env: {} });
    const flags = status.gates.find((row) => row.id === 'flags');
    assert.equal(flags.state, 'open');
  });

  test('a fully reserved or spent daily ledger is not a gate', async () => {
    const dayKey = new Date().toISOString().slice(0, 10);
    await UgcBudgetDay.create({ dayKey, provider: 'openai-multimedia-classification', limitUsd: 0.05, limitQuota: 8, reservedUsd: 0.05, settledUsd: 9, reservedQuota: 1, consumedQuota: 900 });
    const status = await readPipelineStatus({ env: OPEN_ENV, dispatcherGate: null });
    const ids = blockedIds(status);
    assert.equal(ids.some((row) => row.startsWith('caps:') || row.startsWith('policy:')), false, ids.join(','));
  });

  test('a pause, an emergency stop and a disabled toggle are reported as automation gates', async () => {
    await UgcAutomationSettings.create({ key: 'global', automaticClassificationEnabled: false });
    const off = await readPipelineStatus({ env: OPEN_ENV, dispatcherGate: null });
    assert.ok(blockedIds(off).includes('automation:automatic_classification_disabled'));
    await UgcAutomationSettings.updateOne({ key: 'global' }, { $set: { automaticClassificationEnabled: true, 'paused.active': true } });
    const paused = await readPipelineStatus({ env: OPEN_ENV, dispatcherGate: null });
    assert.ok(blockedIds(paused).includes('automation:automation_paused'));
    await UgcAutomationSettings.updateOne({ key: 'global' }, { $set: { 'emergencyStop.active': true } });
    const stopped = await readPipelineStatus({ env: OPEN_ENV, dispatcherGate: null });
    assert.ok(blockedIds(stopped).includes('automation:emergency_stop'));
  });

  test('stores only result codes for a dispatcher run and reports a stale heartbeat', async () => {
    const ran = new Date('2026-12-05T04:00:00.000Z');
    const stored = await recordDispatchOutcome(
      { success: true, code: 'no_work', historicalQueue: { code: 'queue_drained', processed: 0, queued: 3 }, secret: 'must-not-be-stored' },
      { env: {}, now: ran }
    );
    assert.equal(stored, true);
    const doc = await UgcDispatchStatus.findOne({ key: 'dispatch' }).lean();
    assert.equal(doc.lastCode, 'no_work');
    assert.equal(doc.queueCode, 'queue_drained');
    assert.equal(doc.queueQueued, 3);
    assert.equal(JSON.stringify(doc).includes('must-not-be-stored'), false);

    const stale = await readPipelineStatus({ env: OPEN_ENV, dispatcherGate: null, now: new Date(ran.getTime() + 60 * 60 * 1000) });
    assert.ok(blockedIds(stale).includes('cron:cron_not_running'));
    const fresh = await readPipelineStatus({ env: OPEN_ENV, dispatcherGate: null, now: new Date(ran.getTime() + 60 * 1000) });
    assert.ok(!blockedIds(fresh).some((row) => row.startsWith('cron:')));
    assert.equal(fresh.lastRun.queueCode, 'queue_drained');
  });
});
