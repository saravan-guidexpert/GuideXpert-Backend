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
const UgcContent = require('../models/UgcContent');
const UgcClassificationAttempt = require('../models/UgcClassificationAttempt');
const Entry = require('../models/UgcClassificationSpendEntry');
const Period = require('../models/UgcClassificationUsagePeriod');
const BudgetDay = require('../models/UgcBudgetDay');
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
    await Promise.all([Entry.createIndexes(), Period.createIndexes(), BudgetDay.createIndexes(), UgcOperatorGrant.createIndexes()]);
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
      Entry.deleteMany({}), UgcContent.deleteMany({}), UgcClassificationAttempt.deleteMany({}), Period.deleteMany({}), BudgetDay.deleteMany({}),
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

  test('status requires administrator access, reports unrestricted authority and never executes anything', async () => {
    assert.equal((await request('GET', '/classification-status', null)).status, 401);
    assert.equal((await request('GET', '/classification-status', outsider)).status, 403);
    const response = await request('GET', '/classification-status', ugcAdmin);
    assert.equal(response.status, 200);
    assert.equal(response.body.automatic.authority, 'unrestricted');
    assert.equal(response.body.automatic.aiComparison.runsAutomatically, false);
    assert.equal(response.body.policy, undefined, 'no recurring policy exists any more');
    assert.equal(response.body.capacity, undefined, 'no spending capacity exists any more');
    assert.equal(response.body.providerRequests, 0);
  });

  test('amounts are withheld without the financial grant and shown with it', async () => {
    const plain = await request('GET', '/classification-status', ugcAdmin);
    assert.equal(plain.body.financialsIncluded, false);
    assert.equal(plain.body.expenditure, undefined);
    assert.equal((await request('GET', '/multimedia-expenditure', ugcAdmin)).status, 403);
    await UgcOperatorGrant.create({ adminId: ugcAdmin._id, permissions: ['view_financials'], issuedBy: superAdmin._id });
    const full = await request('GET', '/classification-status', ugcAdmin);
    assert.equal(full.body.financialsIncluded, true);
    assert.equal(typeof full.body.expenditure.today.totalUsd, 'number');
    assert.equal(full.body.expenditure.limits, undefined, 'there are no limits to report');
    const expenditure = await request('GET', '/multimedia-expenditure', ugcAdmin);
    assert.equal(expenditure.status, 200);
    assert.equal(expenditure.body.providerRequests, 0);
  });

  test('the recurring-policy routes no longer exist', async () => {
    await UgcOperatorGrant.create({ adminId: ugcAdmin._id, permissions: ['manage_classification_policy'], issuedBy: superAdmin._id });
    for (const route of ['pause', 'revoke', 'activate', 'resume']) {
      assert.equal((await request('POST', `/classification-policy/${route}`, ugcAdmin, { confirm: true })).status, 404, route);
    }
    assert.equal((await request('GET', '/classification-policy', ugcAdmin)).status, 404);
  });

  test('the inventory is read-only, categorises every post and starts no request', async () => {
    assert.equal((await request('GET', '/classification-inventory', null)).status, 401);
    assert.equal((await request('GET', '/classification-inventory', outsider)).status, 403);
    const make = async (id, extra) => {
      const doc = { _id: new mongoose.Types.ObjectId(), platform: 'instagram', platformContentId: id, contentType: 'reel', creatorId: new mongoose.Types.ObjectId(), collectionSource: null, ...extra };
      await UgcContent.collection.insertOne(doc);
      return doc;
    };
    const fresh = await make('fresh-1');
    const historical = await make('hist-1', { collectionSource: 'historical_backfill' });
    const lost = await make('lost-1');
    const bare = await make('bare-1');
    await make('story-1', { contentType: 'story' });
    const attempt = (content, fields) => UgcClassificationAttempt.collection.insertOne({
      idempotencyKey: `k-${content.platformContentId}`, contentId: content._id, platform: 'instagram', platformContentId: content.platformContentId,
      evidenceFingerprint: 'f', taxonomyVersion: 't', promptVersion: 'p', modelId: 'm', attemptCount: 0, maxAttempts: 3, ambiguous: false,
      createdAt: new Date(), updatedAt: new Date(), ...fields,
    });
    await attempt(fresh, { status: 'awaiting_evidence', failureReason: 'historical_video_queue', queueSource: 'new_post' });
    await attempt(historical, { status: 'awaiting_evidence', failureReason: 'historical_video_queue', queueSource: 'historical', queueNextAt: new Date(Date.now() + 3600000), queueLastCode: 'openai_rate_limited' });
    await attempt(lost, { status: 'skipped', error: { code: 'media_expired' } });
    const before = await UgcClassificationAttempt.countDocuments({});
    const response = await request('GET', '/classification-inventory', ugcAdmin);
    assert.equal(response.status, 200);
    assert.equal(response.body.providerRequests, 0);
    assert.equal(response.body.writes, false);
    const c = response.body.categories;
    assert.equal(c.queuedMediaRecoverable, 1);
    assert.equal(c.queuedWaitingForRetry, 1);
    assert.equal(c.mediaExpired, 1);
    assert.equal(c.eligibleNotQueued, 1);
    assert.equal(c.unsupported, 1);
    assert.equal(response.body.queue.total, 2);
    assert.equal(response.body.queue.bySource.new_post, 1);
    assert.equal(response.body.origin.historical.total, 1);
    assert.equal(await UgcClassificationAttempt.countDocuments({}), before, 'a read changes nothing');
    assert.ok(bare);
  });
});
