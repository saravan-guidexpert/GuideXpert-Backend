'use strict';

/**
 * RETIRED. The local ugc-first-multimodal-reel-1 gate is superseded by
 * production-bound ugc-production-multimedia-1 (prepared_inactive until owner activation).
 * This script refuses execution so both authorizations cannot run independently.
 */

const fs = require('fs');
const path = require('path');

const AUTH_PATH = path.join(__dirname, '../.ugc-validation/proposed-multimodal-authorization.json');
const RESULT_PATH = path.join(__dirname, '../.ugc-validation/first-multimodal-reel-1-result.json');

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function main() {
  const {
    retireLocalAuthorizationFile,
    PRODUCTION_CODE,
    LOCAL_CODE,
  } = require('../services/ugc/media/multimediaAuthorization');
  const retired = retireLocalAuthorizationFile();
  const result = {
    ok: false,
    code: 'local_multimedia_authorization_retired',
    spentUsd: 0,
    providerRequests: 0,
    localCode: LOCAL_CODE,
    supersededBy: PRODUCTION_CODE,
    message: 'Local once-script authorization is retired. Use the production-bound Mongo authorization (prepared_inactive until explicit owner activation).',
    nextAction: 'Deploy, ensure ugc-production-multimedia-1 is prepared_inactive, then activate only with explicit owner approval.',
    localStatus: retired.status,
    at: new Date().toISOString(),
  };
  writeJson(RESULT_PATH, result);
  writeJson(AUTH_PATH, retired);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = 2;
}

main();
