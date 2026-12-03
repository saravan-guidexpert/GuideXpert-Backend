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
const { classifyPendingSynchronizations, dispatchDurableOperations } = require('../services/ugc/sync/dispatcher');
const { evaluateOperationBinding } = require('../services/ugc/execution/operationBinding');
const { readApifyPreflight } = require('../services/ugc/execution/providerPreflight');
const { ACTIVE_SYNC_STATUSES } = require('../models/UgcSynchronization');

const { connectValidationDb } = require('../services/ugc/validation/connectValidationDb');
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

async function submissionPreflight(token) {
  const preflight = await readApifyPreflight(fetch, token);
  if (!preflight || preflight.ok !== true || !preflight.snapshot) return preflight;
  const actorResponse = await fetch('https://api.apify.com/v2/acts/instagram-data-api~instagram-scraper', {
    headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
  });
  const actorBody = await actorResponse.json().catch(() => null);
  const pricing = actorBody && actorBody.data && Array.isArray(actorBody.data.pricingInfos) ? actorBody.data.pricingInfos : [];
  const current = pricing.slice().sort((left, right) => new Date(right.startedAt || 0) - new Date(left.startedAt || 0))[0];
  if (actorResponse.status !== 200 || !current || current.pricingModel !== 'PAY_PER_EVENT') {
    return { ok: false, code: 'preflight_failed', errors: ['pricing_model_unsupported'], liveCall: true };
  }
  return {
    ...preflight,
    snapshot: { ...preflight.snapshot, pricingModel: 'PAY_PER_EVENT' },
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
  try {
    await connectValidationDb();
  } catch (err) {
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect().catch(() => {});
    return { ok: false, code: 'database_refused', dispatched: false, providerRequests: 0, writesDatabase: false };
  }
  const UgcSynchronization = require('../models/UgcSynchronization');
  const UgcOperationRequest = require('../models/UgcOperationRequest');
  const pending = await UgcSynchronization.find({
    status: { $in: ACTIVE_SYNC_STATUSES },
  }).select('_id accountId platform scope').lean();
  const selected = classifyPendingSynchronizations(pending, PHASE_6D.accountId);
  if (!selected.synchronization) {
    await mongoose.disconnect();
    return { ok: selected.ok === true, code: selected.code, dispatched: false, providerRequests: 0, writesDatabase: false };
  }
  const active = selected.synchronization;
  const request = await UgcOperationRequest.findOne({ synchronizationId: active._id }).select('operation').lean();
  if (!request || request.operation !== 'synchronize') {
    await mongoose.disconnect();
    return { ok: false, code: 'operation_mismatch', dispatched: false, providerRequests: 0, writesDatabase: false };
  }
  const binding = await evaluateOperationBinding({ synchronizationId: active._id, now: new Date() });
  if (!binding.ok) {
    await mongoose.disconnect();
    return { ok: false, code: binding.code, dispatched: false, providerRequests: 0, writesDatabase: false };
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
    synchronizationId: active._id,
    invocationBudgetMs: 20000,
    batchSize: 1,
    rereadPreflight: () => submissionPreflight(token),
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
