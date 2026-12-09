'use strict';

/**
 * Proposed UGC performance indexes. docs/ugc/PERFORMANCE_AUDIT.md ("Index recommendations") gives the evidence for
 * each one: the query it serves, its plan before and after, and the measured effect.
 *
 * APPROVAL REQUIRED. By default this is a dry run: it connects, reads the existing index list and document counts,
 * and prints what it would create. It writes nothing. Creating the indexes takes --apply and UGC_INDEX_APPLY=1, and,
 * for a database that is not on this machine, UGC_INDEX_REMOTE_APPROVAL=<database name> as well, set only once the
 * change has been approved. It never drops or changes an existing index and never calls syncIndexes(). Importing this
 * file does not connect and does not load .env.
 *
 *   node scripts/ugcPerformanceIndexes.js --database <name>                                   # dry run
 *   UGC_INDEX_APPLY=1 node scripts/ugcPerformanceIndexes.js --database <name> --apply          # local database
 *   UGC_INDEX_APPLY=1 UGC_INDEX_REMOTE_APPROVAL=<name> \
 *     node scripts/ugcPerformanceIndexes.js --database <name> --apply                          # approved remote change
 */
const path = require('path');
const mongoose = require('mongoose');
const { isLocalUri } = require('../config/mongooseSafety');

const INDEXES = [
  {
    collection: 'ugc_content_classifications',
    name: 'ugc_content_classifications_genre_recent',
    keys: { primaryGenre: 1, classifiedAt: -1, _id: -1 },
    options: { partialFilterExpression: { active: true } },
    serves: 'Post detail, related content: newest 40 active classifications of the same primary genre '
      + '(services/ugc/analytics/index.js). Without it every active classification is examined and sorted.',
  },
  {
    collection: 'ugc_content',
    name: 'ugc_content_platform_observed',
    keys: { platform: 1, lastObservedAt: 1, _id: 1 },
    options: {},
    serves: 'Compliance summary and retention: YouTube videos in order of their last observation '
      + '(services/ugc/policy/retentionService.js, transactionalRetention.js). Without it every YouTube video is read and sorted.',
  },
];

function sameKeys(left, right) {
  const leftNames = Object.keys(left || {});
  const rightNames = Object.keys(right || {});
  return leftNames.length === rightNames.length
    && leftNames.every((name, index) => name === rightNames[index] && Number(left[name]) === Number(right[name]));
}

function samePartial(left, right) {
  return JSON.stringify(left || null) === JSON.stringify(right || null);
}

// What applying would do for each proposed index: create it, or nothing because it exists. An index of the same name
// with a different definition is a conflict, and applying refuses to run while there is one.
async function planIndexes(db) {
  const plan = [];
  for (const spec of INDEXES) {
    const exists = (await db.listCollections({ name: spec.collection }, { nameOnly: true }).toArray()).length > 0;
    const indexes = exists ? await db.collection(spec.collection).indexes() : [];
    const documents = exists ? await db.collection(spec.collection).estimatedDocumentCount() : 0;
    const sameName = indexes.find((index) => index.name === spec.name);
    const sameDefinition = indexes.find((index) => sameKeys(index.key, spec.keys)
      && samePartial(index.partialFilterExpression, spec.options.partialFilterExpression));
    let action = 'create';
    if (sameName) action = sameKeys(sameName.key, spec.keys) && samePartial(sameName.partialFilterExpression, spec.options.partialFilterExpression) ? 'present' : 'conflict';
    else if (sameDefinition) action = 'present';
    plan.push({ ...spec, action, documents, existingName: sameName?.name || sameDefinition?.name || null });
  }
  return plan;
}

async function applyIndexes(db, plan) {
  const conflicts = plan.filter((row) => row.action === 'conflict');
  if (conflicts.length) {
    throw Object.assign(new Error(`Refusing to apply: ${conflicts.map((row) => row.name).join(', ')} already exist with another definition.`), { code: 'index_mismatch' });
  }
  const created = [];
  for (const row of plan.filter((item) => item.action === 'create')) {
    await db.collection(row.collection).createIndex(row.keys, { name: row.name, ...row.options });
    created.push(row.name);
  }
  return { created };
}

function argument(argv, name) {
  const index = argv.indexOf(name);
  return index === -1 ? '' : String(argv[index + 1] || '').trim();
}

// Decides whether this run may write. Throws with the reason when it may not.
function assertApplyAllowed(env, { database, uri }) {
  if (env.UGC_INDEX_APPLY !== '1') {
    throw Object.assign(new Error('Refusing to create indexes until UGC_INDEX_APPLY=1 is set.'), { code: 'apply_not_confirmed' });
  }
  if (!isLocalUri(uri) && env.UGC_INDEX_REMOTE_APPROVAL !== database) {
    throw Object.assign(new Error('Refusing to create indexes on a remote database without UGC_INDEX_REMOTE_APPROVAL set to its name.'), { code: 'remote_not_approved' });
  }
}

function describe(plan) {
  return plan.map((row) => `${row.action.padEnd(8)} ${row.collection}.${row.name} ${JSON.stringify(row.keys)}`
    + `${row.options.partialFilterExpression ? ` partial ${JSON.stringify(row.options.partialFilterExpression)}` : ''}`
    + ` (${row.documents} documents${row.existingName && row.existingName !== row.name ? `, present as ${row.existingName}` : ''})\n         ${row.serves}`).join('\n');
}

async function main(argv = process.argv.slice(2), env = process.env) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const database = argument(argv, '--database');
  const apply = argv.includes('--apply');
  if (!database) throw Object.assign(new Error('--database <name> is required.'), { code: 'database_missing' });
  if (apply) assertApplyAllowed(env, { database, uri: env.MONGODB_URI });
  await mongoose.connect(env.MONGODB_URI, { autoIndex: false, dbName: database });
  try {
    const { db } = mongoose.connection;
    if (db.databaseName !== database) throw Object.assign(new Error('The connected database does not match --database.'), { code: 'database_mismatch' });
    const plan = await planIndexes(db);
    console.log(`${apply ? 'Applying' : 'Dry run (nothing is written)'} on ${database}:\n${describe(plan)}`);
    if (!apply) return;
    const { created } = await applyIndexes(db, plan);
    console.log(created.length ? `Created: ${created.join(', ')}.` : 'Every proposed index already exists. Nothing was created.');
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error && error.message ? error.message : 'UGC performance index setup failed.');
    process.exit(1);
  });
}

module.exports = { INDEXES, planIndexes, applyIndexes, assertApplyAllowed };
