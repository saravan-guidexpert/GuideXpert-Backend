'use strict';

/**
 * Creates the indexes of the historical collection job collection in the scoped UGC database.
 * It does not drop or change an index, makes no provider request, and prints no secret.
 *
 *   node scripts/ugcEnsureHistoricalIndexes.js            # report only
 *   node scripts/ugcEnsureHistoricalIndexes.js --apply    # create what is missing
 */
const { run } = require('./_ugcScriptBoot');

run(async () => {
  const UgcHistoricalCollection = require('../models/UgcHistoricalCollection');
  const apply = process.argv.includes('--apply');
  const declared = UgcHistoricalCollection.schema.indexes().map(([key, options]) => ({ name: options && options.name, key }));
  let live = [];
  try {
    live = await UgcHistoricalCollection.collection.indexes();
  } catch {
    live = [];
  }
  const liveNames = new Set(live.map((row) => row.name));
  const missing = declared.filter((row) => !liveNames.has(row.name)).map((row) => row.name);
  if (apply && missing.length > 0) {
    await UgcHistoricalCollection.createCollection().catch(() => null);
    await UgcHistoricalCollection.createIndexes();
  }
  const after = apply ? await UgcHistoricalCollection.collection.indexes() : live;
  const afterNames = new Set(after.map((row) => row.name));
  console.log(JSON.stringify({
    ok: true,
    applied: apply,
    declared: declared.map((row) => row.name),
    missing: declared.filter((row) => !afterNames.has(row.name)).map((row) => row.name),
    created: apply ? missing.filter((name) => afterNames.has(name)) : [],
  }));
});
