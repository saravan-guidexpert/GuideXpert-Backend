'use strict';

/**
 * Add UGC content and metric snapshot indexes. Importing this file does not
 * connect and does not load .env. It refuses every remote URI. It does not
 * drop indexes and does not call syncIndexes().
 *
 *   UGC_INDEX_APPLY=1 node scripts/ensureUgcContentIndexes.js --database <name>
 */
const path = require('path');
const mongoose = require('mongoose');
const { assertCliAllowed } = require('./ensureUgcCreatorIndexes');

const INDEXES = [
  {
    collection: 'ugc_content',
    name: 'ugc_content_platform_id',
    keys: { platform: 1, platformContentId: 1 },
    options: { unique: true },
  },
  {
    collection: 'ugc_content',
    name: 'ugc_content_owner',
    keys: { platform: 1, ownerPlatformAccountId: 1, publishedAt: -1 },
    options: {},
  },
  {
    collection: 'ugc_content',
    name: 'ugc_content_published',
    keys: { platform: 1, contentType: 1, publishedAt: -1 },
    options: {},
  },
  {
    collection: 'ugc_content_associations',
    name: 'ugc_content_association_account',
    keys: { accountId: 1, contentId: 1 },
    options: { unique: true },
  },
  {
    collection: 'ugc_content_associations',
    name: 'ugc_content_association_creator',
    keys: { creatorId: 1, publishedAt: -1, contentId: 1 },
    options: {},
  },
  {
    collection: 'ugc_content_associations',
    name: 'ugc_content_association_account_published',
    keys: { accountId: 1, publishedAt: -1 },
    options: {},
  },
  {
    collection: 'ugc_account_metric_snapshots',
    name: 'ugc_account_snapshots_execution',
    keys: { sourceExecutionId: 1, accountId: 1 },
    options: { unique: true },
  },
  {
    collection: 'ugc_account_metric_snapshots',
    name: 'ugc_account_snapshots_history',
    keys: { accountId: 1, observedAt: -1 },
    options: {},
  },
  {
    collection: 'ugc_content_metric_snapshots',
    name: 'ugc_content_snapshots_execution',
    keys: { sourceExecutionId: 1, contentId: 1 },
    options: { unique: true },
  },
  {
    collection: 'ugc_content_metric_snapshots',
    name: 'ugc_content_snapshots_history',
    keys: { contentId: 1, observedAt: -1 },
    options: {},
  },
  {
    collection: 'ugc_ingestions',
    name: 'ugc_ingestions_execution',
    keys: { executionId: 1 },
    options: { unique: true },
  },
  {
    collection: 'ugc_ingestions',
    name: 'ugc_ingestions_claim',
    keys: { status: 1, claimExpiresAt: 1 },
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
  const wantsUnique = spec.options.unique === true;
  if (wantsUnique !== (existing.unique === true)) return false;
  return !existing.partialFilterExpression && !spec.options.partialFilterExpression;
}

async function assertNoDuplicateIdentity(db) {
  const found = await db.listCollections({ name: 'ugc_content' }).toArray();
  if (found.length === 0) return;
  const duplicates = await db.collection('ugc_content').aggregate([
    { $group: { _id: { platform: '$platform', platformContentId: '$platformContentId' }, count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $limit: 1 },
  ]).toArray();
  if (duplicates.length > 0) {
    throw Object.assign(new Error('Refusing to index content that contains duplicate platform identities.'), { code: 'duplicate_keys' });
  }
}

async function ensureUgcContentIndexes(db) {
  await assertNoDuplicateIdentity(db);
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
    const result = await ensureUgcContentIndexes(mongoose.connection.db);
    if (result.created.length === 0) console.log('UGC content indexes already match. No index was created or changed.');
    else console.log(`Created UGC indexes: ${result.created.join(', ')}.`);
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err && err.message ? err.message : 'UGC content index setup failed.');
    process.exit(1);
  });
}

module.exports = {
  INDEXES,
  ensureUgcContentIndexes,
};
