'use strict';

const assert = require('node:assert/strict');
const { after, before, describe, test } = require('node:test');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

const { MODELS, compareIndexes, declaredIndexes, verifyIndexes } = require('../services/ugc/operations/indexVerification');
const Entry = require('../models/UgcClassificationSpendEntry');
const Attempt = require('../models/UgcClassificationAttempt');

describe('production index verification', { timeout: 120000 }, () => {
  let mongo;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_index_verification_test' });
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  test('every uniqueness rule the classification and financial paths depend on is declared', () => {
    const unique = (modelName) => declaredIndexes(require(`../models/${modelName}`)).filter((row) => row.unique).map((row) => row.key.map(([field]) => field).join('+'));
    assert.ok(unique('UgcClassificationSpendEntry').includes('platformContentId'), 'one spend entry per content, across policies');
    assert.ok(unique('UgcClassificationUsagePeriod').includes('policyCode+monthKey'));
    assert.ok(unique('UgcRecurringClassificationPolicy').includes('code'));
    assert.ok(unique('UgcRecurringClassificationPolicy').includes('platform'), 'only one live policy');
    assert.ok(unique('UgcBudgetDay').includes('dayKey+provider'));
    assert.ok(unique('UgcClassificationAttempt').includes('contentId'));
    assert.ok(unique('UgcClassificationAttempt').includes('idempotencyKey'));
    assert.ok(unique('UgcContentClassification').includes('contentId'), 'one active classification per content');
    assert.ok(unique('UgcMediaHandoff').includes('handoffKey'));
    assert.ok(unique('UgcMultimediaAuthorization').includes('code'));
  });

  test('a missing collection and a dropped unique index are reported, and nothing is created or changed', async () => {
    // Mongoose builds declared indexes (and so creates the collections) in the background after connecting. Wait for
    // that to finish and start from a genuinely empty database; otherwise the outcome depends on machine speed.
    await Promise.all([Entry.init(), Attempt.init()]);
    await Promise.all([Entry.collection.drop().catch(() => null), Attempt.collection.drop().catch(() => null)]);
    const empty = await verifyIndexes({ models: ['UgcClassificationSpendEntry', 'UgcClassificationAttempt'] });
    assert.equal(empty.ok, false);
    assert.equal(empty.writes, false);
    assert.equal(empty.models[0].collectionExists, false);
    assert.ok(empty.missingUniqueIndexes.includes('ugc_classification_spend_entries.ugc_classification_spend_entry_platform_content'));
    // Verification created nothing.
    assert.equal((await mongoose.connection.db.listCollections({ name: Entry.collection.collectionName }).toArray()).length, 0);

    await Promise.all([Entry.createIndexes(), Attempt.createIndexes()]);
    const present = await verifyIndexes({ models: ['UgcClassificationSpendEntry', 'UgcClassificationAttempt'] });
    assert.equal(present.ok, true, JSON.stringify(present.models.map((row) => [row.model, row.missing, row.different])));
    assert.deepEqual(present.missingUniqueIndexes, []);

    await Entry.collection.dropIndex('ugc_classification_spend_entry_platform_content');
    const dropped = await verifyIndexes({ models: ['UgcClassificationSpendEntry'] });
    assert.equal(dropped.ok, false);
    assert.deepEqual(dropped.missingUniqueIndexes, ['ugc_classification_spend_entries.ugc_classification_spend_entry_platform_content']);
  });

  test('a stale non-unique or differently keyed index of the same name is flagged as different', () => {
    const wanted = [{ name: 'x', key: [['platformContentId', 1]], unique: true, sparse: false, partialFilterExpression: null, expireAfterSeconds: null }];
    const stale = [{ name: 'x', key: [['policyCode', 1], ['platformContentId', 1]], unique: true, sparse: false, partialFilterExpression: null, expireAfterSeconds: null }];
    const result = compareIndexes(wanted, stale);
    assert.equal(result.ok, false);
    assert.equal(result.different[0].issue, 'definition_differs');
    const renamed = compareIndexes(wanted, [{ ...wanted[0], name: 'other' }]);
    assert.equal(renamed.different[0].issue, 'equivalent_index_has_another_name');
    assert.equal(compareIndexes(wanted, wanted).ok, true);
  });

  test('the verifier covers every model it names', () => {
    for (const name of MODELS) assert.ok(declaredIndexes(require(`../models/${name}`)).length > 0, name);
  });
});
