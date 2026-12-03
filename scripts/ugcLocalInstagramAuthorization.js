'use strict';

const { planLocalAuthorization, PHASE_6D } = require('../services/ugc/execution/localInstagramAuthorization');

const URI = 'mongodb://127.0.0.1:27018/ugc_validation';

function approved(argv) {
  return argv.includes('--issue') && argv.includes('--approve') && argv[argv.indexOf('--approve') + 1] === 'phase-6d-local-ui';
}

function actorId(argv) {
  const index = argv.indexOf('--actor');
  return index >= 0 ? argv[index + 1] : '';
}

function runCli(argv) {
  if (!approved(argv)) return planLocalAuthorization();
  return {
    ok: false,
    code: 'not_invoked',
    issued: false,
    writesDatabase: false,
    providerRequests: 0,
    message: 'Use the command entry point to issue the authorization. The plan function does not connect.',
  };
}

async function issueFromCommand(argv) {
  if (!approved(argv)) return planLocalAuthorization();
  const actor = actorId(argv);
  if (!/^[a-f0-9]{24}$/i.test(actor || '')) {
    return { ok: false, code: 'unauthorized', issued: false, writesDatabase: false, providerRequests: 0 };
  }
  const mongoose = require('mongoose');
  await mongoose.connect(URI, { autoIndex: false, serverSelectionTimeoutMS: 5000 });
  const database = mongoose.connection.db.databaseName;
  const host = mongoose.connection.host;
  if (host !== '127.0.0.1' || database !== 'ugc_validation') {
    await mongoose.disconnect();
    return { ok: false, code: 'database_refused', issued: false, writesDatabase: false, providerRequests: 0 };
  }
  const { issueOperationalAuthorization } = require('../services/ugc/execution/operationalAuthorization');
  const issued = await issueOperationalAuthorization({
    authorizationKey: PHASE_6D.authorizationKey,
    accountId: PHASE_6D.accountId,
    provider: PHASE_6D.provider,
    platform: PHASE_6D.platform,
    operations: PHASE_6D.operations,
    maxContentItems: PHASE_6D.maxContentItems,
    maxProfileExecutions: PHASE_6D.maxProfileExecutions,
    maxContentExecutions: PHASE_6D.maxContentExecutions,
    maxExposureUsd: PHASE_6D.maxExposureUsd,
    expiresAt: new Date(Date.now() + PHASE_6D.expiresInMs),
    scope: PHASE_6D.scope,
  }, actor, new Date());
  await mongoose.disconnect();
  return {
    ok: issued.ok === true,
    code: issued.code || null,
    issued: issued.ok === true,
    writesDatabase: issued.ok === true,
    providerRequests: 0,
  };
}

if (require.main === module) {
  issueFromCommand(process.argv.slice(2)).then((result) => {
    console.log(JSON.stringify(result));
    process.exit(result.ok ? 0 : 2);
  }).catch((err) => {
    console.log(JSON.stringify({ ok: false, code: 'local_authorization_failed', issued: false, providerRequests: 0 }));
    process.exit(2);
  });
}

module.exports = { runCli };
