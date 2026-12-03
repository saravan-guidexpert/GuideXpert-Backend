'use strict';

process.env.ADMIN_JWT_SECRET = 'ugc-operations-api-secret';
process.env.UGC_ENABLED = 'true';

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const jwt = require('jsonwebtoken');
const express = require('express');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');
const Admin = require('../models/Admin');
const UgcCreator = require('../models/UgcCreator');
const UgcCreatorAccount = require('../models/UgcCreatorAccount');
const UgcProviderExecution = require('../models/UgcProviderExecution');
const ugcAdminRoutes = require('../routes/ugcAdminRoutes');

const admins = new Map();
Admin.findById = (id) => Promise.resolve(admins.get(String(id)) || null);

function makeAdmin(sectionAccess, isSuperAdmin = false) {
  const admin = { _id: new mongoose.Types.ObjectId(), isSuperAdmin, sectionAccess };
  admins.set(String(admin._id), admin);
  return admin;
}

const granted = makeAdmin(['ugc']);
const outsider = makeAdmin(['leads']);
const superAdmin = makeAdmin([], true);

function tokenFor(admin) {
  return jwt.sign({ adminId: String(admin._id) }, process.env.ADMIN_JWT_SECRET);
}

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
        resolve({ status: res.statusCode, body: parsed, text });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

let baseUrl;
let server;
let mongo;

describe('UGC operations API', { timeout: 180000, concurrency: 1 }, () => {
  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_operations_api' });
    const app = express();
    app.use(express.json());
    app.use('/api/admin/ugc', ugcAdminRoutes);
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    const creator = await UgcCreator.create({ displayName: 'Ready', status: 'active', createdBy: granted._id, updatedBy: granted._id });
    await UgcCreatorAccount.create({
      creatorId: creator._id,
      platform: 'instagram',
      platformAccountId: null,
      handle: 'ready',
      canonicalProfileUrl: 'https://www.instagram.com/ready/',
      normalizedAccountKey: 'instagram:handle:ready',
      identityStatus: 'pending_verification',
      status: 'active',
      createdBy: granted._id,
      updatedBy: granted._id,
    });
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  test('requires authentication, the feature flag, and does not expose financial amounts', async () => {
    assert.equal((await request('/api/admin/ugc/operations/overview')).status, 401);
    assert.equal((await request('/api/admin/ugc/operations/overview', { token: tokenFor(outsider) })).status, 403);
    process.env.UGC_ENABLED = 'false';
    const disabled = await request('/api/admin/ugc/operations/overview', { token: tokenFor(superAdmin) });
    process.env.UGC_ENABLED = 'true';
    assert.equal(disabled.body.code, 'ugc_disabled');
    const overview = await request('/api/admin/ugc/operations/overview', { token: tokenFor(granted) });
    assert.equal(overview.status, 200);
    assert.equal(overview.body.liveExecution, 'disabled');
    assert.equal(overview.body.accounts[0].state, 'awaiting_verification');
    assert.equal(overview.body.historyNote.includes('validation samples'), true);
    const providers = await request('/api/admin/ugc/operations/providers', { token: tokenFor(superAdmin) });
    assert.equal(providers.body.financialDetails, 'withheld');
    assert.equal(providers.body.gemini.retryAvailable, false);
    assert.equal(JSON.stringify(providers.body).includes('reservedUsd'), false);
    assert.equal(JSON.stringify(providers.body).includes('estimatedInstagramUsd'), false);
    assert.equal(JSON.stringify(providers.body).includes('APIFY_TOKEN'), false);
    assert.equal((await request('/api/admin/ugc/operations/overview?budget=1', { token: tokenFor(granted) })).status, 400);
  });

  test('refuses every execution endpoint without creating a provider execution', async () => {
    const before = await UgcProviderExecution.countDocuments();
    const account = await UgcCreatorAccount.findOne().lean();
    const token = tokenFor(superAdmin);
    for (const action of ['verify', 'collect', 'refresh-profile', 'refresh-content', 'synchronize']) {
      const response = await request(`/api/admin/ugc/operations/accounts/${account._id}/${action}`, {
        token,
        method: 'POST',
        body: { budget: { dailyLimitUsd: 100 }, authorization: 'approved' },
      });
      assert.equal(response.status, 403);
      assert.equal(response.body.code, 'live_execution_disabled');
      assert.equal(response.body.ignoredClientBudget, true);
    }
    assert.equal(await UgcProviderExecution.countDocuments(), before);
    const history = await request('/api/admin/ugc/operations/history', { token: tokenFor(granted) });
    assert.deepEqual(history.body.history, []);
  });
});
