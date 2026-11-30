'use strict';

const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');
const UgcCreator = require('../models/UgcCreator');
const UgcCreatorAccount = require('../models/UgcCreatorAccount');
const { reconcileResolvedIdentity } = require('../services/ugc/identity/reconcile');

describe('UGC identity reconciliation', { timeout: 180000, concurrency: 1 }, () => {
  let mongo;
  let adminId;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_identity_test' });
    adminId = new mongoose.Types.ObjectId();
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  beforeEach(async () => {
    await UgcCreator.deleteMany({});
    await UgcCreatorAccount.deleteMany({});
  });

  async function seed(url, extra = {}) {
    const creator = await UgcCreator.create({
      displayName: extra.creatorName || 'Creator',
      status: extra.creatorStatus || 'active',
      createdBy: adminId,
      updatedBy: adminId,
    });
    const account = await UgcCreatorAccount.create({
      creatorId: creator._id,
      platform: 'instagram',
      canonicalProfileUrl: url,
      normalizedAccountKey: extra.key || `instagram:handle:${url}`,
      handle: 'example',
      status: extra.accountStatus || 'active',
      identityStatus: extra.identityStatus || 'pending_verification',
      platformAccountId: extra.platformAccountId || null,
      createdBy: adminId,
      updatedBy: adminId,
    });
    return { creator, account };
  }

  test('stores a verified string id from a mocked provider result', async () => {
    const { creator, account } = await seed('https://www.instagram.com/example/');
    const result = await reconcileResolvedIdentity({
      creatorId: creator._id,
      accountId: account._id,
      expectedCanonicalUrl: account.canonicalProfileUrl,
      resolved: { platform: 'instagram', platformAccountId: '44314487500' },
    });
    assert.equal(result.ok, true);
    assert.equal(result.account.platformAccountId, '44314487500');
    assert.equal(result.account.identityStatus, 'verified');
    assert.equal(typeof result.account.platformAccountId, 'string');
  });

  test('reserves an identity across URL variants, creators, and archived accounts', async () => {
    const first = await seed('https://www.instagram.com/example/', { key: 'instagram:handle:example', platformAccountId: '44314487500', identityStatus: 'verified', accountStatus: 'archived' });
    const second = await seed('https://instagram.com/example', { creatorName: 'Other', key: 'instagram:handle:example-2' });
    const conflict = await reconcileResolvedIdentity({
      creatorId: second.creator._id,
      accountId: second.account._id,
      expectedCanonicalUrl: second.account.canonicalProfileUrl,
      resolved: { platform: 'instagram', platformAccountId: '44314487500' },
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.code, 'identity_conflict');
    const stored = await UgcCreatorAccount.findById(second.account._id).lean();
    assert.equal(stored.identityStatus, 'pending_verification');
    assert.equal(String(first.account.creatorId), String(first.creator._id));
  });

  test('concurrent verification of one stable id leaves a single verified account', async () => {
    const first = await seed('https://www.instagram.com/one/', { key: 'instagram:handle:one' });
    const second = await seed('https://www.instagram.com/two/', { creatorName: 'Two', key: 'instagram:handle:two' });
    const resolved = { platform: 'instagram', platformAccountId: '555' };
    const results = await Promise.all([
      reconcileResolvedIdentity({ creatorId: first.creator._id, accountId: first.account._id, expectedCanonicalUrl: first.account.canonicalProfileUrl, resolved }),
      reconcileResolvedIdentity({ creatorId: second.creator._id, accountId: second.account._id, expectedCanonicalUrl: second.account.canonicalProfileUrl, resolved }),
    ]);
    const verified = results.filter((result) => result.ok);
    assert.equal(verified.length, 1);
    assert.equal(results.some((result) => result.code === 'identity_conflict'), true);
  });

  test('does not store a stale, mismatched, or archived verification', async () => {
    const stale = await seed('https://www.instagram.com/example/');
    const staleResult = await reconcileResolvedIdentity({
      creatorId: stale.creator._id,
      accountId: stale.account._id,
      expectedCanonicalUrl: 'https://www.instagram.com/changed/',
      resolved: { platform: 'instagram', platformAccountId: '1' },
    });
    assert.equal(staleResult.code, 'stale_profile');

    const mismatch = await seed('https://www.instagram.com/locked/', { key: 'instagram:handle:locked', identityStatus: 'verified', platformAccountId: 'kept' });
    const mismatchResult = await reconcileResolvedIdentity({
      creatorId: mismatch.creator._id,
      accountId: mismatch.account._id,
      expectedCanonicalUrl: mismatch.account.canonicalProfileUrl,
      resolved: { platform: 'instagram', platformAccountId: 'other' },
    });
    assert.equal(mismatchResult.code, 'identity_mismatch');

    const archivedAccount = await seed('https://www.instagram.com/archived-account/', { key: 'instagram:handle:archived-account', accountStatus: 'archived' });
    assert.equal((await reconcileResolvedIdentity({
      creatorId: archivedAccount.creator._id,
      accountId: archivedAccount.account._id,
      expectedCanonicalUrl: archivedAccount.account.canonicalProfileUrl,
      resolved: { platform: 'instagram', platformAccountId: '2' },
    })).code, 'account_archived');

    const archivedCreator = await seed('https://www.instagram.com/archived-creator/', { key: 'instagram:handle:archived-creator', creatorStatus: 'archived' });
    assert.equal((await reconcileResolvedIdentity({
      creatorId: archivedCreator.creator._id,
      accountId: archivedCreator.account._id,
      expectedCanonicalUrl: archivedCreator.account.canonicalProfileUrl,
      resolved: { platform: 'instagram', platformAccountId: '3' },
    })).code, 'creator_archived');
  });
});
