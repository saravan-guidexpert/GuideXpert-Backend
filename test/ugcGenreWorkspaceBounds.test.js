'use strict';

process.env.UGC_GENRE_WORKSPACE_SCAN_LIMIT = '1000';

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');

const UgcContent = require('../models/UgcContent');
const { readGenreWorkspace } = require('../services/ugc/classification/intelligence');

describe('genre workspace is bounded', { timeout: 120000 }, () => {
  let mongod;
  before(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri(), { dbName: 'ugc_workspace_bounds' });
    const base = Date.parse('2026-01-01T00:00:00Z');
    await UgcContent.collection.insertMany(Array.from({ length: 1200 }, (_, i) => ({
      _id: new mongoose.Types.ObjectId(),
      platform: 'instagram',
      platformContentId: `p${i}`,
      publishedAt: new Date(base + i * 60000),
      createdAt: new Date(),
    })));
  });
  after(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  test('a library above the scan limit is capped, newest first, and says so', async () => {
    const result = await readGenreWorkspace({});
    assert.equal(result.ok, true);
    assert.equal(result.scan.truncated, true);
    assert.equal(result.scan.scanned, 1000);
    assert.equal(result.eligible, 1000);
    assert.ok(result.content.length <= 25, 'previews stay small');
  });

  test('a narrowed query below the limit is not marked truncated', async () => {
    const result = await readGenreWorkspace({ publishedFrom: '2026-01-01T19:00:00Z' });
    assert.equal(result.scan.truncated, false);
    assert.ok(result.eligible < 1000);
  });
});
