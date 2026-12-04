'use strict';

/**
 * Read-only: compares the indexes the UGC models declare with the indexes that exist in the database and
 * reports anything missing or different. It never creates, drops or changes an index and calls no provider.
 *
 *   node scripts/ugcVerifyRecurringIndexes.js
 *
 * Missing indexes are created by `node scripts/ugcPrepareRecurringClassification.js --apply`.
 */
const { run } = require('./_ugcScriptBoot');

run(async () => {
  const { verifyIndexes } = require('../services/ugc/operations/indexVerification');
  const result = await verifyIndexes();
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 2;
});
