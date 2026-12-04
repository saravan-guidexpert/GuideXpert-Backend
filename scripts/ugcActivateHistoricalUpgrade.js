'use strict';

/**
 * OWNER-ONLY activation of the single-use v3 grant and its financial authorization.
 * Requires --approve-single-use-v3. Executes nothing: it only moves both records out of
 * prepared_inactive. The upgrade still has to be queued by an authorized administrator and
 * is run by the Vercel dispatcher.
 */

const path = require('path');
const mongoose = require('mongoose');

async function main() {
  if (!process.argv.includes('--approve-single-use-v3')) {
    console.error(JSON.stringify({ ok: false, code: 'explicit_owner_approval_required', providerRequests: 0 }));
    process.exitCode = 2;
    return;
  }
  require('dotenv').config({ path: path.join(__dirname, '../.env') });
  process.env.UGC_VALIDATION_DATABASE = 'ugc_validation';
  process.env.UGC_SCOPED_VALIDATION_DB = 'true';
  const { connectValidationDb } = require('../services/ugc/validation/connectValidationDb');
  await connectValidationDb();
  const upgrade = require('../services/ugc/classification/historicalMultimediaUpgrade');
  const result = await upgrade.authorizeHistoricalUpgrade({ explicitOwnerApproval: true });
  console.log(JSON.stringify({ ok: result.ok, code: result.code, status: await upgrade.readHistoricalUpgradeStatus(), providerRequests: 0 }, null, 2));
}

main()
  .catch((error) => {
    console.error(JSON.stringify({ ok: false, code: error && error.code ? error.code : 'activation_failed', message: String(error && error.message).slice(0, 200) }));
    process.exitCode = 1;
  })
  .finally(async () => {
    try { await mongoose.disconnect(); } catch { /* ignore */ }
  });
