'use strict';

const mongoose = require('mongoose');

/**
 * Read-only comparison of the indexes each UGC model declares with the indexes that exist in the database.
 * Declared unique indexes are what make admission, the one-classification-per-content lock and the daily
 * ledger race-safe, so a missing one is reported as a blocker, never silently created here.
 */

const MODELS = [
  'UgcRecurringClassificationPolicy',
  'UgcClassificationSpendEntry',
  'UgcClassificationUsagePeriod',
  'UgcBudgetDay',
  'UgcClassificationAttempt',
  'UgcContentClassification',
  'UgcMediaHandoff',
  'UgcMultimediaAuthorization',
  'UgcHistoricalUpgradeGrant',
  'UgcChargeRevision',
  'UgcProviderExecution',
  'UgcHistoricalCollection',
  'UgcOperatorGrant',
  'UgcContent',
  'UgcCreatorAccount',
];

function keyName(key) {
  return Object.entries(key).map(([field, direction]) => `${field}_${direction}`).join('_');
}

function normalize(name, key, options = {}) {
  return {
    name: name || options.name || keyName(key),
    key: Object.entries(key).map(([field, direction]) => [field, Number(direction)]),
    unique: options.unique === true,
    sparse: options.sparse === true,
    partialFilterExpression: options.partialFilterExpression ? JSON.stringify(options.partialFilterExpression) : null,
    expireAfterSeconds: options.expireAfterSeconds != null ? Number(options.expireAfterSeconds) : null,
  };
}

function declaredIndexes(model) {
  return model.schema.indexes().map(([key, options]) => normalize(options && options.name, key, options || {}));
}

function liveIndex(row) {
  return normalize(row.name, row.key, row);
}

const sameShape = (a, b) => JSON.stringify([a.key, a.unique, a.sparse, a.partialFilterExpression, a.expireAfterSeconds])
  === JSON.stringify([b.key, b.unique, b.sparse, b.partialFilterExpression, b.expireAfterSeconds]);

/** Pure comparison used by the script and the tests. */
function compareIndexes(declared, live) {
  const liveByName = new Map(live.map((row) => [row.name, row]));
  const missing = [];
  const different = [];
  for (const wanted of declared) {
    const found = liveByName.get(wanted.name);
    if (!found) {
      // The same definition under another name still enforces the rule, but createIndexes would conflict with it.
      const equivalent = live.find((row) => sameShape(row, wanted));
      if (equivalent) different.push({ name: wanted.name, issue: 'equivalent_index_has_another_name', liveName: equivalent.name, unique: wanted.unique });
      else missing.push({ name: wanted.name, key: wanted.key, unique: wanted.unique });
    } else if (!sameShape(found, wanted)) {
      different.push({ name: wanted.name, issue: 'definition_differs', expected: wanted, actual: found, unique: wanted.unique });
    }
  }
  return { missing, different, ok: missing.length === 0 && different.length === 0 };
}

async function verifyIndexes(options = {}) {
  const names = options.models || MODELS;
  const report = [];
  for (const modelName of names) {
    const model = mongoose.models[modelName] || require(`../../../models/${modelName}`);
    const declared = declaredIndexes(model);
    let live = [];
    let collectionExists = true;
    try {
      live = (await model.collection.indexes()).filter((row) => row.name !== '_id_').map(liveIndex);
    } catch (error) {
      if (error && (error.code === 26 || /ns does not exist|NamespaceNotFound/i.test(String(error.message)))) collectionExists = false;
      else throw error;
    }
    const comparison = compareIndexes(declared, live);
    report.push({
      model: modelName,
      collection: model.collection.collectionName,
      collectionExists,
      declared: declared.length,
      live: live.length,
      declaredUnique: declared.filter((row) => row.unique).map((row) => row.name),
      missing: comparison.missing,
      different: comparison.different,
      ok: comparison.ok,
    });
  }
  const missingUnique = report.flatMap((row) => row.missing.filter((index) => index.unique).map((index) => `${row.collection}.${index.name}`));
  return {
    ok: report.every((row) => row.ok),
    missingUniqueIndexes: missingUnique,
    models: report,
    writes: false,
    providerRequests: 0,
  };
}

module.exports = { MODELS, declaredIndexes, compareIndexes, verifyIndexes };
