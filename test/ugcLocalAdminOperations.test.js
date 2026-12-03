'use strict';

process.env.ADMIN_JWT_SECRET = 'ugc-local-admin-secret';
process.env.UGC_ENABLED = 'true';

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const jwt = require('jsonwebtoken');
const express = require('express');
const { spawnSync } = require('child_process');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');
const Admin = require('../models/Admin');
const UgcCreator = require('../models/UgcCreator');
const UgcCreatorAccount = require('../models/UgcCreatorAccount');
const UgcProviderExecution = require('../models/UgcProviderExecution');
const UgcAccountMetricSnapshot = require('../models/UgcAccountMetricSnapshot');
const UgcOperationRequest = require('../models/UgcOperationRequest');
const UgcSynchronization = require('../models/UgcSynchronization');
const { buildOperationsRouter } = require('../routes/ugcOperationsRoutes');
const { issueOperatorGrant } = require('../services/ugc/operations/permissions');
const { issueOperationalAuthorization } = require('../services/ugc/execution/operationalAuthorization');
const { createInstagramAdapter, PRIMARY_ACTOR } = require('../services/ugc/providers/instagram/adapter');
const { createExecutionEngine } = require('../services/ugc/execution/engine');
const { dispatchDurableOperations, scheduleHttpResult, dispatchHttpResult } = require('../services/ugc/sync/dispatcher');
const { readAccountAnalytics } = require('../services/ugc/analytics');

const admins = new Map();
Admin.findById = (id) => Promise.resolve(admins.get(String(id)) || null);

function makeAdmin(sectionAccess, isSuperAdmin = false) {
  const admin = { _id: new mongoose.Types.ObjectId(), isSuperAdmin, sectionAccess, ugcGrants: [] };
  admins.set(String(admin._id), admin);
  return admin;
}

function tokenFor(admin) {
  return jwt.sign({ adminId: String(admin._id) }, process.env.ADMIN_JWT_SECRET);
}

