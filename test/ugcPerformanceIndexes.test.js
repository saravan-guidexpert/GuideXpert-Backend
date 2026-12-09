'use strict';

// The proposed performance indexes (scripts/ugcPerformanceIndexes.js) are approval-gated: a dry run writes nothing,
// applying needs explicit flags, a remote database needs its name as the approval. Once created they must be chosen
// by the queries they serve and must not change any answer.

process.env.UGC_ENABLED = 'true';

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');
const UgcContentClassification = require('../models/UgcContentClassification');
const UgcContent = require('../models/UgcContent');
const { INDEXES, planIndexes, applyIndexes, assertApplyAllowed } = require('../scripts/ugcPerformanceIndexes');
const { seedIrregularLibrary } = require('./helpers/ugcIrregularLibrary');
const { readContentAnalytics } = require('../services/ugc/analytics');
const { readComplianceStatus } = require('../services/ugc/policy/compliance');

function planOf(explain) {
  const stages = [];
  const indexes = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.stage) stages.push(node.stage);
    if (node.indexName) indexes.push(node.indexName);
    for (const value of Object.values(node)) if (value && typeof value === 'object') visit(value);
  };
  visit(explain.queryPlanner?.winningPlan);
  return { stages, indexes, keysExamined: explain.executionStats?.totalKeysExamined };
}

describe('approval-gated performance indexes', { timeout: 300000 }, () => {
  let mongo;
  let library;
  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_performance_indexes' });
    library = await seedIrregularLibrary(mongoose.connection.db, { seed: 31, posts: 400 });
    for (const model of [UgcContentClassification, UgcContent]) await model.init();
  });
  after(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  test('applying needs explicit confirmation, and a remote database its own name as approval', () => {
    const local = 'mongodb://127.0.0.1:27017/ugc';
    const remote = 'mongodb+srv://cluster0.example.mongodb.net/guidexpert';
    assert.throws(() => assertApplyAllowed({}, { database: 'ugc', uri: local }), { code: 'apply_not_confirmed' });
    assert.doesNotThrow(() => assertApplyAllowed({ UGC_INDEX_APPLY: '1' }, { database: 'ugc', uri: local }));
    assert.throws(() => assertApplyAllowed({ UGC_INDEX_APPLY: '1' }, { database: 'guidexpert', uri: remote }), { code: 'remote_not_approved' });
    assert.throws(() => assertApplyAllowed({ UGC_INDEX_APPLY: '1', UGC_INDEX_REMOTE_APPROVAL: 'other' }, { database: 'guidexpert', uri: remote }), { code: 'remote_not_approved' });
    assert.doesNotThrow(() => assertApplyAllowed({ UGC_INDEX_APPLY: '1', UGC_INDEX_REMOTE_APPROVAL: 'guidexpert' }, { database: 'guidexpert', uri: remote }));
  });

  test('a plan reads only, the indexes do not change answers, and the queries choose them', async () => {
    const { db } = mongoose.connection;
    const names = async () => Object.fromEntries(await Promise.all(INDEXES.map(async (spec) => [spec.collection, (await db.collection(spec.collection).indexes()).map((index) => index.name).sort()])));
    const beforeNames = await names();
    const plan = await planIndexes(db);
    assert.deepEqual(plan.map((row) => row.action), INDEXES.map(() => 'create'));
    assert.deepEqual(await names(), beforeNames, 'a dry run must not create anything');

    const now = () => library.now;
    const classified = await UgcContentClassification.find({ active: true, primaryGenre: { $ne: null } }).select('contentId').limit(12).lean();
    assert.ok(classified.length >= 5);
    const details = async () => Promise.all(classified.map((row) => readContentAnalytics({ contentId: String(row.contentId), now })));
    const withoutIndexes = { details: await details(), compliance: await readComplianceStatus({ now: library.now }) };

    const { created } = await applyIndexes(db, plan);
    assert.deepEqual(created, INDEXES.map((spec) => spec.name));
    assert.deepEqual((await planIndexes(db)).map((row) => row.action), INDEXES.map(() => 'present'));
    assert.deepEqual((await applyIndexes(db, await planIndexes(db))).created, []);

    assert.deepEqual(await details(), withoutIndexes.details);
    assert.deepEqual(await readComplianceStatus({ now: library.now }), withoutIndexes.compliance);

    const genre = (await UgcContentClassification.findOne({ active: true, primaryGenre: { $ne: null } }).lean()).primaryGenre;
    const related = planOf(await UgcContentClassification.find({ active: true, contentId: { $ne: new mongoose.Types.ObjectId() }, primaryGenre: genre })
      .sort({ classifiedAt: -1, _id: -1 }).limit(40).explain('executionStats'));
    assert.ok(related.indexes.includes('ugc_content_classifications_genre_recent'), JSON.stringify(related));
    assert.ok(!related.stages.includes('SORT'), JSON.stringify(related));
    const expired = planOf(await UgcContent.find({ platform: 'youtube' }).sort({ lastObservedAt: 1, _id: 1 }).limit(100).explain('executionStats'));
    assert.ok(expired.indexes.includes('ugc_content_platform_observed'), JSON.stringify(expired));
    assert.ok(!expired.stages.includes('SORT'), JSON.stringify(expired));
  });

  test('an index of the same name with another definition stops applying', async () => {
    const { db } = mongoose.connection;
    const [spec] = INDEXES;
    await db.collection(spec.collection).dropIndex(spec.name);
    await db.collection(spec.collection).createIndex({ primaryGenre: 1 }, { name: spec.name });
    const plan = await planIndexes(db);
    assert.equal(plan[0].action, 'conflict');
    await assert.rejects(applyIndexes(db, plan), { code: 'index_mismatch' });
  });
});
