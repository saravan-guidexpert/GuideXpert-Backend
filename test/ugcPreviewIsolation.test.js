'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { evaluateScheduledProductionGate } = require('../services/ugc/sync/productionScheduleGate');
const { handleDispatchRequest } = require('../services/ugc/sync/scheduledHttp');
const { assertLiveProviderAllowed } = require('../services/ugc/providers/shared/execution');
const { classifyLiveWithAdmission } = require('../services/ugc/classification/openai');
const configuration = require('../vercel.json');

const identity = { host: 'fixture.mongodb.net', name: 'ugc_validation' };
const production = {
  VERCEL: '1',
  VERCEL_ENV: 'production',
  UGC_ENABLED: 'true',
  UGC_SCHEDULER_ENABLED: 'true',
  UGC_DISPATCHER_ENABLED: 'true',
  UGC_PROVIDER_EXECUTION_ENABLED: 'true',
  UGC_WATCHER_HANDOVER: 'released',
  UGC_SCOPED_VALIDATION_DB: 'true',
  UGC_PRODUCTION_DB_HOST: identity.host,
  UGC_PRODUCTION_DB_NAME: identity.name,
};

test('a production-shaped preview or unidentified hosted runtime never runs the dispatcher', async () => {
  assert.equal(evaluateScheduledProductionGate(production, identity).ok, true);
  for (const env of [
    ...['preview', 'development', '', undefined].map((target) => ({ ...production, VERCEL_ENV: target })),
    { ...production, VERCEL: undefined },
    { ...production, VERCEL_TARGET_ENV: 'preview' },
  ]) {
    const result = await handleDispatchRequest({
      env, identity, engine: assert.fail.bind(assert, 'provider engine should not run'),
    });
    assert.equal(result.status, 403);
    assert.equal(result.body.code, 'production_runtime_required');
    assert.equal(result.body.providerRequests, 0);
    assert.throws(() => assertLiveProviderAllowed(env), { code: 'provider_execution_disabled' });
    await assert.rejects(() => classifyLiveWithAdmission({}, {
      env, allowLive: true, financialAuthority: true,
      fetch: () => assert.fail('OpenAI should not be called'),
    }));
  }
});

test('the deployed entry refuses writes, cron handlers and MongoDB before loading the application', () => {
  const entry = configuration.builds[0].src;
  assert.equal(configuration.routes[0].dest, entry);
  for (const target of ['preview', '']) {
    const script = `
      const assert = require('node:assert/strict');
      const handler = require('./' + ${JSON.stringify(entry)});
      for (const path of ['/api/admin/ugc/account-lifecycle/confirm', '/api/cron/ugc-dispatch']) {
        const response = { setHeader() {}, end(body) { this.body = JSON.parse(body); } };
        handler({ method: 'POST', url: path, headers: { 'x-vercel-env': 'production' } }, response);
        assert.equal(response.statusCode, 503);
        assert.equal(response.body.code, 'preview_api_disabled');
      }
      assert.equal(require.cache[require.resolve('./server')], undefined);
      const mongoose = require('mongoose');
      let attempted = false;
      mongoose.connect = async () => { attempted = true; };
      const connectDB = require('./config/db');
      Promise.all([
        assert.rejects(() => connectDB(), { code: 'deployment_database_disabled' }),
        assert.rejects(() => mongoose.connect(process.env.MONGODB_URI), { code: 'deployment_database_disabled' }),
      ]).then(() => assert.equal(attempted, false)).catch((error) => { console.error(error); process.exitCode = 1; });
    `;
    const result = spawnSync(process.execPath, ['-e', script], {
      cwd: require('node:path').join(__dirname, '..'),
      env: { VERCEL: '1', VERCEL_ENV: target, MONGODB_URI: 'mongodb+srv://fixture.mongodb.net/test' },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
  }
});

test('derived analytics flags never disable the standard provider engine', () => {
  const { createLiveExecutionEngine } = require('../services/ugc/execution/live');
  const env = {
    ...production,
    APIFY_API_TOKEN: 'fixture-token',
    UGC_INSTAGRAM_PRIMARY_ACTOR: require('../services/ugc/providers/instagram/adapter').PRIMARY_ACTOR,
    YOUTUBE_API_KEY: 'fixture-key',
    UGC_YOUTUBE_PUBLIC_COLLECTION_ENABLED: 'true',
    UGC_YOUTUBE_PROJECT_QUOTA_VERIFIED: 'true',
    UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED: 'true',
  };
  assert.equal(createLiveExecutionEngine(env).youtubePublicCollection, true);
  const instagramOnly = createLiveExecutionEngine({ ...env, UGC_YOUTUBE_PUBLIC_COLLECTION_ENABLED: 'false' });
  assert.equal(instagramOnly.production, true);
  assert.equal(instagramOnly.youtubePublicCollection, false);
  assert.throws(() => createLiveExecutionEngine({ ...env, VERCEL_ENV: 'preview' }), { code: 'provider_execution_disabled' });
});
