'use strict';

/**
 * Prepares (inactive) the single-use v3 grant and its paired financial authorization.
 * Dry run unless --apply is passed. Never activates, never calls a provider.
 */

const path = require('path');
const mongoose = require('mongoose');

async function main() {
  require('dotenv').config({ path: path.join(__dirname, '../.env') });
  process.env.UGC_VALIDATION_DATABASE = 'ugc_validation';
  process.env.UGC_SCOPED_VALIDATION_DB = 'true';
  const { connectValidationDb } = require('../services/ugc/validation/connectValidationDb');
  await connectValidationDb();
  const apply = process.argv.includes('--apply');
  const upgrade = require('../services/ugc/classification/historicalMultimediaUpgrade');
  const UgcMultimediaAuthorization = require('../models/UgcMultimediaAuthorization');
  const before = await upgrade.readHistoricalUpgradeStatus();
  if (!apply) {
    console.log(JSON.stringify({ apply: false, wouldPrepare: { grantCode: upgrade.GRANT_CODE, authorizationCode: upgrade.AUTHORIZATION_CODE, reservationUsd: upgrade.RESERVATION_USD }, before }, null, 2));
    return;
  }
  // Production forces autoIndex off for remote clusters, so the unique code indexes that make grant and
  // authorization creation race-safe must be created explicitly. Additive only; nothing is dropped.
  const UgcHistoricalUpgradeGrant = require('../models/UgcHistoricalUpgradeGrant');
  await UgcMultimediaAuthorization.createIndexes();
  await UgcHistoricalUpgradeGrant.createIndexes();
  const result = await upgrade.prepareHistoricalUpgrade({ env: process.env });
  const after = await upgrade.readHistoricalUpgradeStatus();
  const auth = await UgcMultimediaAuthorization.findOne({ code: upgrade.AUTHORIZATION_CODE }).lean();
  console.log(JSON.stringify({
    apply: true,
    ok: result.ok,
    code: result.code,
    grantCreated: result.grantCreated,
    authorizationCreated: result.authorizationCreated,
    after,
    authorizationAudit: auth ? auth.audit.map((entry) => entry.action) : null,
    activated: false,
    providerRequests: 0,
    indexes: {
      authorizations: (await UgcMultimediaAuthorization.collection.indexes()).map((i) => i.name),
      grants: (await UgcHistoricalUpgradeGrant.collection.indexes()).map((i) => i.name),
    },
  }, null, 2));
}

main()
  .catch((error) => {
    console.error(JSON.stringify({ ok: false, code: error && error.code ? error.code : 'prepare_failed', message: String(error && error.message).slice(0, 200) }));
    process.exitCode = 1;
  })
  .finally(async () => {
    try { await mongoose.disconnect(); } catch { /* ignore */ }
  });
