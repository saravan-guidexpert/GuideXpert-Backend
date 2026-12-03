'use strict';

/**
 * Add UGC execution and budget indexes. Importing this file does not connect
 * and does not load .env. It refuses every remote URI. It does not drop indexes
 * and does not call syncIndexes().
 *
 *   UGC_INDEX_APPLY=1 node scripts/ensureUgcExecutionIndexes.js --database <name>
 */
const path = require('path');
const mongoose = require('mongoose');
const { assertCliAllowed } = require('./ensureUgcCreatorIndexes');

const INDEXES = [
  {
    collection: 'ugc_provider_executions',
    name: 'ugc_executions_idempotency',
    keys: { idempotencyKey: 1 },
    options: { unique: true },
  },
  {
    collection: 'ugc_provider_executions',
    name: 'ugc_executions_poll',
    keys: { status: 1, nextPollAt: 1 },
    options: {},
  },
  {
    collection: 'ugc_provider_executions',
    name: 'ugc_executions_lease',
    keys: { status: 1, leaseExpiresAt: 1 },
    options: {},
  },
  {
    collection: 'ugc_provider_executions',
    name: 'ugc_executions_provider_run',
    keys: { provider: 1, providerRunId: 1 },
    options: { unique: true, partialFilterExpression: { providerRunId: { $type: 'string' } } },
  },
  {
    collection: 'ugc_provider_executions',
    name: 'ugc_executions_account',
    keys: { accountId: 1, createdAt: -1 },
    options: {},
  },
  {
    collection: 'ugc_provider_executions',
    name: 'ugc_executions_active_operation',
    keys: { accountId: 1, operation: 1 },
    options: {
      unique: true,
      partialFilterExpression: {
        status: { $in: ['queued', 'submitting', 'submitted', 'running', 'ambiguous_submission', 'timed_out'] },
      },
    },
  },
  {
    collection: 'ugc_budget_days',
    name: 'ugc_budget_days_provider',
    keys: { dayKey: 1, provider: 1 },
    options: { unique: true },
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
  if (spec.name === 'ugc_executions_provider_run') {
    const actual = existing.partialFilterExpression;
    return Boolean(actual && actual.providerRunId && actual.providerRunId.$type === 'string');
  }
  if (spec.name === 'ugc_executions_active_operation') {
    const actual = existing.partialFilterExpression && existing.partialFilterExpression.status;
    const expected = spec.options.partialFilterExpression.status.$in;
    const found = actual && actual.$in ? actual.$in : [];
    return expected.every((status) => found.includes(status)) && found.length === expected.length;
  }
  if (spec.options.partialFilterExpression) return false;
  return !existing.partialFilterExpression;
}

async function ensureUgcExecutionIndexes(db) {
  const executions = db.collection('ugc_provider_executions');
  const existingExecutions = await db.listCollections({ name: 'ugc_provider_executions' }).toArray();
  if (existingExecutions.length > 0) {
    const duplicates = await executions.aggregate([
      { $group: { _id: '$idempotencyKey', count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
      { $limit: 1 },
    ]).toArray();
    if (duplicates.length > 0) {
      throw Object.assign(new Error('Refusing to index provider executions that contain duplicate idempotency keys.'), { code: 'duplicate_keys' });
    }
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
  const target = assertCliAllowed(process.env, process.argv.slice(2));
  await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false });
  try {
    if (mongoose.connection.db.databaseName !== target.database) {
      throw Object.assign(new Error('The connected database does not match --database.'), { code: 'database_mismatch' });
    }
    const result = await ensureUgcExecutionIndexes(mongoose.connection.db);
    if (result.created.length === 0) console.log('UGC execution indexes already match. No index was created or changed.');
    else console.log(`Created UGC indexes: ${result.created.join(', ')}.`);
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err && err.message ? err.message : 'UGC execution index setup failed.');
    process.exit(1);
  });
}

module.exports = {
  INDEXES,
  ensureUgcExecutionIndexes,
};
