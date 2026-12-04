'use strict';

/**
 * Audited metadata reconciliation for the first live multimedia classification.
 * Dry run by default. Pass --apply to write. Makes no provider request.
 */

const path = require('path');
const mongoose = require('mongoose');

async function main() {
  require('dotenv').config({ path: path.join(__dirname, '../.env') });
  process.env.UGC_VALIDATION_DATABASE = 'ugc_validation';
  process.env.UGC_SCOPED_VALIDATION_DB = 'true';
  const { connectValidationDb } = require('../services/ugc/validation/connectValidationDb');
  await connectValidationDb();
  const { reconcileFailedMultimediaRecord } = require('../services/ugc/classification/historicalReconciliation');
  const apply = process.argv.includes('--apply');
  const result = await reconcileFailedMultimediaRecord({ apply });
  const view = JSON.parse(JSON.stringify(result, (key, value) => (key === 'after' ? undefined : value)));
  console.log(JSON.stringify({ apply, ...view }, null, 2));
}

main()
  .catch((error) => {
    console.error(JSON.stringify({ ok: false, code: error && error.code ? error.code : 'reconcile_failed', message: String(error && error.message).slice(0, 200) }));
    process.exitCode = 1;
  })
  .finally(async () => {
    try { await mongoose.disconnect(); } catch { /* ignore */ }
  });