function preflight(remainingUsd) {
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

describe('UGC local admin operations', { timeout: 180000, concurrency: 1 }, () => {
  let mongo;
  let server;
  let baseUrl;
  let operator;
  let outsider;
  let state;
  let runSequence;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_local_admin' });
    // Mongoose builds indexes in the background after connecting. The duplicate-request test
    // depends on the unique request-key and active-synchronization indexes, so wait for them.
    await Promise.all([
      UgcCreator.init(),
      UgcCreatorAccount.init(),
      UgcProviderExecution.init(),
      UgcOperationRequest.init(),
      UgcSynchronization.init(),
    ]);
    operator = makeAdmin(['ugc']);
    outsider = makeAdmin(['leads']);
    await issueOperatorGrant({
      adminId: operator._id,
      issuedBy: operator._id,
      permissions: ['request_synchronization', 'verify_accounts'],
    });
    state = { calls: [], posts: 0, profile: null, items: [] };
    runSequence = 0;
    const adapter = createInstagramAdapter({
      request: async (options) => {
        state.calls.push(options.method);
        const mode = options.body && options.body.resultsType === 'posts' ? 'content' : 'profile';
        if (options.method === 'POST') {
          state.posts += 1;
          const runNumber = ++runSequence;
          return { status: 201, body: { data: { id: `run-${mode}-${runNumber}`, status: 'SUCCEEDED', defaultDatasetId: `data-${mode}-${runNumber}`, usageTotalUsd: 0.001 } } };
        }
        if (String(options.path).includes('/actor-runs/')) {
          const runId = decodeURIComponent(String(options.path).split('/').filter(Boolean).pop());
          return { status: 200, body: { data: { id: runId, status: 'SUCCEEDED', defaultDatasetId: runId.replace('run-', 'data-'), usageTotalUsd: 0.001 } } };
        }
        const dataMode = String(options.path).includes('data-content') ? 'content' : 'profile';
        return { status: 200, body: dataMode === 'profile' ? [state.profile] : state.items };
      },
    });
    const engine = createExecutionEngine({
      dailyLimitUsd: 1,
      dailyQuotaUnits: 20,
      leaseMs: 30000,
      pollIntervalMs: 60000,
      invocationBudgetMs: 25000,
      instagram: adapter,
    });
    const app = express();
    app.use(express.json());
    app.use('/api/admin/ugc/operations', buildOperationsRouter({
      env: { UGC_LOCAL_EXECUTION: 'local' },
      readPreflight: async () => state.preflight,
    }));
    app.locals.engine = engine;
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  function request(urlPath, { token, method = 'GET', body } = {}) {
    return new Promise((resolve, reject) => {
      const payload = body ? JSON.stringify(body) : null;
      const req = http.request(`${baseUrl}${urlPath}`, {
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
      }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
          resolve({ status: res.statusCode, body: parsed });
        });
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  async function account(identity = {}) {
    const creator = await UgcCreator.create({
      displayName: identity.name || 'Fixture creator',
      status: 'active',
      createdBy: operator._id,
      updatedBy: operator._id,
    });
    return UgcCreatorAccount.create({
      creatorId: creator._id,
      platform: identity.platform || 'instagram',
      platformAccountId: identity.platformAccountId === undefined ? '1000000000000000777' : identity.platformAccountId,
      handle: identity.handle || 'fixture.sample',
      canonicalProfileUrl: identity.url || 'https://www.instagram.com/fixture.sample/',
      normalizedAccountKey: identity.key || `instagram:id:${new mongoose.Types.ObjectId().toString()}`,
      identityStatus: identity.identityStatus || 'verified',
      status: 'active',
      createdBy: operator._id,
      updatedBy: operator._id,
    });
  }

  async function authorize(row) {
    return issueOperationalAuthorization({
      authorizationKey: `phase-6d-fixture-${row._id.toString().slice(-6)}`,
      accountId: row._id,
      provider: PRIMARY_ACTOR,
      platform: 'instagram',
      operations: ['profile', 'content'],
      maxContentItems: 5,
      maxProfileExecutions: 1,
      maxContentExecutions: 1,
      maxExposureUsd: 0.5,
      expiresAt: new Date(Date.now() + 3600000),
      scope: 'single_use',
    }, operator._id, new Date());
  }

  test('refuses production, the preview session, and an administrator without the grant', async () => {
    const row = await account();
    const body = { requestKey: 'request-refused-001', remainingUsd: 100, planId: 'FREE', budget: { dailyLimitUsd: 100 } };
    const production = buildOperationsRouter({ env: { UGC_LOCAL_EXECUTION: 'local', VERCEL: '1' }, readPreflight: async () => preflight(4) });
    const previewApp = express();
    previewApp.use(express.json());
    previewApp.use('/api/admin/ugc/operations', production);
    const previewServer = http.createServer(previewApp);
    await new Promise((resolve) => previewServer.listen(0, '127.0.0.1', resolve));
    const previewBase = `http://127.0.0.1:${previewServer.address().port}`;
    const refused = await new Promise((resolve, reject) => {
      const payload = JSON.stringify(body);
      const req = http.request(`${previewBase}/api/admin/ugc/operations/accounts/${row._id}/synchronize`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenFor(operator)}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
      });
      req.on('error', reject);
      req.write(payload);
      req.end();
    });
    await new Promise((resolve) => previewServer.close(resolve));
    assert.equal(refused.code, 'live_execution_disabled');
    const preview = await request(`/api/admin/ugc/operations/accounts/${row._id}/synchronize`, {
      method: 'POST',
      token: 'local.e30.preview',
      body,
    });
    assert.equal(preview.status, 401);
    const viewer = makeAdmin(['ugc']);
    const noGrant = await request(`/api/admin/ugc/operations/accounts/${row._id}/synchronize`, {
      method: 'POST',
      token: tokenFor(viewer),
      body: { requestKey: 'request-refused-003' },
    });
    assert.equal(noGrant.body.code, 'operational_permission_required');
    const denied = await request(`/api/admin/ugc/operations/accounts/${row._id}/synchronize`, {
      method: 'POST',
      token: tokenFor(outsider),
      body: { requestKey: 'request-refused-002' },
    });
    assert.equal(denied.status, 403);
    assert.equal(await UgcProviderExecution.countDocuments(), 0);
  });

  test('accepts one confirmed operation, ingests fixture data, and does not submit it twice', async () => {
    state.preflight = preflight(4);
    state.posts = 0;
    state.profile = { id: '1000000000000000888', username: 'fixture.sample', fullName: 'Fixture creator', followersCount: 12, followsCount: 3, postsCount: 1, biography: 'fixture', url: 'https://www.instagram.com/fixture.sample/' };
    state.items = [{ id: 'fixture-post-1', type: 'Image', ownerId: '1000000000000000888', caption: 'fixture sample', likes: 5, comments: 1, timestamp: '2026-07-14T13:46:31.000Z', url: 'https://www.instagram.com/p/fixture-post-1/' }];
    const row = await account({ platformAccountId: '1000000000000000888', key: 'instagram:id:fixture-sample' });
    await authorize(row);
    const first = request(`/api/admin/ugc/operations/accounts/${row._id}/synchronize`, {
      method: 'POST',
      token: tokenFor(operator),
      body: { requestKey: 'fixture-click-001', remainingUsd: 999, pricingModel: 'FLAT_PRICE', approval: 'approved' },
    });
    const second = request(`/api/admin/ugc/operations/accounts/${row._id}/synchronize`, {
      method: 'POST',
      token: tokenFor(operator),
      body: { requestKey: 'fixture-click-001', remainingUsd: 999 },
    });
    const [accepted, duplicate] = await Promise.all([first, second]);
    // Both requests answer 202. Which one wins the request-key insert is a race, so
    // identify the winner by the duplicate flag instead of by call order.
    assert.equal(accepted.status, 202);
    assert.equal(duplicate.status, 202);
    const bodies = [accepted.body, duplicate.body];
    const acceptedBody = bodies.find((body) => body.duplicate === false) || {};
    const duplicateBody = bodies.find((body) => body.duplicate === true) || {};
    assert.equal(acceptedBody.accepted, true);
    assert.equal(acceptedBody.executionId, null);
    assert.equal(acceptedBody.providerRequests, 0);
    assert.equal(acceptedBody.ignoredClientBudget, true);
    assert.equal(duplicateBody.duplicate, true);
    assert.equal(await UgcProviderExecution.countDocuments({ accountId: row._id }), 0);
    const engine = server.locals ? null : null;
    const appEngine = createExecutionEngine({
      dailyLimitUsd: 1,
      dailyQuotaUnits: 20,
      leaseMs: 30000,
      pollIntervalMs: 60000,
      invocationBudgetMs: 25000,
      instagram: createInstagramAdapter({
        request: async (options) => {
          const mode = options.body && options.body.resultsType === 'posts' ? 'content' : 'profile';
          if (options.method === 'POST') {
            state.posts += 1;
            const runNumber = ++runSequence;
            return { status: 201, body: { data: { id: `run-${mode}-${runNumber}`, status: 'SUCCEEDED', defaultDatasetId: `data-${mode}-${runNumber}`, usageTotalUsd: 0.001 } } };
          }
          if (String(options.path).includes('/actor-runs/')) {
            const runId = decodeURIComponent(String(options.path).split('/').filter(Boolean).pop());
            return { status: 200, body: { data: { id: runId, status: 'SUCCEEDED', defaultDatasetId: runId.replace('run-', 'data-'), usageTotalUsd: 0.001 } } };
          }
          const dataMode = String(options.path).includes('data-content') ? 'content' : 'profile';
          return { status: 200, body: dataMode === 'profile' ? [state.profile] : state.items };
        },
      }),
    });
    const dispatched = await dispatchDurableOperations({ engine: appEngine, actorId: operator._id });
    assert.equal(dispatched.results.some((result) => result.status === 'completed'), true);
    assert.equal(state.posts, 2);
    const again = await dispatchDurableOperations({ engine: appEngine, actorId: operator._id });
    assert.equal(state.posts, 2);
    assert.equal(again.results.some((result) => result.status === 'completed'), false);
    const analytics = await readAccountAnalytics({ accountId: row._id });
    assert.equal(analytics.accountOverview.providerReported.followers.value, 12);
    const progress = await request('/api/admin/ugc/operations/requests/fixture-click-001', { token: tokenFor(operator) });
    assert.equal(progress.body.status, 'completed');
    assert.equal(progress.body.financialDetails, 'withheld');
    assert.equal(JSON.stringify(progress.body).includes('actualUsd'), false);
    assert.equal(engine, null);
  });

  test('rejects a server preflight failure and keeps the historical exposure', async () => {
    state.preflight = preflight(1.2);
    const row = await account({ platformAccountId: '44314487500', handle: '___venkat.__.32', url: 'https://www.instagram.com/___venkat.__.32/', key: 'instagram:id:historical-fixture' });
    await authorize(row);
    const response = await request(`/api/admin/ugc/operations/accounts/${row._id}/refresh-profile`, {
      method: 'POST',
      token: tokenFor(operator),
      body: { requestKey: 'historical-exposure-001', remainingUsd: 999 },
    });
    assert.equal(response.status, 403);
    assert.equal(response.body.code, 'insufficient_included_credit');
    assert.equal(await UgcProviderExecution.countDocuments({ accountId: row._id }), 0);
    assert.equal(await UgcAccountMetricSnapshot.countDocuments({ accountId: row._id }), 0);
  });

  test('verifies a pending fixture account without trusting a browser identity', async () => {
    state.preflight = preflight(4);
    const row = await account({ platformAccountId: null, identityStatus: 'pending_verification', key: 'instagram:handle:pending-fixture', handle: 'pending.fixture' });
    await authorize(row);
    const accepted = await request(`/api/admin/ugc/operations/accounts/${row._id}/verify`, {
      method: 'POST',
      token: tokenFor(operator),
      body: { requestKey: 'verify-fixture-001', platformAccountId: '999' },
    });
    assert.equal(accepted.status, 202);
    assert.equal(accepted.body.providerRequests, 0);
    const verified = await dispatchDurableOperations({
      engine: { live: false, createExecution() { throw new Error('verify must not create an execution'); } },
      actorId: operator._id,
      resolveIdentity: async () => ({ source: 'fixture', platform: 'instagram', platformAccountId: '1000000000000000666' }),
    });
    assert.equal(verified.results.some((result) => result.state === 'verified'), true);
    assert.equal((await UgcCreatorAccount.findById(row._id).lean()).platformAccountId, '1000000000000000666');
  });

  test('the authorization plan does not connect or issue the live record', () => {
    const result = spawnSync(process.execPath, ['scripts/ugcLocalInstagramAuthorization.js'], { encoding: 'utf8' });
    const body = JSON.parse(result.stdout);
    assert.equal(result.status, 0);
    assert.equal(body.issued, false);
    assert.equal(body.writesDatabase, false);
    assert.equal(body.providerRequests, 0);
    assert.equal(body.authorization.authorizationKey, 'phase-6d-instagram-local-ui');
    assert.equal(scheduleHttpResult({}).body.code, 'scheduler_not_activated');
    assert.equal(dispatchHttpResult({}).body.code, 'dispatcher_not_activated');
    assert.equal(dispatchHttpResult({ UGC_DISPATCHER_ENABLED: 'true' }).body.providerRequests, 0);
  });
});
