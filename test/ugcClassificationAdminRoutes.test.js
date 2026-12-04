'use strict';

process.env.ADMIN_JWT_SECRET = 'classification-admin-routes-secret';

const assert = require('node:assert/strict');
const { after, before, beforeEach, describe, test } = require('node:test');
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

const Admin = require('../models/Admin');
const UgcOperatorGrant = require('../models/UgcOperatorGrant');
const UgcMultimediaAuthorization = require('../models/UgcMultimediaAuthorization');
const Policy = require('../models/UgcRecurringClassificationPolicy');
const Entry = require('../models/UgcClassificationSpendEntry');
const Period = require('../models/UgcClassificationUsagePeriod');
const BudgetDay = require('../models/UgcBudgetDay');
const { PROMPT_VERSION } = require('../services/ugc/classification/prompt');
const { TAXONOMY_VERSION } = require('../services/ugc/classification/taxonomy');
const svc = require('../services/ugc/media/recurringPolicy');
const { buildOperationsRouter } = require('../routes/ugcOperationsRoutes');

const SECRET = 'classification-admin-routes-secret';
const ENV = {
  ADMIN_JWT_SECRET: SECRET,
  UGC_ENABLED: 'true',
  UGC_CLASSIFICATION_ENABLED: 'true',
  UGC_MEDIA_DOWNLOAD_ENABLED: 'true',
  UGC_TRANSCRIPTION_ENABLED: 'true',
  UGC_MULTIMEDIA_APPROVAL: 'owner-approved',
};

