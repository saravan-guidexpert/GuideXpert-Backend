'use strict';

process.env.UGC_ENABLED = 'true';

const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');

const UgcCreator = require('../models/UgcCreator');
const UgcCreatorAccount = require('../models/UgcCreatorAccount');
const UgcContent = require('../models/UgcContent');
const UgcContentAssociation = require('../models/UgcContentAssociation');
const UgcClassificationAttempt = require('../models/UgcClassificationAttempt');
const { readDeletionBlockedContentIds, readUnworkableContentIds } = require('../services/ugc/eligibility/deletionScope');
const { listInstagramAccounts } = require('../services/ugc/analytics/instagram');
const { readClassificationQueue } = require('../services/ugc/classification/intelligence');

let mongod;
const oid = () => new mongoose.Types.ObjectId();
const NOW = new Date('2026-12-01T00:00:00Z');

// Raw inserts keep the fixtures minimal and independent of unrelated schema requirements.
async function creator(status = 'active', name = 'Creator') {
  const _id = oid();
  await UgcCreator.collection.insertOne({ _id, displayName: name, status, createdAt: NOW, updatedAt: NOW });
  return _id;
}
async function account(creatorId, { status = 'active', deletionStatus = null, platform = 'instagram', handle } = {}) {
  const _id = oid();
  await UgcCreatorAccount.collection.insertOne({
    _id, creatorId, platform, status, deletionStatus, handle: handle || `h${String(_id).slice(-6)}`,
    normalizedAccountKey: String(_id), verification: {}, createdAt: NOW, updatedAt: NOW,
  });
  return _id;
}
async function content(accountIds, creatorId) {
  const _id = oid();
  await UgcContent.collection.insertOne({ _id, platform: 'instagram', platformContentId: String(_id), collectionSource: 'historical_backfill', createdAt: NOW });
  for (const accountId of accountIds) {
    await UgcContentAssociation.collection.insertOne({ _id: oid(), contentId: _id, accountId, creatorId, platform: 'instagram' });
  }
  return _id;
}
async function attempt(contentId, status = 'pending') {
  await UgcClassificationAttempt.collection.insertOne({
    _id: oid(), idempotencyKey: String(oid()), contentId, platform: 'instagram', platformContentId: String(contentId), status, createdAt: NOW, updatedAt: NOW,
  });
}
const ids = (list) => list.map(String).sort();

describe('deletion eligibility', () => {
  before(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri(), { dbName: 'ugc_deletion_eligibility' });
  });
  after(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });
  beforeEach(async () => {
    for (const model of [UgcCreator, UgcCreatorAccount, UgcContent, UgcContentAssociation, UgcClassificationAttempt]) {
      await model.collection.deleteMany({});
    }
  });

  for (const state of ['requested', 'preparing', 'processing', 'blocked', 'failed', 'completed']) {
    test(`content only owned by a ${state} deletion is blocked, content shared with a surviving account is not`, async () => {
      const owner = await creator();
      const deleting = await account(owner, { status: 'archived', deletionStatus: state });
      const surviving = await account(owner);
      const exclusive = await content([deleting], owner);
      const shared = await content([deleting, surviving], owner);
      const ownedBySurvivor = await content([surviving], owner);
      assert.deepEqual(ids(await readDeletionBlockedContentIds()), ids([exclusive]));
      assert.equal(ids(await readDeletionBlockedContentIds()).includes(String(shared)), false);
      assert.equal(ids(await readDeletionBlockedContentIds()).includes(String(ownedBySurvivor)), false);
    });
  }

  test('an ordinary archive is not a deletion: it stays visible, but is unworkable for queueing', async () => {
    const owner = await creator();
    const archived = await account(owner, { status: 'archived' });
    const exclusive = await content([archived], owner);
    assert.deepEqual(await readDeletionBlockedContentIds(), []);
    assert.deepEqual(ids(await readUnworkableContentIds()), ids([exclusive]));
  });

  test('content of an archived creator is unworkable; content with one eligible account is workable', async () => {
    const archivedCreator = await creator('archived');
    const activeCreator = await creator();
    const a1 = await account(archivedCreator);
    const a2 = await account(activeCreator);
    const hidden = await content([a1], archivedCreator);
    const shared = await content([a1, a2], activeCreator);
    assert.deepEqual(ids(await readUnworkableContentIds()), ids([hidden]));
    assert.equal(ids(await readUnworkableContentIds()).includes(String(shared)), false);
  });

  test('Instagram account listing excludes every deletion state and archived accounts, keeps valid accounts', async () => {
    const owner = await creator('active', 'Mixed Creator');
    const keep = await account(owner, { handle: 'keepme' });
    for (const state of ['requested', 'processing', 'blocked', 'failed', 'completed']) {
      await account(owner, { status: 'active', deletionStatus: state, handle: `gone${state}` });
    }
    const result = await listInstagramAccounts({ page: 1 });
    assert.equal(result.ok, true);
    assert.deepEqual(result.rows.map((row) => row.handle || row.username), ['keepme']);
    assert.ok(keep);
  });

  test('the classification queue and its counters omit attempts of content that only belongs to a deleting account', async () => {
    const owner = await creator();
    const deleting = await account(owner, { status: 'archived', deletionStatus: 'processing' });
    const live = await account(owner);
    const gone = await content([deleting], owner);
    const kept = await content([live], owner);
    const sharedContent = await content([deleting, live], owner);
    const unattemptedGone = await content([deleting], owner);
    const unattemptedLive = await content([live], owner);
    await attempt(gone);
    await attempt(kept);
    await attempt(sharedContent);
    const queue = await readClassificationQueue();
    assert.equal(queue.total, 2);
    // Only the live post that has no attempt yet is waiting; the deleting account's post never is.
    assert.equal(queue.awaitingQueue, 1);
    assert.ok(unattemptedGone && unattemptedLive);
  });
});
