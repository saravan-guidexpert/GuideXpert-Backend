'use strict';

/**
 * Read-only readiness report: upgrade state, historical financial reconciliation, media availability.
 * No OpenAI request, no Actor run, no writes. Pass --no-probe to skip the 1 KiB media range request.
 */

const path = require('path');
const mongoose = require('mongoose');

async function main() {
  require('dotenv').config({ path: path.join(__dirname, '../.env') });
  process.env.UGC_VALIDATION_DATABASE = 'ugc_validation';
  process.env.UGC_SCOPED_VALIDATION_DB = 'true';
  const { connectValidationDb } = require('../services/ugc/validation/connectValidationDb');
  await connectValidationDb();
  const upgrade = require('../services/ugc/classification/historicalMultimediaUpgrade');
  const readiness = require('../services/ugc/classification/historicalReadiness');
  const report = {
    upgrade: await upgrade.readHistoricalUpgradeStatus(),
    versions: await readiness.activeClassificationSummary(),
    financials: await readiness.verifyHistoricalFinancials(),
    media: await readiness.checkHistoricalMediaAvailability({ probe: !process.argv.includes('--no-probe') }),
    openaiRequests: 0,
    apifyActorRuns: 0,
    writes: 0,
  };
  console.log(JSON.stringify(report, null, 2));
}

main()
  .catch((error) => {
    console.error(JSON.stringify({ ok: false, code: error && error.code ? error.code : 'readiness_failed', message: String(error && error.message).slice(0, 200) }));
    process.exitCode = 1;
  })
  .finally(async () => {
    try { await mongoose.disconnect(); } catch { /* ignore */ }
  });
