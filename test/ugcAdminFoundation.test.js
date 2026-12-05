'use strict';

process.env.ADMIN_JWT_SECRET = 'ugc-foundation-test-secret';
for (const name of [
  'UGC_ENABLED',
  'UGC_LIVE_SYNC_ENABLED',
  'UGC_CLASSIFICATION_ENABLED',
  'UGC_GEMINI_BATCH_ENABLED',
  'UGC_FULL_MEDIA_PROCESSING_ENABLED',
  'UGC_PROVIDER_FALLBACK_ENABLED',
  'UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED',
  'UGC_EXTENDED_HISTORY_ENABLED',
  'UGC_COMMENT_COLLECTION_ENABLED',
]) {
  delete process.env[name];
}

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');
const jwt = require('jsonwebtoken');
const express = require('express');
const mongoose = require('mongoose');
const Admin = require('../models/Admin');
const requireAdmin = require('../middleware/requireAdmin');
const requireAdminSection = require('../middleware/requireAdminSection');
const ugcAdminRoutes = require('../routes/ugcAdminRoutes');

const admins = new Map();
const originalFindById = Admin.findById;
Admin.findById = (id) => Promise.resolve(admins.get(String(id)) || null);

const granted = { _id: 'admin-ugc', isSuperAdmin: false, sectionAccess: ['ugc'] };
const outsider = { _id: 'admin-outsider', isSuperAdmin: false, sectionAccess: ['leads'] };
const superAdmin = { _id: 'admin-super', isSuperAdmin: true, sectionAccess: [] };
admins.set(granted._id, granted);
admins.set(outsider._id, outsider);
admins.set(superAdmin._id, superAdmin);

function sign(admin) {
  return jwt.sign({ adminId: admin._id }, process.env.ADMIN_JWT_SECRET, { expiresIn: '1h' });
}

function clearFlags() {
  for (const name of [
    'UGC_ENABLED',
    'UGC_LIVE_SYNC_ENABLED',
    'UGC_CLASSIFICATION_ENABLED',
    'UGC_PROVIDER_FALLBACK_ENABLED',
  ]) {
    delete process.env[name];
  }
}

let baseUrl;
let server;

function request(urlPath, token) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    http.get(`${baseUrl}${urlPath}`, { headers }, (response) => {
      let raw = '';
      response.on('data', (chunk) => { raw += chunk; });
      response.on('end', () => {
        let body = {};
        try { body = raw ? JSON.parse(raw) : {}; } catch { body = { raw }; }
        resolve({ status: response.statusCode, body });
      });
    }).on('error', reject);
  });
}

before(async () => {
  const app = express();
  app.use(
    '/api/admin/ugc',
    requireAdmin,
    requireAdminSection('ugc', 'UGC Analytics access is required.'),
    ugcAdminRoutes
  );
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(() => {
  Admin.findById = originalFindById;
  clearFlags();
  server.close();
});

test('missing and invalid authentication are rejected', async () => {
  const missing = await request('/api/admin/ugc/status');
  assert.equal(missing.status, 401);
  const invalid = await request('/api/admin/ugc/status', 'not-a-token');
  assert.equal(invalid.status, 401);
});

test('an administrator without the ugc section is forbidden', async () => {
  const response = await request('/api/admin/ugc/status', sign(outsider));
  assert.equal(response.status, 403);
  assert.equal(response.body.code, 'section_forbidden');
});

test('an explicitly authorized administrator receives the restricted status', async () => {
  clearFlags();
  const response = await request('/api/admin/ugc/status', sign(granted));
  assert.equal(response.status, 200);
  assert.equal(response.body.module, 'UGC Analytics');
  assert.equal(response.body.enabled, false);
  assert.equal(response.body.mode, 'metadata-only');
  assert.equal(response.body.classificationAvailable, false);
  assert.equal(response.body.liveSyncAvailable, false);
  assert.deepEqual(response.body.providers.map((item) => item.checked), [false, false]);
  assert.equal(response.body.creatorCount, undefined);
  assert.equal(response.body.health, undefined);
  assert.equal(JSON.stringify(response.body).includes('API_KEY'), false);
});

test('a super admin passes the existing section gate and still sees a disabled module', async () => {
  clearFlags();
  const response = await request('/api/admin/ugc/status', sign(superAdmin));
  assert.equal(response.status, 200);
  assert.equal(response.body.enabled, false);
});

test('activation flags fail closed and can be enabled only in the test environment', async () => {
  clearFlags();
  const missing = await request('/api/admin/ugc/status', sign(granted));
  assert.equal(missing.body.enabled, false);

  process.env.UGC_ENABLED = 'TRUE';
  const invalid = await request('/api/admin/ugc/status', sign(granted));
  assert.equal(invalid.body.enabled, false);

  process.env.UGC_ENABLED = '1';
  const numeric = await request('/api/admin/ugc/status', sign(granted));
  assert.equal(numeric.body.enabled, false);

  process.env.UGC_ENABLED = 'false';
  process.env.UGC_CLASSIFICATION_ENABLED = 'true';
  process.env.UGC_LIVE_SYNC_ENABLED = 'true';
  const disabledParent = await request('/api/admin/ugc/status', sign(granted));
  assert.equal(disabledParent.body.enabled, false);
  assert.equal(disabledParent.body.classificationAvailable, false);
  assert.equal(disabledParent.body.liveSyncAvailable, false);

  process.env.UGC_ENABLED = 'true';
  process.env.UGC_CLASSIFICATION_ENABLED = 'false';
  process.env.UGC_LIVE_SYNC_ENABLED = 'false';
  const enabled = await request('/api/admin/ugc/status', sign(granted));
  assert.equal(enabled.body.enabled, true);
  // Classification is switched on in code, so it follows the module switch and not an environment value.
  assert.equal(enabled.body.classificationAvailable, true);
  assert.equal(enabled.body.liveSyncAvailable, false);
  clearFlags();
});

test('the module does not call providers, AI, or a database', () => {
  const routeSource = fs.readFileSync(path.join(__dirname, '../routes/ugcAdminRoutes.js'), 'utf8');
  const flagSource = fs.readFileSync(path.join(__dirname, '../services/ugc/flags.js'), 'utf8');
  const combined = `${routeSource}\n${flagSource}`;
  assert.equal(/fetch\(|axios|https?:\/\/|mongoose|mongodb|generativelanguage|api\.apify/i.test(combined), false);
  assert.equal(mongoose.connection.readyState, 0);
});
