'use strict';

process.env.ADMIN_JWT_SECRET = 'ugc-comparison-api-secret';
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
const UgcAccountMetricSnapshot = require('../models/UgcAccountMetricSnapshot');
const UgcProviderExecution = require('../models/UgcProviderExecution');
const UgcBudgetDay = require('../models/UgcBudgetDay');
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

function metric(availability, value = null) {
  return { value, availability };
}

let baseUrl;
let server;
let mongo;
let instagramCreator;
let youtubeCreator;
let instagramAccount;

function request(urlPath, token) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${baseUrl}${urlPath}`, {
      method: 'GET',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try { body = text ? JSON.parse(text) : null; } catch { body = null; }
        resolve({ status: res.statusCode, body, text });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

describe('UGC comparison API', { timeout: 180000, concurrency: 1 }, () => {
  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_comparison_api' });
    const app = express();
    app.use('/api/admin/ugc', ugcAdminRoutes);
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    instagramCreator = await UgcCreator.create({ displayName: 'Insta', status: 'active', createdBy: granted._id, updatedBy: granted._id });
    youtubeCreator = await UgcCreator.create({ displayName: 'Tube', status: 'active', createdBy: granted._id, updatedBy: granted._id });
    const archived = await UgcCreator.create({ displayName: 'Old', status: 'archived', createdBy: granted._id, updatedBy: granted._id });
    const instagram = await UgcCreatorAccount.create({
      creatorId: instagramCreator._id, platform: 'instagram', platformAccountId: 'ig-1', canonicalProfileUrl: 'https://www.instagram.com/ig-1/', normalizedAccountKey: 'instagram:id:ig-1:active', identityStatus: 'verified', status: 'active', createdBy: granted._id, updatedBy: granted._id,
    });
    instagramAccount = String(instagram._id);
    const youtube = await UgcCreatorAccount.create({
      creatorId: youtubeCreator._id, platform: 'youtube', platformAccountId: 'yt-1', canonicalProfileUrl: 'https://www.youtube.com/channel/yt-1', normalizedAccountKey: 'youtube:id:yt-1:active', identityStatus: 'verified', status: 'active', createdBy: granted._id, updatedBy: granted._id,
    });
    await UgcAccountMetricSnapshot.create({
      accountId: instagram._id, creatorId: instagramCreator._id, platform: 'instagram', platformAccountId: 'ig-1', provider: 'instagram', observedAt: new Date('2026-11-30T00:00:00.000Z'), sourceExecutionId: new mongoose.Types.ObjectId(), followerCount: metric('present', 10), followingCount: metric('present', 2), subscriberCount: metric('unsupported'), contentCount: metric('present', 0), totalViews: metric('unsupported'), displayName: metric('present', 'Insta'), handle: metric('present', 'ig'), biography: metric('unsupported'), description: metric('unsupported'), accountVisibility: metric('missing'), badgeVerified: metric('missing'),
    });
    await UgcAccountMetricSnapshot.create({
      accountId: youtube._id, creatorId: youtubeCreator._id, platform: 'youtube', platformAccountId: 'yt-1', provider: 'youtube', observedAt: new Date('2026-11-30T00:00:00.000Z'), sourceExecutionId: new mongoose.Types.ObjectId(), followerCount: metric('unsupported'), followingCount: metric('unsupported'), subscriberCount: metric('present', 20), contentCount: metric('present', 0), totalViews: metric('present', 100), displayName: metric('present', 'Tube'), handle: metric('present', 'tube'), biography: metric('unsupported'), description: metric('present', 'desc'), accountVisibility: metric('missing'), badgeVerified: metric('missing'),
    });
    await UgcCreatorAccount.create({
      creatorId: archived._id, platform: 'instagram', platformAccountId: 'old-1', canonicalProfileUrl: 'https://www.instagram.com/old-1/', normalizedAccountKey: 'instagram:id:old-1:archived', identityStatus: 'verified', status: 'archived', createdBy: granted._id, updatedBy: granted._id,
    });
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  test('requires authentication, the feature flag, and the UGC section', async () => {
    assert.equal((await request('/api/admin/ugc/analytics/comparisons')).status, 401);
    assert.equal((await request('/api/admin/ugc/analytics/comparisons', tokenFor(outsider))).status, 403);
    process.env.UGC_ENABLED = 'false';
    const disabled = await request('/api/admin/ugc/analytics/comparisons', tokenFor(superAdmin));
    process.env.UGC_ENABLED = 'true';
    assert.equal(disabled.status, 403);
    assert.equal(disabled.body.code, 'ugc_disabled');
  });

  test('compares two platforms and rejects invalid, duplicate, overlapping, archived, and unsupported queries', async () => {
    const executions = await UgcProviderExecution.countDocuments();
    const budgets = await UgcBudgetDay.countDocuments();
    const creatorsBefore = await UgcCreator.countDocuments();
    const snapshotsBefore = await UgcAccountMetricSnapshot.countDocuments();
    const path = `/api/admin/ugc/analytics/comparisons?subjects=creator:${instagramCreator._id},creator:${youtubeCreator._id}`;
    const ok = await request(path, tokenFor(granted));
    assert.equal(ok.status, 200);
    assert.equal(ok.body.contractVersion, 'ugc-comparison-1');
    assert.equal(ok.body.rankings.overall.status, 'unsupported');
    assert.equal(JSON.stringify(ok.body).includes('winner'), false);
    assert.equal(ok.body.subjects[0].combinedAudience, null);
    assert.equal(await UgcProviderExecution.countDocuments(), executions);
    assert.equal(await UgcBudgetDay.countDocuments(), budgets);
    const instagramSubject = ok.body.subjects.find((subject) => subject.platform === 'instagram');
    assert.equal(instagramSubject.accounts[0].metrics.subscribers.status, 'unsupported');
    assert.equal(instagramSubject.accounts[0].metrics.followers.status, 'present');
    assert.equal(JSON.stringify(ok.body).includes('sourceExecutionId'), false);
    assert.equal(JSON.stringify(ok.body).includes('apiKey'), false);
    assert.equal(JSON.stringify(ok.body).includes('actualUsd'), false);
    const creatorsAfter = await UgcCreator.countDocuments();
    const snapshotsAfter = await UgcAccountMetricSnapshot.countDocuments();
    assert.equal(creatorsAfter, creatorsBefore);
    assert.equal(snapshotsAfter, snapshotsBefore);
    const token = tokenFor(granted);
    assert.equal((await request(`/api/admin/ugc/analytics/comparisons?subjects=creator:not-an-id,creator:${youtubeCreator._id}`, token)).status, 400);
    assert.equal((await request(`/api/admin/ugc/analytics/comparisons?subjects=creator:${instagramCreator._id},creator:${instagramCreator._id}`, token)).status, 400);
    assert.equal((await request(`/api/admin/ugc/analytics/comparisons?subjects=creator:${instagramCreator._id},account:${instagramAccount}`, token)).body.code, 'duplicate_subject');
    const archived = await UgcCreator.findOne({ status: 'archived' }).lean();
    assert.equal((await request(`/api/admin/ugc/analytics/comparisons?subjects=creator:${archived._id},creator:${youtubeCreator._id}`, token)).status, 404);
    assert.equal((await request(`/api/admin/ugc/analytics/comparisons?subjects=creator:${instagramCreator._id}`, token)).status, 400);
    const extras = [];
    for (let index = 0; index < 4; index += 1) {
      extras.push(await UgcCreator.create({ displayName: `Extra ${index}`, status: 'active', createdBy: granted._id, updatedBy: granted._id }));
    }
    const many = [instagramCreator, youtubeCreator, ...extras].map((creator) => `creator:${creator._id}`).join(',');
    assert.equal((await request(`/api/admin/ugc/analytics/comparisons?subjects=${many}`, token)).body.code, 'subject_count');
    assert.equal((await request(`${path}&allowedCreatorIds=${youtubeCreator._id}`, token)).status, 400);
    assert.equal((await request(`${path}&genre=sports`, token)).status, 400);
    assert.equal((await request(`${path}&format=nope`, token)).status, 400);
    const originalFind = UgcCreator.find;
    UgcCreator.find = function findScoped(filter) {
      const query = originalFind.apply(this, arguments);
      if (filter && filter.status === 'active' && filter._id == null) {
        const select = query.select.bind(query);
        query.select = function selectScoped(...selectArgs) {
          const selected = select(...selectArgs);
          const limit = selected.limit.bind(selected);
          selected.limit = function limitScoped(...limitArgs) {
            const limited = limit(...limitArgs);
            const lean = limited.lean.bind(limited);
            limited.lean = async function leanScoped() {
              const rows = await lean();
              return rows.filter((row) => String(row._id) !== String(instagramCreator._id));
            };
            return limited;
          };
          return selected;
        };
      }
      return query;
    };
    try {
      const denied = await request(path, token);
      assert.equal(denied.status, 403);
      assert.equal(denied.body.code, 'unauthorized_subject');
    } finally {
      UgcCreator.find = originalFind;
    }
  });
});
