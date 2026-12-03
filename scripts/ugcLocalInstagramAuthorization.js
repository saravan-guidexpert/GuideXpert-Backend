'use strict';

const { planLocalAuthorization, replacementAuthorizationInput } = require('../services/ugc/execution/localInstagramAuthorization');
const { connectValidationDb } = require('../services/ugc/validation/connectValidationDb');

function approved(argv) {
  return argv.includes('--issue') && argv.includes('--approve') && argv[argv.indexOf('--approve') + 1] === 'phase-6d-local-ui-replacement-01';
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
  try {
    await connectValidationDb();
  } catch (err) {
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect().catch(() => {});
    return { ok: false, code: 'database_refused', issued: false, writesDatabase: false, providerRequests: 0 };
  }
  const { issueBoundedAuthorization } = require('../services/ugc/execution/operationalAuthorization');
  const UgcSynchronization = require('../models/UgcSynchronization');
  const { ACTIVE_SYNC_STATUSES } = require('../models/UgcSynchronization');
  const active = await UgcSynchronization.countDocuments({
    accountId: replacementAuthorizationInput().accountId,
    status: { $in: ACTIVE_SYNC_STATUSES },
  });
  if (active !== 0) {
    await mongoose.disconnect();
    return { ok: false, code: 'duplicate_synchronization', issued: false, writesDatabase: false, providerRequests: 0 };
  }
  const issued = await issueBoundedAuthorization(replacementAuthorizationInput(), actor, new Date());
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
