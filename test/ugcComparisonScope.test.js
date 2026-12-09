'use strict';

process.env.UGC_ENABLED = 'true';

const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');

const UgcCreator = require('../models/UgcCreator');
const UgcCreatorAccount = require('../models/UgcCreatorAccount');
const { authorizeCreatorIds } = require('../services/ugc/comparison/scope');
const { compareSubjects } = require('../services/ugc/comparison');

let mongod;
const oid = () => new mongoose.Types.ObjectId();
const NOW = new Date('2026-12-01T00:00:00Z');

async function creators(count) {
  const rows = Array.from({ length: count }, (_, index) => ({
    _id: oid(), displayName: `Creator ${index}`, status: 'active', createdAt: NOW, updatedAt: NOW,
  }));
  await UgcCreator.collection.insertMany(rows);
  return rows.map((row) => row._id);
}
async function account(creatorId, props = {}) {
  const _id = oid();
  await UgcCreatorAccount.collection.insertOne({
    _id, creatorId, platform: 'instagram', status: 'active', deletionStatus: null, handle: `h${_id}`.slice(0, 12), normalizedAccountKey: String(_id), verification: {}, createdAt: NOW, updatedAt: NOW, ...props,
  });
  return _id;
}

describe('comparison authorization scope', () => {
  before(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri(), { dbName: 'ugc_comparison_scope' });
  });
  after(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });
  beforeEach(async () => {
    await UgcCreator.collection.deleteMany({});
    await UgcCreatorAccount.collection.deleteMany({});
  });

  test('with 650 active creators every requested creator is authorized, not only the first 500', async () => {
    const ids = await creators(650);
    const requested = [ids[0], ids[499], ids[500], ids[649]];
    const allowed = await authorizeCreatorIds(requested.map(String));
    assert.deepEqual([...allowed].sort(), requested.map(String).sort());
  });

  test('archived creators, unknown ids and creators with only deleted accounts are not authorized', async () => {
    const [active, archived, deletedOnly, mixed] = await creators(4);
    await UgcCreator.collection.updateOne({ _id: archived }, { $set: { status: 'archived' } });
    await account(deletedOnly, { status: 'archived', deletionStatus: 'processing' });
    await account(mixed, { status: 'archived', deletionStatus: 'failed' });
    await account(mixed);
    const unknown = oid();
    const allowed = await authorizeCreatorIds([active, archived, deletedOnly, mixed, unknown].map(String));
    assert.deepEqual([...allowed].sort(), [active, mixed].map(String).sort());
  });

  test('the check is bounded: it never reads the whole creator collection', async () => {
    await creators(120);
    const reads = [];
    const original = UgcCreator.find;
    UgcCreator.find = function patched(filter, ...rest) {
      reads.push(filter);
      return original.call(this, filter, ...rest);
    };
    try {
      await authorizeCreatorIds([String(oid())]);
    } finally {
      UgcCreator.find = original;
    }
    assert.equal(reads.length, 1);
    assert.ok(reads[0]._id && reads[0]._id.$in, 'the lookup must be keyed by the requested ids');
  });

  test('compareSubjects authorizes the 551st creator through authorizeCreators and rejects an unauthorized one', async () => {
    const ids = await creators(600);
    const base = { subjects: [{ type: 'creator', id: String(ids[0]) }, { type: 'creator', id: String(ids[560]) }], operational: true };
    const allowed = await compareSubjects({ ...base, authorizeCreators: authorizeCreatorIds });
    assert.notEqual(allowed.code, 'unauthorized_subject');
    const denied = await compareSubjects({ ...base, authorizeCreators: async () => new Set([String(ids[0])]) });
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'unauthorized_subject');
  });
});