describe('classification administration routes', { timeout: 120000 }, () => {
  let mongo;
  let server;
  let baseUrl;
  const realFindById = Admin.findById;
  const admins = new Map();
  const ugcAdmin = { _id: new mongoose.Types.ObjectId(), isSuperAdmin: false, sectionAccess: ['ugc'] };
  const superAdmin = { _id: new mongoose.Types.ObjectId(), isSuperAdmin: true, sectionAccess: [] };
  const outsider = { _id: new mongoose.Types.ObjectId(), isSuperAdmin: false, sectionAccess: ['leads'] };
  let savedEnabled;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_classification_admin_routes_test' });
    await Promise.all([Policy.createIndexes(), Entry.createIndexes(), Period.createIndexes(), BudgetDay.createIndexes(), UgcOperatorGrant.createIndexes()]);
    for (const admin of [ugcAdmin, superAdmin, outsider]) admins.set(String(admin._id), admin);
    Admin.findById = (id) => Promise.resolve(admins.get(String(id)) || null);
    savedEnabled = process.env.UGC_ENABLED;
    process.env.UGC_ENABLED = 'true';
    const app = express();
    app.use(express.json());
    app.use('/api/admin/ugc/operations', buildOperationsRouter({ env: ENV }));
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
    await Promise.all([
      Policy.deleteMany({}), Entry.deleteMany({}), Period.deleteMany({}), BudgetDay.deleteMany({}),
      UgcOperatorGrant.deleteMany({}), UgcMultimediaAuthorization.deleteMany({}),
    ]);
  });

  function request(method, route, admin, body) {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? null : JSON.stringify(body);
      const req = http.request(`${baseUrl}/api/admin/ugc/operations${route}`, {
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

  async function activePolicy() {
    await Policy.create({
      code: svc.DEFAULT_CODE,
      status: 'prepared_inactive',
      promptVersion: PROMPT_VERSION,
      taxonomyVersion: TAXONOMY_VERSION,
      monthlyCeilingUsd: 1.54,
      dailyCeilingUsd: 0.0528,
      maxPerContentUsd: 0.0066,
      maxClassificationRequestsPerDay: 8,
      maxTranscriptionRequestsPerDay: 8,
      maxConcurrentJobs: 1,
    });
    assert.equal((await svc.activatePolicy({ explicitOwnerApproval: true })).ok, true);
  }

  test('status requires administrator access and never executes anything', async () => {
    assert.equal((await request('GET', '/classification-status', null)).status, 401);
    assert.equal((await request('GET', '/classification-status', outsider)).status, 403);
    await activePolicy();
    const before = await Policy.findOne({}).lean();
    const response = await request('GET', '/classification-status', ugcAdmin);
    assert.equal(response.status, 200);
    assert.equal(response.body.automatic.authority, 'recurring');
    assert.equal(response.body.automatic.aiComparison.runsAutomatically, false);
    assert.equal(response.body.providerRequests, 0);
    assert.equal(String((await Policy.findOne({}).lean()).updatedAt), String(before.updatedAt), 'a read changes nothing');
  });

  test('amounts are withheld without the financial grant and shown with it', async () => {
    await activePolicy();
    const plain = await request('GET', '/classification-status', ugcAdmin);
    assert.equal(plain.body.financialsIncluded, false);
    assert.equal(plain.body.expenditure, undefined);
    assert.equal(plain.body.policy.limits.monthlyCeilingUsd, undefined);
    assert.equal(typeof plain.body.capacity.authorizedItemsRemaining, 'number');
    assert.equal((await request('GET', '/multimedia-expenditure', ugcAdmin)).status, 403);
    await UgcOperatorGrant.create({ adminId: ugcAdmin._id, permissions: ['view_financials'], issuedBy: superAdmin._id });
    const full = await request('GET', '/classification-status', ugcAdmin);
    assert.equal(full.body.financialsIncluded, true);
    assert.equal(full.body.expenditure.limits.monthlyCeilingUsd, 1.54);
    const expenditure = await request('GET', '/multimedia-expenditure', ugcAdmin);
    assert.equal(expenditure.status, 200);
    assert.equal(expenditure.body.providerRequests, 0);
  });

  test('pause and revoke require an explicit grant and confirmation, and only ever stop spending', async () => {
    await activePolicy();
    assert.equal((await request('POST', '/classification-policy/pause', null, { confirm: true })).status, 401);
    const noGrant = await request('POST', '/classification-policy/pause', ugcAdmin, { confirm: true });
    assert.equal(noGrant.status, 403);
    assert.equal((await request('POST', '/classification-policy/pause', superAdmin, { confirm: true })).status, 403, 'section access or super-admin alone is not enough');
    assert.equal((await Policy.findOne({}).lean()).status, 'active');
    await UgcOperatorGrant.create({ adminId: ugcAdmin._id, permissions: ['manage_classification_policy'], issuedBy: superAdmin._id });
    assert.equal((await request('POST', '/classification-policy/pause', ugcAdmin, { reason: 'x' })).status, 400, 'confirmation is required');
    const paused = await request('POST', '/classification-policy/pause', ugcAdmin, { confirm: true, reason: 'checking spend' });
    assert.equal(paused.status, 200);
    assert.equal(paused.body.status, 'paused');
    assert.equal(paused.body.openaiRequests, 0);
    assert.equal((await svc.assertRecurringAuthorized({})).ok, false);
    const revoked = await request('POST', '/classification-policy/revoke', ugcAdmin, { confirm: true });
    assert.equal(revoked.status, 200);
    assert.equal(revoked.body.status, 'revoked');
    // Nothing in the HTTP surface can start or resume spending.
    const again = await request('POST', '/classification-policy/pause', ugcAdmin, { confirm: true });
    assert.equal(again.status, 409);
    for (const route of ['/classification-policy/activate', '/classification-policy/resume']) {
      assert.equal((await request('POST', route, ugcAdmin, { confirm: true })).status, 404, route);
    }
    assert.equal((await Policy.findOne({}).lean()).status, 'revoked');
  });

  test('the dedicated approval grant for multimedia upgrades also permits an emergency stop', async () => {
    await activePolicy();
    await UgcOperatorGrant.create({ adminId: ugcAdmin._id, permissions: ['approve_multimedia_upgrade'], issuedBy: superAdmin._id });
    const paused = await request('POST', '/classification-policy/pause', ugcAdmin, { confirm: true });
    assert.equal(paused.status, 200);
  });
});
