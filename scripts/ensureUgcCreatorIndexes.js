'use strict';

/**
 * Add UGC creator indexes. This command does not drop indexes and does not
 * call syncIndexes(). Importing this file does not connect and does not load .env.
 *
 * It refuses every remote URI, including when UGC_INDEX_APPLY=1 is set.
 * Run it only against an approved isolated database:
 *
 *   UGC_INDEX_APPLY=1 node scripts/ensureUgcCreatorIndexes.js --database <name>
 */
const path = require('path');
const mongoose = require('mongoose');
const { isLocalUri } = require('../config/mongooseSafety');

const VERIFIED_PARTIAL = {
  identityStatus: 'verified',
  platformAccountId: { $type: 'string' },
};

const INDEXES = [
  {
    collection: 'ugc_creators',
    name: 'ugc_creators_status_name',
    keys: { status: 1, displayName: 1, _id: 1 },
    options: {},
  },
  {
    collection: 'ugc_creator_accounts',
    name: 'ugc_accounts_creator',
    keys: { creatorId: 1, status: 1, platform: 1 },
    options: {},
  },
  {
    collection: 'ugc_creator_accounts',
    name: 'ugc_accounts_platform_normalized_key',
    keys: { platform: 1, normalizedAccountKey: 1 },
    options: { unique: true },
  },
  {
    collection: 'ugc_creator_accounts',
    name: 'ugc_accounts_platform_verified_id',
    keys: { platform: 1, platformAccountId: 1 },
    options: { unique: true, partialFilterExpression: VERIFIED_PARTIAL },
  },
];

function databaseNameFromUri(uri) {
  const value = String(uri || '').trim();
  const match = value.match(/^mongodb(?:\+srv)?:\/\/[^/]+\/([^/?]+)/i);
  return match ? decodeURIComponent(match[1]) : '';
}

function databaseArgument(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const index = args.indexOf('--database');
  if (index === -1) return '';
  return String(args[index + 1] || '').trim();
}

function assertCliAllowed(env, argv) {
  if (!env || env.UGC_INDEX_APPLY !== '1') {
    throw Object.assign(
      new Error('Refusing to run until UGC_INDEX_APPLY=1 is set.'),
      { code: 'apply_not_confirmed' }
    );
  }
  if (!isLocalUri(env.MONGODB_URI)) {
    throw Object.assign(
      new Error('Refusing to create UGC indexes on a remote database.'),
      { code: 'remote_refused' }
    );
  }
  const database = databaseArgument(argv);
  const uriDatabase = databaseNameFromUri(env.MONGODB_URI);
  if (!database || !uriDatabase || database !== uriDatabase) {
    throw Object.assign(
      new Error('The --database argument must equal the database name in MONGODB_URI.'),
      { code: 'database_mismatch' }
    );
  }
  return { database };
}

function sameKey(left, right) {
  const leftNames = Object.keys(left || {});
  const rightNames = Object.keys(right || {});
  if (leftNames.length !== rightNames.length) return false;
  return leftNames.every((name, index) => name === rightNames[index] && Number(left[name]) === Number(right[name]));
}

function samePartial(actual) {
  if (!actual) return false;
  return actual.identityStatus === 'verified'
    && actual.platformAccountId
    && actual.platformAccountId.$type === 'string'
    && Object.keys(actual).length === 2
    && Object.keys(actual.platformAccountId).length === 1;
}

function matchesSpec(existing, spec) {
  if (!existing || !sameKey(existing.key, spec.keys)) return false;
  const wantsUnique = spec.options.unique === true;
  if (wantsUnique !== (existing.unique === true)) return false;
  if (spec.options.partialFilterExpression) return samePartial(existing.partialFilterExpression);
  return !existing.partialFilterExpression;
}

async function collectionIndexes(db, name) {
  const found = await db.listCollections({ name }).toArray();
  if (found.length === 0) return [];
  return db.collection(name).indexes();
}

async function assertNoDuplicateKeys(db) {
  const found = await db.listCollections({ name: 'ugc_creator_accounts' }).toArray();
  if (found.length === 0) return;
  const collection = db.collection('ugc_creator_accounts');
  const normalized = await collection.aggregate([
    { $group: { _id: { platform: '$platform', normalizedAccountKey: '$normalizedAccountKey' }, count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $limit: 1 },
  ]).toArray();
  if (normalized.length > 0) {
    throw Object.assign(
      new Error('Refusing to create UGC indexes because a platform account key is duplicated.'),
      { code: 'duplicate_accounts' }
    );
  }
  const verified = await collection.aggregate([
    { $match: { identityStatus: 'verified', platformAccountId: { $type: 'string' } } },
    { $group: { _id: { platform: '$platform', platformAccountId: '$platformAccountId' }, count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $limit: 1 },
  ]).toArray();
  if (verified.length > 0) {
    throw Object.assign(
      new Error('Refusing to create UGC indexes because a verified platform id is duplicated.'),
      { code: 'duplicate_accounts' }
    );
  }
}

async function ensureUgcCreatorIndexes(db) {
  await assertNoDuplicateKeys(db);
  const created = [];
  for (const spec of INDEXES) {
    const indexes = await collectionIndexes(db, spec.collection);
    const sameName = indexes.find((index) => index.name === spec.name);
    if (sameName) {
      if (!matchesSpec(sameName, spec)) {
        throw Object.assign(
          new Error(`Refusing to change existing index ${spec.name}.`),
          { code: 'index_mismatch' }
        );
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
      throw Object.assign(
        new Error('The connected database does not match --database.'),
        { code: 'database_mismatch' }
      );
    }
    const result = await ensureUgcCreatorIndexes(mongoose.connection.db);
    if (result.created.length === 0) {
      console.log('UGC creator indexes already match. No index was created or changed.');
    } else {
      console.log(`Created UGC indexes: ${result.created.join(', ')}.`);
    }
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err && err.message ? err.message : 'UGC index setup failed.');
    process.exit(1);
  });
}

module.exports = {
  INDEXES,
  assertCliAllowed,
  ensureUgcCreatorIndexes,
};
