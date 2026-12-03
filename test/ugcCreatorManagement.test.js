'use strict';

process.env.ADMIN_JWT_SECRET = 'ugc-creator-test-secret';
delete process.env.UGC_ENABLED;

const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const jwt = require('jsonwebtoken');
const express = require('express');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');
const Admin = require('../models/Admin');
const UgcCreator = require('../models/UgcCreator');
const UgcCreatorAccount = require('../models/UgcCreatorAccount');
const ugcAdminRoutes = require('../routes/ugcAdminRoutes');
const { assertCliAllowed, ensureUgcCreatorIndexes } = require('../scripts/ensureUgcCreatorIndexes');

const admins = new Map();
const originalFindById = Admin.findById;
let findCalls = 0;
Admin.findById = (id) => {
  findCalls += 1;
  return Promise.resolve(admins.get(String(id)) || null);
};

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

let baseUrl;
let server;
let mongo;

function request(urlPath, { token, method = 'GET', body } = {}) {
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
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
        resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function createCreator(name, organizationName = '') {
  const response = await request('/api/admin/ugc/creators', {
    method: 'POST',
    token: tokenFor(granted),
    body: { displayName: name, organizationName },
  });
  assert.equal(response.status, 201);
  return response.body.creator;
}

describe('UGC creator management', { timeout: 180000, concurrency: 1 }, () => {
  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_creator_test' });
    await Promise.all([UgcCreator.init(), UgcCreatorAccount.init()]);
    const app = express();
    app.use(express.json());
    app.use('/api/admin/ugc', ugcAdminRoutes);
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    Admin.findById = originalFindById;
    delete process.env.UGC_ENABLED;
    if (server) await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  beforeEach(async () => {
    process.env.UGC_ENABLED = 'true';
    findCalls = 0;
    await UgcCreator.deleteMany({});
    await UgcCreatorAccount.deleteMany({});
  });

  test('missing and invalid authentication are rejected', async () => {
    const missing = await request('/api/admin/ugc/creators');
    assert.equal(missing.status, 401);
    const invalid = await request('/api/admin/ugc/creators', { token: 'not-a-token' });
    assert.equal(invalid.status, 401);
    assert.equal(findCalls, 0);
  });

  test('an administrator without ugc is forbidden', async () => {
    const response = await request('/api/admin/ugc/creators', { token: tokenFor(outsider) });
    assert.equal(response.status, 403);
    assert.equal(response.body.code, 'section_forbidden');
  });

  test('a disabled module does not query creators or the admin collection', async () => {
    process.env.UGC_ENABLED = 'false';
    let queried = false;
    const original = UgcCreator.find;
    UgcCreator.find = () => {
      queried = true;
      return original.apply(UgcCreator, arguments);
    };
    const before = findCalls;
    const response = await request('/api/admin/ugc/creators', { token: tokenFor(granted) });
    UgcCreator.find = original;
    assert.equal(response.status, 403);
    assert.equal(response.body.code, 'ugc_disabled');
    assert.equal(queried, false);
    assert.equal(findCalls, before);
  });

  test('creates, reads, and updates a creator without client audit fields', async () => {
    const created = await createCreator('  Ada Lovelace  ', 'Analytical Engines');
    assert.equal(created.displayName, 'Ada Lovelace');
    assert.equal(created.organizationName, 'Analytical Engines');
    assert.equal(created.status, 'active');
    assert.equal(created.createdBy, String(granted._id));
    assert.equal(created.accountCount, 0);

    const rejected = await request('/api/admin/ugc/creators', {
      method: 'POST',
      token: tokenFor(granted),
      body: { displayName: 'Ignored', createdBy: String(superAdmin._id), status: 'archived' },
    });
    assert.equal(rejected.status, 400);
    assert.equal(rejected.body.code, 'unknown_field');

    const invalid = await request('/api/admin/ugc/creators', {
      method: 'POST',
      token: tokenFor(granted),
      body: { displayName: '' },
    });
    assert.equal(invalid.status, 400);

    const updated = await request(`/api/admin/ugc/creators/${created.id}`, {
      method: 'PATCH',
      token: tokenFor(granted),
      body: { notes: 'Internal note' },
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.creator.notes, 'Internal note');
    assert.equal(updated.body.creator.updatedBy, String(granted._id));

    const fetched = await request(`/api/admin/ugc/creators/${created.id}`, { token: tokenFor(granted) });
    assert.equal(fetched.status, 200);
    assert.equal(fetched.body.creator.displayName, 'Ada Lovelace');
    const missing = await request('/api/admin/ugc/creators/123456789012', { token: tokenFor(granted) });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.code, 'invalid_id');
  });

  test('links multiple accounts, reserves archived identities, and rejects duplicates', async () => {
    const first = await createCreator('First');
    const second = await createCreator('Second');
    const instagram = await request(`/api/admin/ugc/creators/${first.id}/accounts`, {
      method: 'POST',
      token: tokenFor(granted),
      body: { profileUrl: 'https://www.instagram.com/Example/' },
    });
    assert.equal(instagram.status, 201);
    assert.equal(instagram.body.account.platformAccountId, null);
    assert.equal(instagram.body.account.identityStatus, 'pending_verification');
    assert.equal(instagram.body.account.syncStatus, 'never_synced');
    assert.equal(instagram.body.account.availableForSync, false);

    const youtube = await request(`/api/admin/ugc/creators/${first.id}/accounts`, {
      method: 'POST',
      token: tokenFor(granted),
      body: { profileUrl: 'https://www.youtube.com/@example' },
    });
    assert.equal(youtube.status, 201);
    const channel = await request(`/api/admin/ugc/creators/${first.id}/accounts`, {
      method: 'POST',
      token: tokenFor(granted),
      body: { profileUrl: `https://www.youtube.com/channel/UC${'b'.repeat(22)}` },
    });
    assert.equal(channel.status, 201);

    const duplicate = await request(`/api/admin/ugc/creators/${second.id}/accounts`, {
      method: 'POST',
      token: tokenFor(granted),
      body: { profileUrl: 'https://instagram.com/example' },
    });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.body.code, 'duplicate_account');

    const archived = await request(`/api/admin/ugc/creators/${first.id}/accounts/${instagram.body.account.id}/archive`, {
      method: 'POST',
      token: tokenFor(granted),
      body: {},
    });
    assert.equal(archived.status, 200);
    const reserved = await request(`/api/admin/ugc/creators/${second.id}/accounts`, {
      method: 'POST',
      token: tokenFor(granted),
      body: { profileUrl: 'https://www.instagram.com/example/' },
    });
    assert.equal(reserved.status, 409);

    const mismatch = await request(`/api/admin/ugc/creators/${second.id}/accounts/${youtube.body.account.id}`, {
      method: 'PATCH',
      token: tokenFor(granted),
      body: { profileUrl: 'https://www.youtube.com/@other-channel' },
    });
    assert.equal(mismatch.status, 404);
    assert.equal(mismatch.body.code, 'account_not_found');

    const forged = await request(`/api/admin/ugc/creators/${first.id}/accounts`, {
      method: 'POST',
      token: tokenFor(granted),
      body: { profileUrl: 'https://www.instagram.com/another/', platformAccountId: '123', identityStatus: 'verified' },
    });
    assert.equal(forged.status, 400);
    assert.equal(forged.body.code, 'unknown_field');
  });

  test('verified platform ids stay unique across archived accounts', async () => {
    const creator = await UgcCreator.create({
      displayName: 'Verified',
      createdBy: granted._id,
      updatedBy: granted._id,
    });
    const other = await UgcCreator.create({
      displayName: 'Other',
      createdBy: granted._id,
      updatedBy: granted._id,
    });
    await UgcCreatorAccount.create({
      creatorId: creator._id,
      platform: 'youtube',
      platformAccountId: 'UCstableidentity0000000001',
      handle: null,
      canonicalProfileUrl: 'https://www.youtube.com/channel/UCstableidentity0000000001',
      normalizedAccountKey: 'youtube:channel:UCstableidentity0000000001',
      identityStatus: 'verified',
      status: 'archived',
      createdBy: granted._id,
      updatedBy: granted._id,
    });
    await assert.rejects(
      () => UgcCreatorAccount.create({
        creatorId: other._id,
        platform: 'youtube',
        platformAccountId: 'UCstableidentity0000000001',
        handle: null,
        canonicalProfileUrl: 'https://www.youtube.com/channel/UCother000000000000000',
        normalizedAccountKey: 'youtube:channel:UCother000000000000000',
        identityStatus: 'verified',
        createdBy: granted._id,
        updatedBy: granted._id,
      }),
      (err) => err && err.code === 11000
    );
  });

  test('lists, searches, filters, and paginates without duplicating a creator', async () => {
    const alpha = await createCreator('Alpha Studio', 'North');
    await createCreator('Beta Studio', 'South');
    const hidden = await createCreator('Archive Me', 'North');
    await request(`/api/admin/ugc/creators/${hidden.id}/archive`, {
      method: 'POST',
      token: tokenFor(granted),
      body: {},
    });
    await request(`/api/admin/ugc/creators/${alpha.id}/accounts`, {
      method: 'POST',
      token: tokenFor(granted),
      body: { profileUrl: 'https://www.instagram.com/alpha.one/' },
    });
    await request(`/api/admin/ugc/creators/${alpha.id}/accounts`, {
      method: 'POST',
      token: tokenFor(granted),
      body: { profileUrl: 'https://www.instagram.com/alpha.two/' },
    });

    const active = await request('/api/admin/ugc/creators?limit=1&page=1', { token: tokenFor(granted) });
    assert.equal(active.status, 200);
    assert.equal(active.body.total, 2);
    assert.equal(active.body.creators.length, 1);
    assert.equal(active.body.creators[0].displayName, 'Alpha Studio');
    const pageTwo = await request('/api/admin/ugc/creators?limit=1&page=2', { token: tokenFor(granted) });
    assert.equal(pageTwo.body.creators[0].displayName, 'Beta Studio');

    const search = await request('/api/admin/ugc/creators?q=' + encodeURIComponent('north') + '&status=all', { token: tokenFor(granted) });
    assert.deepEqual(search.body.creators.map((creator) => creator.displayName).sort(), ['Alpha Studio', 'Archive Me']);

    const platform = await request('/api/admin/ugc/creators?platform=instagram&status=all', { token: tokenFor(granted) });
    assert.equal(platform.body.total, 1);
    assert.equal(platform.body.creators[0].id, alpha.id);
    assert.equal(platform.body.creators[0].accountCount, 2);

    const empty = await request('/api/admin/ugc/creators?q=missing&status=all', { token: tokenFor(granted) });
    assert.equal(empty.body.total, 0);
    assert.deepEqual(empty.body.creators, []);

    const injection = await request('/api/admin/ugc/creators?q=' + encodeURIComponent('.*') + '&status=all', { token: tokenFor(granted) });
    assert.equal(injection.body.total, 0);
  });

  test('archives and restores a creator without restoring an independently archived account', async () => {
    const creator = await createCreator('Restore Me');
    const account = await request(`/api/admin/ugc/creators/${creator.id}/accounts`, {
      method: 'POST',
      token: tokenFor(granted),
      body: { profileUrl: 'https://www.youtube.com/@restore-me' },
    });
    await request(`/api/admin/ugc/creators/${creator.id}/accounts/${account.body.account.id}/archive`, {
      method: 'POST',
      token: tokenFor(granted),
      body: {},
    });
    const archived = await request(`/api/admin/ugc/creators/${creator.id}/archive`, {
      method: 'POST',
      token: tokenFor(superAdmin),
      body: {},
    });
    assert.equal(archived.status, 200);
    assert.equal(archived.body.creator.status, 'archived');
    assert.equal(archived.body.creator.archivedBy, String(superAdmin._id));
    assert.equal(archived.body.creator.accounts[0].status, 'archived');

    const again = await request(`/api/admin/ugc/creators/${creator.id}/archive`, {
      method: 'POST',
      token: tokenFor(granted),
      body: {},
    });
    assert.equal(again.body.unchanged, true);

    const blocked = await request(`/api/admin/ugc/creators/${creator.id}/accounts`, {
      method: 'POST',
      token: tokenFor(granted),
      body: { profileUrl: 'https://www.instagram.com/while.archived/' },
    });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.code, 'creator_archived');

    const restored = await request(`/api/admin/ugc/creators/${creator.id}/restore`, {
      method: 'POST',
      token: tokenFor(granted),
      body: {},
    });
    assert.equal(restored.body.creator.status, 'active');
    assert.equal(restored.body.creator.accounts[0].status, 'archived');
    assert.equal(restored.body.creator.accounts[0].effectivelyActive, false);

    const accountRestored = await request(`/api/admin/ugc/creators/${creator.id}/accounts/${account.body.account.id}/restore`, {
      method: 'POST',
      token: tokenFor(granted),
      body: {},
    });
    assert.equal(accountRestored.body.account.status, 'active');
    assert.equal(accountRestored.body.account.effectivelyActive, true);
    assert.equal(accountRestored.body.account.availableForSync, false);
  });

  test('the index procedure refuses remote targets and enforces uniqueness', async () => {
    assert.throws(
      () => assertCliAllowed(
        { UGC_INDEX_APPLY: '1', MONGODB_URI: 'mongodb+srv://cluster.example/prod' },
        ['--database', 'prod']
      ),
      (err) => err.code === 'remote_refused'
    );
    const source = fs.readFileSync(require.resolve('../scripts/ensureUgcCreatorIndexes.js'), 'utf8');
    assert.equal(source.includes('.syncIndexes('), false);
    const service = fs.readFileSync(require.resolve('../services/ugc/creatorService.js'), 'utf8');
    assert.equal(/fetch\(|axios|api\.apify|youtube\.googleapis|generativelanguage/i.test(service), false);

    const collection = mongoose.connection.db.collection('ugc_creator_accounts');
    await collection.dropIndex('ugc_accounts_platform_normalized_key');
    const result = await ensureUgcCreatorIndexes(mongoose.connection.db);
    assert.equal(result.created.includes('ugc_accounts_platform_normalized_key'), true);
    const creator = await createCreator('Indexed');
    const first = await request(`/api/admin/ugc/creators/${creator.id}/accounts`, {
      method: 'POST',
      token: tokenFor(granted),
      body: { profileUrl: 'https://www.instagram.com/indexed.account/' },
    });
    assert.equal(first.status, 201);
    const second = await request(`/api/admin/ugc/creators/${creator.id}/accounts`, {
      method: 'POST',
      token: tokenFor(granted),
      body: { profileUrl: 'https://www.instagram.com/indexed.account/' },
    });
    assert.equal(second.status, 409);
  });
});
