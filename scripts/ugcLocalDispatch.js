'use strict';

/**
 * Advances one already accepted local Instagram operation.
 * Without --dispatch it does not connect and does not call a provider.
 */
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
require('../config/mongooseSafety');
const { PHASE_6D } = require('../services/ugc/execution/localInstagramAuthorization');
const { dispatchDurableOperations } = require('../services/ugc/sync/dispatcher');
const { ACTIVE_SYNC_STATUSES } = require('../models/UgcSynchronization');

const URI = 'mongodb://127.0.0.1:27018/ugc_validation';
const APPROVAL = 'phase-6d-local-ui';

function approved(argv) {
  return argv.includes('--dispatch') && argv.includes('--approve') && argv[argv.indexOf('--approve') + 1] === APPROVAL;
}

function tokenFromEnvFile() {
  const text = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
  const match = text.match(/^APIFY_API_TOKEN=(.*)$/m);
  if (!match) return '';
  let value = match[1].trim();
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
  return value;
}

function plan() {
  return {
    ok: true,
    dispatched: false,
    providerRequests: 0,
    writesDatabase: false,
    command: `node scripts/ugcLocalDispatch.js --dispatch --approve ${APPROVAL}`,
  };
}

async function dispatchFromCommand(argv) {
  if (!approved(argv)) return plan();
  if (process.env.VERCEL || process.env.VERCEL_ENV || process.env.UGC_PROVIDER_EXECUTION_ENABLED === 'true') {
    return { ok: false, code: 'provider_execution_disabled', dispatched: false, providerRequests: 0, writesDatabase: false };
  }
  const token = tokenFromEnvFile();
  if (token.length < 8) {
    return { ok: false, code: 'preflight_failed', dispatched: false, providerRequests: 0, writesDatabase: false };
  }
  mongoose.set('autoIndex', false);
  await mongoose.connect(URI, { autoIndex: false, serverSelectionTimeoutMS: 5000 });
  if (mongoose.connection.host !== '127.0.0.1' || mongoose.connection.db.databaseName !== 'ugc_validation') {
    await mongoose.disconnect();
    return { ok: false, code: 'database_refused', dispatched: false, providerRequests: 0, writesDatabase: false };
  }
  const UgcSynchronization = require('../models/UgcSynchronization');
  const active = await UgcSynchronization.findOne({
    accountId: PHASE_6D.accountId,
    status: { $in: ACTIVE_SYNC_STATUSES },
  }).select('_id status').lean();
  if (!active) {
    await mongoose.disconnect();
    return { ok: true, code: 'nothing_pending', dispatched: false, providerRequests: 0, writesDatabase: false };
  }
  const { createValidationTransport } = require('../services/ugc/validation/transport');
  const { createInstagramAdapter } = require('../services/ugc/providers/instagram/adapter');
  const { createExecutionEngine } = require('../services/ugc/execution/engine');
  const transport = createValidationTransport({
    authorization: { ok: true, live: true },
    env: { APIFY_API_TOKEN: token, YOUTUBE_API_KEY: 'not-sent' },
    fetchImpl: async (url, init) => {
      if (String(url).includes('/youtube/') || String(url).includes('googleapis.com')) {
        throw new Error('youtube_not_authorized');
      }
      return fetch(url, init);
    },
  });
  const engine = createExecutionEngine({
    dailyLimitUsd: PHASE_6D.maxExposureUsd,
    dailyQuotaUnits: 2,
    invocationBudgetMs: 20000,
    pollIntervalMs: 3000,
    instagram: createInstagramAdapter({ request: transport.instagramRequest }),
    redactSecrets: [token],
  });
  const result = await dispatchDurableOperations({
    engine,
    actorId: null,
    invocationBudgetMs: 20000,
    batchSize: 1,
  });
  await mongoose.disconnect();
  return {
    ok: result.ok === true,
    dispatched: true,
    executed: result.executed === true,
    providerRequests: 0,
    writesDatabase: true,
    results: (result.results || []).map((row) => ({
      ok: row.ok === true,
      status: row.status || null,
      code: row.code || null,
    })),
  };
}

if (require.main === module) {
  dispatchFromCommand(process.argv.slice(2)).then((result) => {
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exit(result.ok ? 0 : 2);
  }).catch(() => {
    process.stdout.write(`${JSON.stringify({ ok: false, code: 'dispatch_failed', dispatched: false, providerRequests: 0 })}\n`);
    process.exit(2);
  });
}

module.exports = { plan };
