'use strict';

/**
 * Add UGC classification indexes. Importing this file does not connect and
 * does not load .env. It refuses every remote URI and the persistent
 * ugc_validation database. It does not drop indexes and does not call syncIndexes().
 *
 *   UGC_INDEX_APPLY=1 node scripts/ensureUgcClassificationIndexes.js --database <name>
 */
const path = require('path');
const mongoose = require('mongoose');
const { assertCliAllowed } = require('./ensureUgcCreatorIndexes');

const INDEXES = [
  {
    collection: 'ugc_classification_attempts',
    name: 'ugc_classification_attempts_content',
    keys: { contentId: 1 },
    options: { unique: true },
  },
  {
    collection: 'ugc_classification_attempts',
    name: 'ugc_classification_attempts_key',
    keys: { idempotencyKey: 1 },
    options: { unique: true },
  },
  {
    collection: 'ugc_classification_attempts',
    name: 'ugc_classification_attempts_pending',
    keys: { status: 1, createdAt: 1 },
    options: { partialFilterExpression: { status: 'pending' } },
  },
  {
    collection: 'ugc_classification_attempts',
    name: 'ugc_classification_attempts_lease',
    keys: { status: 1, leaseExpiresAt: 1 },
    options: { partialFilterExpression: { status: 'processing' } },
  },
  {
    collection: 'ugc_content_classifications',
    name: 'ugc_content_classifications_config',
    keys: { contentId: 1, evidenceFingerprint: 1, taxonomyVersion: 1, promptVersion: 1, modelId: 1 },
    options: { unique: true },
  },
  {
    collection: 'ugc_content_classifications',
    name: 'ugc_content_classifications_active',
    keys: { contentId: 1 },
    options: { unique: true, partialFilterExpression: { active: true } },
  },
  {
    collection: 'ugc_content_classifications',
    name: 'ugc_content_classifications_history',
    keys: { contentId: 1, version: -1 },
    options: {},
  },
  {
    collection: 'ugc_content_classifications',
    name: 'ugc_content_classifications_review',
    keys: { reviewStatus: 1, active: 1 },
    options: {},
  },
];

function sameKey(left, right) {
  const leftNames = Object.keys(left || {});
  const rightNames = Object.keys(right || {});
  if (leftNames.length !== rightNames.length) return false;
  return leftNames.every((name, index) => name === rightNames[index] && Number(left[name]) === Number(right[name]));
}

function matchesSpec(existing, spec) {
  if (!existing || !sameKey(existing.key, spec.keys)) return false;
  if ((spec.options.unique === true) !== (existing.unique === true)) return false;
  return JSON.stringify(existing.partialFilterExpression || null) === JSON.stringify(spec.options.partialFilterExpression || null);
}

function assertClassificationTarget(env, argv) {
  const target = assertCliAllowed(env, argv);
  if (target.database === 'ugc_validation') {
    throw Object.assign(new Error('Refusing to index the persistent ugc_validation database.'), { code: 'validation_database_refused' });
  }
  return target;
}

async function ensureUgcClassificationIndexes(db) {
  if (!db || db.databaseName === 'ugc_validation') {
    throw Object.assign(new Error('Refusing to index the persistent ugc_validation database.'), { code: 'validation_database_refused' });
  }
  const created = [];
  for (const spec of INDEXES) {
    const found = await db.listCollections({ name: spec.collection }).toArray();
    if (found.length === 0) await db.createCollection(spec.collection);
    const indexes = await db.collection(spec.collection).indexes();
    const sameName = indexes.find((index) => index.name === spec.name);
    if (sameName) {
      if (!matchesSpec(sameName, spec)) {
        throw Object.assign(new Error(`Refusing to change existing index ${spec.name}.`), { code: 'index_mismatch' });
      }
      continue;
    }
    await db.collection(spec.collection).createIndex(spec.keys, { name: spec.name, ...spec.options });
    created.push(spec.name);
  }
  return { created };
}

async function main() {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const target = assertClassificationTarget(process.env, process.argv.slice(2));
  await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false });
  try {
    if (mongoose.connection.db.databaseName !== target.database) {
      throw Object.assign(new Error('The connected database does not match --database.'), { code: 'database_mismatch' });
    }
    const result = await ensureUgcClassificationIndexes(mongoose.connection.db);
    if (result.created.length === 0) console.log('UGC classification indexes already match. No index was created or changed.');
    else console.log(`Created UGC indexes: ${result.created.join(', ')}.`);
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err && err.message ? err.message : 'UGC classification index setup failed.');
    process.exit(1);
  });
}

module.exports = {
  INDEXES,
  assertClassificationTarget,
  ensureUgcClassificationIndexes,
};
