'use strict';

/**
 * Prepare (inactive) production-bound single-use multimedia authorization at $0.0071.
 * Retires the local-only ugc-first-multimodal-reel-1 gate so both cannot execute.
 * Does NOT activate spend — owner must call activate with explicitOwnerApproval.
 */

const path = require('path');
const mongoose = require('mongoose');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

async function main() {
  const { connectValidationDb } = require('../services/ugc/validation/connectValidationDb');
  await connectValidationDb();
  const {
    prepareProductionMultimediaAuthorization,
    readMultimediaAuthorizationStatus,
    PRODUCTION_CODE,
    RESERVATION_USD,
  } = require('../services/ugc/media/multimediaAuthorization');

  const prepared = await prepareProductionMultimediaAuthorization({ retireLocal: true });
  const status = await readMultimediaAuthorizationStatus();
  const result = {
    ok: prepared.ok === true,
    code: prepared.code,
    productionCode: PRODUCTION_CODE,
    reservationUsd: RESERVATION_USD,
    activated: false,
    executable: status.executable === true,
    status: status.status,
    localRetired: prepared.localRetired === true,
    message: 'Authorization prepared_inactive. Do not activate without explicit owner approval.',
    at: new Date().toISOString(),
  };
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  await mongoose.disconnect();
  if (!result.ok) process.exitCode = 1;
}

main().catch(async (error) => {
  process.stdout.write(`${JSON.stringify({ ok: false, code: 'prepare_failed', message: error.message }, null, 2)}\n`);
  try { await mongoose.disconnect(); } catch { /* ignore */ }
  process.exitCode = 1;
});
