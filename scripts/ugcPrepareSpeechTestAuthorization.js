'use strict';

/**
 * Prepare the single-use speech-test authorization. Dry run unless --apply is passed.
 * It never activates the authorization, never binds a reel, and never calls a provider.
 *
 *   node scripts/ugcPrepareSpeechTestAuthorization.js
 *   node scripts/ugcPrepareSpeechTestAuthorization.js --apply
 *
 * Activation stays refused until the owner binds one nominated reel.
 */
const CODE = 'ugc-production-multimedia-3';

const PLAN = {
  code: CODE,
  status: 'prepared_inactive',
  reservationUsd: 0.0066,
  maxDurationSeconds: 60,
  maxFrames: 4,
  requiresContentBinding: true,
  boundContentId: null,
  historicalUpgrade: false,
  retiresLocalAuthorization: false,
  touchesConsumedCodes: ['ugc-production-multimedia-1', 'ugc-production-multimedia-2'],
  note: 'Inactive until a reel is bound and the owner activates this code explicitly. Recurring classification stays off.',
};

async function main() {
  const apply = process.argv.includes('--apply');
  if (!apply) {
    process.stdout.write(`${JSON.stringify({
      apply: false,
      wouldPrepare: PLAN,
      activated: false,
      providerRequests: 0,
    }, null, 2)}\n`);
    return;
  }
  const path = require('path');
  const mongoose = require('mongoose');
  require('dotenv').config({ path: path.join(__dirname, '../.env') });
  const { connectValidationDb } = require('../services/ugc/validation/connectValidationDb');
  await connectValidationDb();
  const { prepareProductionMultimediaAuthorization } = require('../services/ugc/media/multimediaAuthorization');
  const prepared = await prepareProductionMultimediaAuthorization({
    code: CODE,
    retireLocal: false,
    reservationUsd: PLAN.reservationUsd,
    maxDurationSeconds: PLAN.maxDurationSeconds,
    maxFrames: PLAN.maxFrames,
    requiresContentBinding: true,
    preparedNote: 'Speech-test authorization prepared inactive. Bind one reel before activation.',
  });
  process.stdout.write(`${JSON.stringify({
    apply: true,
    ok: prepared.ok === true,
    code: prepared.code,
    created: prepared.created === true,
    status: prepared.authorization ? prepared.authorization.status : null,
    activated: false,
    bound: Boolean(prepared.authorization && prepared.authorization.boundContentId),
    reservationUsd: prepared.authorization ? prepared.authorization.reservationUsd : null,
    providerRequests: 0,
  }, null, 2)}\n`);
  await mongoose.disconnect();
  if (!prepared.ok || (prepared.authorization && prepared.authorization.status !== 'prepared_inactive')) process.exitCode = 1;
}

main().catch((error) => {
  process.stderr.write(`${JSON.stringify({ ok: false, code: 'speech_authorization_prepare_failed', message: String(error && error.message).slice(0, 200) })}\n`);
  process.exitCode = 1;
});
