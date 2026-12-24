'use strict';

// Production safety matrix for the UGC module.
//
// Production has none of the UGC_* variables set and runs on Vercel. Every request below is
// rejected before any database read, so this file needs no database. A fetch stub proves that
// no provider (Apify, YouTube, Gemini) is ever contacted.

process.env.ADMIN_JWT_SECRET = 'ugc-production-safety-secret';

const { describe, test, beforeEach, afterEach, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');
const jwt = require('jsonwebtoken');
const express = require('express');
const mongoose = require('mongoose');
const Admin = require('../models/Admin');
const ugcAdminRoutes = require('../routes/ugcAdminRoutes');

const UGC_FLAGS = [
  'UGC_ENABLED',
  'UGC_PROVIDER_EXECUTION_ENABLED',
  'UGC_LIVE_SYNC_ENABLED',
  'UGC_CLASSIFICATION_ENABLED',
  'UGC_AI_COMPARISON_ENABLED',
  'UGC_SCHEDULER_ENABLED',
  'UGC_DISPATCHER_ENABLED',
  'UGC_RETENTION_CLEANUP_ENABLED',
  'UGC_HISTORICAL_COLLECTION_ENABLED',
  'UGC_LOCAL_EXECUTION',
  'VERCEL',
  'VERCEL_ENV',
];

const ID = String(new mongoose.Types.ObjectId());

// Every route mounted by routes/ugcAdminRoutes.js, including the analytics and operations routers.
const ROUTES = [
  ['GET', '/status'],
  ['GET', '/thumbnail/:contentId'],
  ['GET', '/compliance'],
  ['GET', '/compliance/retention-impact'],
  ['GET', '/deletion-requests'],
  ['POST', '/deletion-requests'],
  ['POST', '/deletion-requests/request-key-1/process'],
  ['GET', '/account-lifecycle/dashboard'],
  ['GET', '/account-lifecycle/accounts'],
  ['GET', '/account-lifecycle/deletions'],
  ['GET', '/account-lifecycle/pending'],
  ['POST', '/account-lifecycle/preview'],
  ['POST', '/account-lifecycle/confirm'],
  ['POST', `/account-lifecycle/deletions/${ID}/advance`],
  ['GET', '/operator-grants/me'],
  ['PUT', `/operator-grants/${ID}`],
  ['GET', '/creators'],
  ['POST', '/creators'],
  ['GET', `/creators/${ID}`],
  ['PATCH', `/creators/${ID}`],
  ['POST', `/creators/${ID}/archive`],
  ['POST', `/creators/${ID}/restore`],
  ['GET', `/creators/${ID}/accounts`],
  ['POST', `/creators/${ID}/accounts`],
  ['PATCH', `/creators/${ID}/accounts/${ID}`],
  ['POST', `/creators/${ID}/accounts/${ID}/archive`],
  ['POST', `/creators/${ID}/accounts/${ID}/restore`],
  ['GET', '/analytics/comparisons'],
  ['POST', '/analytics/comparisons/ai'],
  ['GET', '/analytics/comparisons/history'],
  ['GET', `/analytics/comparisons/history/${ID}`],
  ['POST', `/analytics/comparisons/history/${ID}/refresh`],
  ['GET', '/analytics/overview'],
  ['GET', '/analytics/instagram/accounts'],
  ['GET', '/analytics/instagram'],
  ['GET', '/analytics/creators'],
  ['GET', `/analytics/creators/${ID}/genre-portfolio`],
  ['GET', `/analytics/creators/${ID}`],
  ['GET', `/analytics/accounts/${ID}/content`],
  ['GET', `/analytics/accounts/${ID}`],
  ['GET', '/analytics/content'],
  ['GET', '/analytics/content/studio'],
  ['GET', `/analytics/content/${ID}`],
  ['GET', '/analytics/genres/queue'],
  ['POST', '/analytics/genres/review'],
  ['GET', '/analytics/genres'],
  ['GET', '/analytics/discovery'],
  ['GET', '/operations/overview'],
  ['GET', '/operations/history'],
  ['GET', '/operations/providers'],
  ['POST', '/operations/multimedia-runtime-diagnostic'],
  ['GET', '/operations/multimedia-authorization'],
  ['GET', '/operations/historical-multimedia-upgrade'],
  ['POST', '/operations/historical-multimedia-upgrade/queue'],
  ['GET', '/operations/classification-status'],
  ['GET', '/operations/multimedia-expenditure'],
  ['GET', '/operations/classification-inventory'],
  ['GET', '/operations/automation-settings'],
  ['PUT', '/operations/automation-settings'],
  ['POST', '/operations/automation/pause'],
  ['POST', '/operations/automation/resume'],
  ['POST', '/operations/automation/emergency-stop'],
  ['POST', '/operations/automation/emergency-resume'],
  ['PUT', `/operations/automation/accounts/${ID}`],
  ['GET', '/operations/automation-overview'],
  ['GET', '/operations/financial-summary'],
  ['GET', '/operations/requests/request-key-1'],
  ['POST', `/operations/accounts/${ID}/verify`],
  ['POST', `/operations/accounts/${ID}/collect`],
  ['POST', `/operations/accounts/${ID}/refresh-profile`],
  ['POST', `/operations/accounts/${ID}/refresh-content`],
  ['POST', `/operations/accounts/${ID}/synchronize`],
  ['POST', `/operations/accounts/${ID}/schedule`],
  ['GET', `/creators/${ID}/analytics`],
  ['GET', `/accounts/${ID}/changes`],
  ['GET', `/accounts/${ID}/history`],
  ['GET', `/accounts/${ID}/content`],
  ['GET', `/content/${ID}/performance`],
  ['GET', '/influencers'],
  ['POST', '/influencers'],
  ['PATCH', `/influencers/${ID}`],
  ['POST', `/influencers/${ID}/archive`],
  ['GET', `/influencers/${ID}/status`],
  ['POST', `/influencers/${ID}/verification`],
  ['POST', `/influencers/${ID}/collection`],
  ['POST', `/influencers/${ID}/schedule`],
  ['GET', `/influencers/${ID}/historical`],
  ['POST', `/influencers/${ID}/historical`],
  ['POST', `/influencers/${ID}/historical/approve`],
  ['POST', `/influencers/${ID}/historical/cancel`],
  ['POST', `/influencers/${ID}/collection-mode`],
  ['POST', `/influencers/${ID}/finalize`],
];

const EXECUTION_ROUTES = ROUTES.filter(([method, route]) => method === 'POST' && route.startsWith('/operations/accounts/'));

const admins = new Map();
const realFindById = Admin.findById;
function makeAdmin(sectionAccess, isSuperAdmin = false) {
  const admin = { _id: new mongoose.Types.ObjectId(), isSuperAdmin, sectionAccess };
  admins.set(String(admin._id), admin);
  return admin;
}
const ugcAdmin = makeAdmin(['ugc']);
const superAdmin = makeAdmin([], true);
const outsider = makeAdmin(['leads']);

function tokenFor(admin) {
  return jwt.sign({ adminId: String(admin._id) }, process.env.ADMIN_JWT_SECRET);
}

let server;
let baseUrl;
const savedEnv = {};
const realFetch = global.fetch;
let providerCalls;

function call(method, route, token) {
  return new Promise((resolve, reject) => {
    const payload = method === 'GET' ? null : '{}';
    const req = http.request(`${baseUrl}/api/admin/ugc${route}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        let body = null;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
        resolve({ status: res.statusCode, body });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('UGC production safety', { concurrency: 1 }, () => {
  before(async () => {
    Admin.findById = (id) => Promise.resolve(admins.get(String(id)) || null);
    const app = express();
    app.use(express.json());
    app.use('/api/admin/ugc', ugcAdminRoutes);
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    Admin.findById = realFindById;
    global.fetch = realFetch;
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    for (const name of UGC_FLAGS) {
      savedEnv[name] = process.env[name];
      delete process.env[name];
    }
    providerCalls = [];
    global.fetch = async (url) => {
      providerCalls.push(String(url));
      throw new Error('network is not available in this test');
    };
  });

  afterEach(() => {
    for (const name of UGC_FLAGS) {
      if (savedEnv[name] === undefined) delete process.env[name];
      else process.env[name] = savedEnv[name];
    }
    global.fetch = realFetch;
  });

  test('covers every route in the three UGC routers', () => {
    const countRoutes = (router) => router.stack.reduce((sum, layer) => {
      if (layer.route) return sum + Object.keys(layer.route.methods).length;
      if (layer.handle && layer.handle.stack) return sum + countRoutes(layer.handle);
      return sum;
    }, 0);
    assert.equal(countRoutes(ugcAdminRoutes), ROUTES.length);
  });

  test('production defaults: every route is disabled for anonymous, outsider, ugc and super admins', async () => {
    process.env.VERCEL = '1';
    for (const [method, route] of ROUTES) {
      if (route === '/status') continue;
      for (const token of [null, tokenFor(outsider), tokenFor(ugcAdmin), tokenFor(superAdmin)]) {
        const response = await call(method, route, token);
        assert.equal(response.status, 403, `${method} ${route}`);
        assert.equal(response.body.code, 'ugc_disabled', `${method} ${route}`);
      }
    }
    assert.deepEqual(providerCalls, []);
  });

  test('production defaults: status needs authentication and the ugc section and reports nothing live', async () => {
    process.env.VERCEL = '1';
    assert.equal((await call('GET', '/status', null)).status, 401);
    assert.equal((await call('GET', '/status', tokenFor(outsider))).status, 403);
    const status = await call('GET', '/status', tokenFor(ugcAdmin));
    assert.equal(status.status, 200);
    assert.equal(status.body.enabled, false);
    assert.equal(status.body.liveSyncAvailable, false);
    assert.equal(status.body.classificationAvailable, false);
    assert.equal(status.body.fallbackAvailable, false);
    assert.deepEqual(providerCalls, []);
  });

  test('an enabled production module still requires authentication and the ugc section on every route', async () => {
    process.env.VERCEL = '1';
    process.env.VERCEL_ENV = 'production';
    process.env.UGC_ENABLED = 'true';
    for (const [method, route] of ROUTES) {
      // An <img> sends no token: this route answers only to its signed address, and is a plain 404 without one.
      if (route.startsWith('/thumbnail/')) {
        assert.equal((await call(method, route, null)).status, 404, `${method} ${route} unsigned`);
        continue;
      }
      assert.equal((await call(method, route, null)).status, 401, `${method} ${route} anonymous`);
      assert.equal((await call(method, route, tokenFor(outsider))).status, 403, `${method} ${route} outsider`);
    }
    assert.deepEqual(providerCalls, []);
  });

  test('flag values other than the exact string true do not enable the module', async () => {
    process.env.VERCEL = '1';
    for (const value of ['TRUE', '1', 'yes', ' true', 'true ', 'on', '']) {
      process.env.UGC_ENABLED = value;
      const response = await call('GET', '/creators', tokenFor(superAdmin));
      assert.equal(response.status, 403, JSON.stringify(value));
      assert.equal(response.body.code, 'ugc_disabled', JSON.stringify(value));
    }
  });

  test('Vercel production refuses local execution and preview refuses the UGC routes', async () => {
    process.env.VERCEL = '1';
    process.env.UGC_ENABLED = 'true';
    process.env.UGC_LOCAL_EXECUTION = 'local';
    process.env.VERCEL_ENV = 'production';
    for (const [method, route] of EXECUTION_ROUTES) {
      const response = await call(method, route, tokenFor(ugcAdmin));
      assert.equal(response.status, 403, route);
      assert.equal(response.body.code, 'live_execution_disabled', route);
    }
    for (const target of ['preview', '']) {
      process.env.VERCEL_ENV = target;
      for (const [method, route] of EXECUTION_ROUTES) {
        const response = await call(method, route, tokenFor(ugcAdmin));
        assert.equal(response.status, 403, route);
        assert.equal(response.body.code, 'ugc_disabled', route);
      }
    }
    assert.deepEqual(providerCalls, []);
  });

  test('execution routes refuse when local activation is unset, even outside Vercel', async () => {
    process.env.UGC_ENABLED = 'true';
    for (const [method, route] of EXECUTION_ROUTES) {
      const response = await call(method, route, tokenFor(ugcAdmin));
      assert.equal(response.status, 403, route);
      assert.equal(response.body.code, 'live_execution_disabled', route);
    }
    assert.deepEqual(providerCalls, []);
  });

  test('the provider execution flag disables local activation and live transports stay closed', async () => {
    const { localExecutionActivation } = require('../services/ugc/operations/localActivation');
    const { assertLiveProviderAllowed } = require('../services/ugc/providers/shared/execution');
    assert.equal(localExecutionActivation({ UGC_LOCAL_EXECUTION: 'local' }).ok, true);
    assert.equal(localExecutionActivation({ UGC_LOCAL_EXECUTION: 'local', VERCEL: '1' }).ok, false);
    assert.equal(localExecutionActivation({ UGC_LOCAL_EXECUTION: 'local', VERCEL_ENV: 'preview' }).ok, false);
    assert.equal(localExecutionActivation({ UGC_LOCAL_EXECUTION: 'local', UGC_PROVIDER_EXECUTION_ENABLED: 'true' }).ok, false);
    assert.equal(localExecutionActivation({}).ok, false);
    assert.throws(() => assertLiveProviderAllowed({}), /disabled/);
    assert.throws(() => assertLiveProviderAllowed({ UGC_ENABLED: 'true' }), /disabled/);
    assert.throws(() => assertLiveProviderAllowed({ UGC_PROVIDER_EXECUTION_ENABLED: 'true' }), /disabled/);
  });

  test('scheduler, dispatcher and retention cleanup are not activated by default', () => {
    const { schedulerHttpResult } = require('../services/ugc/sync/scheduleEligibility');
    const { scheduleHttpResult, dispatchHttpResult } = require('../services/ugc/sync/dispatcher');
    const { cleanupActivation } = require('../services/ugc/policy/compliance');
    for (const env of [{}, { UGC_ENABLED: 'true' }, { UGC_ENABLED: 'true', UGC_PROVIDER_EXECUTION_ENABLED: 'true' }]) {
      assert.equal(schedulerHttpResult(env).status, 403);
      assert.equal(scheduleHttpResult(env).status, 403);
      assert.equal(dispatchHttpResult(env).status, 403);
      assert.equal(cleanupActivation(env).ok, false);
    }
    // Even when the scheduler and dispatcher flags are on, the HTTP routes never run provider work.
    const armed = { UGC_ENABLED: 'true', UGC_SCHEDULER_ENABLED: 'true', UGC_DISPATCHER_ENABLED: 'true' };
    assert.equal(scheduleHttpResult(armed).body.code, 'provider_execution_disabled');
    assert.equal(dispatchHttpResult(armed).body.code, 'provider_execution_disabled');
    assert.equal(scheduleHttpResult(armed).body.providerRequests, 0);
    assert.equal(dispatchHttpResult(armed).body.executed, false);
  });

  test('UGC crons may be registered but default flags stay fail-closed', () => {
    const root = path.join(__dirname, '..');
    const vercel = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
    const ugcCrons = (vercel.crons || []).filter((cron) => /ugc/i.test(cron.path));
    for (const cron of ugcCrons) {
      assert.match(cron.path, /^\/api\/cron\/ugc-(schedule|dispatch|youtube-genres)$/);
    }
    assert.equal(/UGC_/.test(JSON.stringify(vercel.env || {})), false);
    const { handleScheduleRequest, handleDispatchRequest } = require('../services/ugc/sync/scheduledHttp');
    return Promise.all([
      handleScheduleRequest({ env: {} }),
      handleDispatchRequest({ env: {} }),
    ]).then(([schedule, dispatch]) => {
      assert.equal(schedule.body.code, 'scheduler_not_activated');
      assert.equal(dispatch.body.code, 'dispatcher_not_activated');
      assert.equal(schedule.body.providerRequests, 0);
      assert.equal(dispatch.body.providerRequests, 0);
      return require('../services/ugc/sync/scheduledHttp').handleYouTubeGenreRequest({ env: {} })
        .then((genres) => assert.equal(genres.body.code, 'dispatcher_not_activated'));
    }).then(() => {
      const example = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
      const identity = {
        UGC_OPENAI_MODEL: 'gpt-6-luna',
        UGC_AI_COMPARISON_MODEL: 'gpt-6-luna',
        UGC_CLASSIFICATION_PROVIDER: 'openai',
        UGC_INSTAGRAM_PRIMARY_ACTOR: 'instagram-data-api/instagram-scraper',
        UGC_PRODUCTION_DB_NAME: 'ugc_validation',
        UGC_CLASSIFICATION_MAX_USD: '0.000712',
        UGC_MULTIMEDIA_MAX_USD: '0.0071',
        UGC_MULTIMEDIA_QUOTA: '1',
        UGC_AI_COMPARISON_MAX_USD: '0.01',
        UGC_DAILY_LIMIT_USD: '0.5',
        UGC_DAILY_QUOTA_UNITS: '0',
      };
      for (const line of example.split('\n')) {
        const match = /^(UGC_[A-Z_]+)=(.*)$/.exec(line.trim());
        if (!match) continue;
        if (Object.prototype.hasOwnProperty.call(identity, match[1])) {
          assert.equal(match[2], identity[match[1]], `${match[1]} is an identifier or ceiling, not an enablement flag`);
        } else {
          assert.equal(match[2], 'false', `${match[1]} must default to false`);
        }
      }
      assert.equal(/UGC_LOCAL_EXECUTION=/.test(example), false);
    });
  });

  test('server startup does not start a UGC scheduler or timer', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    assert.equal(/ugc\/sync|ugc\/execution|dispatchDurableOperations|planDueAccounts|ugcScheduler/i.test(source), false);
  });
});
