'use strict';

/**
 * One-time Instagram synchronization command.
 * Without --execute it prints the plan and does not connect.
 * The execute path is for a later owner run. This preparation does not start it.
 */
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
require('../config/mongooseSafety');
const { createValidationTransport } = require('../services/ugc/validation/transport');
const { createInstagramAdapter } = require('../services/ugc/providers/instagram/adapter');
const { createExecutionEngine } = require('../services/ugc/execution/engine');
const { PHASE_6B5 } = require('../services/ugc/execution/syncAuthorization');
const { readApifyPreflight } = require('../services/ugc/execution/providerPreflight');
const { runAuthorizedSynchronization } = require('../services/ugc/sync/authorizedInstagram');
const UgcCreatorAccount = require('../models/UgcCreatorAccount');
const UgcProviderExecution = require('../models/UgcProviderExecution');
const UgcRetryAuthorization = require('../models/UgcRetryAuthorization');
const UgcSyncAuthorization = require('../models/UgcSyncAuthorization');
const { CLOSED_AUTHORIZATION_KEY } = require('../services/ugc/execution/instagramReconciliation');

const APPROVAL = 'phase-6b5-instagram-one-profile-latest-5';
const URI = 'mongodb://127.0.0.1:27018/ugc_validation';

function runCli(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const command = `node scripts/ugcInstagramAuthorizedSync.js --execute --approve ${APPROVAL}`;
  if (!args.includes('--execute')) {
    return {
      exitCode: 0,
      mode: 'plan',
      body: {
        ok: true,
        executed: false,
        providerRequests: 0,
        writesDatabase: false,
        command,
        scope: {
          handle: PHASE_6B5.handle,
          platformAccountId: PHASE_6B5.platformAccountId,
          profileCapUsd: PHASE_6B5.profileCapUsd,
          contentCapUsd: PHASE_6B5.contentCapUsd,
          combinedCapUsd: PHASE_6B5.newCapUsd,
          priorExposureRetainedUsd: PHASE_6B5.priorExposureUsd,
        },
      },
    };
  }
  const token = args[args.indexOf('--approve') + 1];
  if (token !== APPROVAL) {
    return {
      exitCode: 2,
      mode: 'refused',
      body: {
        ok: false,
        code: 'approval_required',
        executed: false,
        providerRequests: 0,
        writesDatabase: false,
      },
    };
  }
  return { exitCode: 0, mode: 'execute', body: { command } };
}

function pickApifyToken() {
  const text = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
  const match = text.match(/^APIFY_API_TOKEN=(.*)$/m);
  if (!match) return '';
  let value = match[1].trim();
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
  return value;
}

async function executeLive() {
  const token = pickApifyToken();
  const preflight = await readApifyPreflight(fetch, token);
  if (!preflight.ok) {
    process.stdout.write(`${JSON.stringify({ ok: false, code: 'preflight_failed', errors: preflight.errors, executed: false, providerRequests: 0, writesDatabase: false })}\n`);
    process.exit(2);
  }
  const actorResponse = await fetch('https://api.apify.com/v2/acts/instagram-data-api~instagram-scraper', {
    headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
  });
  const actorBody = await actorResponse.json();
  const pricing = actorBody && actorBody.data && Array.isArray(actorBody.data.pricingInfos) ? actorBody.data.pricingInfos : [];
  const currentPricing = pricing.slice().sort((left, right) => new Date(right.startedAt || 0) - new Date(left.startedAt || 0))[0];
  if (actorResponse.status !== 200 || !currentPricing || currentPricing.pricingModel !== 'PAY_PER_EVENT') {
    process.stdout.write(`${JSON.stringify({ ok: false, code: 'pricing_model_unsupported', executed: false, providerRequests: 0, writesDatabase: false })}\n`);
    process.exit(2);
  }
  await mongoose.connect(URI, { autoIndex: false, serverSelectionTimeoutMS: 5000 });
  if (mongoose.connection.host !== '127.0.0.1' || mongoose.connection.db.databaseName !== 'ugc_validation') {
    throw new Error('database_mismatch');
  }
  const existingAuthorization = await UgcSyncAuthorization.findOne({ authorizationKey: PHASE_6B5.authorizationKey }).lean();
  if (existingAuthorization) {
    process.stdout.write(`${JSON.stringify({ ok: false, code: 'authorization_already_present', executed: false, providerRequests: 0, writesDatabase: false })}\n`);
    await mongoose.disconnect();
    process.exit(2);
  }
  const retry = await UgcRetryAuthorization.findOne({ authorizationKey: CLOSED_AUTHORIZATION_KEY }).lean();
  const exposure = await UgcProviderExecution.find({ _id: { $in: PHASE_6B5.exposureExecutionIds } }).select('reservedUsd actualUsd chargeState budgetStatus providerRunId').lean();
  const exposureUsd = exposure.reduce((sum, row) => sum + Number(row.reservedUsd || 0), 0);
  const exposureIntact = retry && retry.status === 'closed'
    && exposure.length === 2
    && Math.abs(exposureUsd - 0.5) < 1e-9
    && exposure.every((row) => row.actualUsd == null && row.chargeState === 'unknown' && row.providerRunId == null && row.budgetStatus === 'unsettled');
  if (!exposureIntact) {
    process.stdout.write(`${JSON.stringify({ ok: false, code: 'historical_exposure_changed', executed: false, providerRequests: 0, writesDatabase: false })}\n`);
    await mongoose.disconnect();
    process.exit(2);
  }
  const account = await UgcCreatorAccount.findById(PHASE_6B5.accountId).lean();
  if (!account || account.platformAccountId !== PHASE_6B5.platformAccountId) throw new Error('account_mismatch');
  const transport = createValidationTransport({
    authorization: { ok: true, live: true },
    env: { APIFY_API_TOKEN: token, YOUTUBE_API_KEY: 'not-sent' },
    fetchImpl: async (url, init) => {
      if (String(url).includes('/youtube/')) throw new Error('youtube_not_authorized');
      return fetch(url, init);
    },
  });
  const engine = createExecutionEngine({
    dailyLimitUsd: PHASE_6B5.newCapUsd,
    dailyQuotaUnits: 1,
    invocationBudgetMs: 150000,
    instagram: createInstagramAdapter({ request: transport.instagramRequest }),
    redactSecrets: [token],
    pollIntervalMs: 3000,
  });
  const result = await runAuthorizedSynchronization({
    engine,
    preflight: preflight.snapshot,
    actorId: account.createdBy,
    enablePolicy: true,
    dayKey: new Date().toISOString().slice(0, 10),
    now: () => new Date(),
    invocationBudgetMs: 150000,
    rereadPreflight: () => readApifyPreflight(fetch, token),
  });
  process.stdout.write(`${JSON.stringify({
    ok: result.ok,
    status: result.status,
    code: result.code,
    executed: result.executed,
    historicalExposureRetained: true,
  })}\n`);
  await mongoose.disconnect();
  process.exit(result.ok ? 0 : 2);
}

if (require.main === module) {
  const decision = runCli(process.argv.slice(2));
  if (decision.mode !== 'execute') {
    process.stdout.write(`${JSON.stringify(decision.body)}\n`);
    process.exit(decision.exitCode);
  }
  executeLive().catch(async () => {
    process.stdout.write(`${JSON.stringify({ ok: false, code: 'live_execution_failed', executed: false })}\n`);
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
    process.exit(2);
  });
}

module.exports = { APPROVAL, runCli };
