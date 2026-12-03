'use strict';

/**
 * Add UGC synchronization and charge-revision indexes. Importing this file
 * does not connect and does not load .env. It refuses every remote URI.
 * It does not drop indexes and does not call syncIndexes().
 *
 *   UGC_INDEX_APPLY=1 node scripts/ensureUgcSyncIndexes.js --database <name>
 */
const path = require('path');
const mongoose = require('mongoose');
const { assertCliAllowed } = require('./ensureUgcCreatorIndexes');

const ACTIVE_SYNC_STATUSES = ['pending', 'processing', 'awaiting_provider', 'awaiting_ingestion'];

const INDEXES = [
  {
    collection: 'ugc_sync_policies',
    name: 'ugc_sync_policies_account',
    keys: { accountId: 1 },
    options: { unique: true },
  },
  {
    collection: 'ugc_sync_policies',
    name: 'ugc_sync_policies_due',
    keys: { enabled: 1, nextEligibleAt: 1 },
    options: {},
  },
  {
    collection: 'ugc_synchronizations',
    name: 'ugc_synchronizations_active',
    keys: { accountId: 1 },
    options: {
      unique: true,
      partialFilterExpression: { status: { $in: ACTIVE_SYNC_STATUSES } },
    },
  },
  {
    collection: 'ugc_synchronizations',
    name: 'ugc_synchronizations_history',
    keys: { accountId: 1, createdAt: -1 },
    options: {},
  },
  {
    collection: 'ugc_synchronizations',
    name: 'ugc_synchronizations_lease',
    keys: { status: 1, claimExpiresAt: 1 },
    options: {},
  },
  {
    collection: 'ugc_charge_revisions',
    name: 'ugc_charge_revisions_key',
    keys: { revisionKey: 1 },
    options: { unique: true },
  },
  {
    collection: 'ugc_charge_revisions',
    name: 'ugc_charge_revisions_recovery',
    keys: { executionId: 1, status: 1 },
    options: {},
  },
];

function sameKey(left, right) {
  const leftNames = Object.keys(left || {});
  const rightNames = Object.keys(right || {});
  if (leftNames.length !== rightNames.length) return false;
  return leftNames.every((name, index) => name === rightNames[index] && Number(left[name]) === Number(right[name]));
}

function sameSet(left, right) {
  const a = Array.isArray(left) ? left : [];
  const b = Array.isArray(right) ? right : [];
  return a.length === b.length && a.every((value) => b.includes(value));
}

function matchesSpec(existing, spec) {
  if (!existing || !sameKey(existing.key, spec.keys)) return false;
  const wantsUnique = spec.options.unique === true;
  if (wantsUnique !== (existing.unique === true)) return false;
  const expected = spec.options.partialFilterExpression;
  const actual = existing.partialFilterExpression;
  if (!expected) return !actual;
  const expectedStatuses = expected.status && expected.status.$in;
  const actualStatuses = actual && actual.status && actual.status.$in;
  return sameSet(actualStatuses, expectedStatuses);
}

async function ensureUgcSyncIndexes(db) {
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
  const target = assertCliAllowed(process.env, process.argv.slice(2));
  await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false });
  try {
    if (mongoose.connection.db.databaseName !== target.database) {
      throw Object.assign(new Error('The connected database does not match --database.'), { code: 'database_mismatch' });
    }
    const result = await ensureUgcSyncIndexes(mongoose.connection.db);
    if (result.created.length === 0) console.log('UGC synchronization indexes already match. No index was created or changed.');
    else console.log(`Created UGC indexes: ${result.created.join(', ')}.`);
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err && err.message ? err.message : 'UGC synchronization index setup failed.');
    process.exit(1);
  });
}

module.exports = {
  INDEXES,
  ensureUgcSyncIndexes,
};
