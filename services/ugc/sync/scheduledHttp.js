'use strict';

const mongoose = require('mongoose');
const { dispatchDurableOperations } = require('./dispatcher');
const { connectionIdentity, decideScheduledMode } = require('./productionScheduleGate');
const { reserveDueOccurrences } = require('./scheduledOccurrence');
const { getUgcConnection } = require('../db/connection');
const { createLiveExecutionEngine } = require('../execution/live');
const { VERCEL_FUNCTION_MAX_MS, SAFETY_MARGIN_MS } = require('../media/budgetMs');
const { classificationEnabled, mediaDownloadEnabled } = require('../classification/switches');
const automationSettings = require('../automation/settings');

// Intentional, settings-driven skips are a normal 200 so the cron does not report a failure.
function skipped(code) {
  return {
    status: 200,
    body: { success: true, code, executed: false, skipped: true, providerRequests: 0 },
  };
}

async function readAutomation(input, env) {
  const settings = input.automationSettings || await automationSettings.readSettings();
  return {
    settings,
    sync: automationSettings.decide(settings, 'sync', env),
    classification: automationSettings.decide(settings, 'classification', env),
    any: automationSettings.decide(settings, 'any', env),
  };
}

async function migrateOnce(mode, input, env, now) {
  if (input.migrate === false) return null;
  if (mode.mode !== 'production' && input.migrate !== true) return null;
  try {
    const { ensurePermanentAutomation } = require('../migration/permanentAutomation');
    return await ensurePermanentAutomation({ env, now });
  } catch (err) {
    return { ok: false, migrated: false, code: (err && err.code) || 'migration_failed' };
  }
}

let simulation = null;

function setScheduledSimulation(value) {
  if (process.env.VERCEL || process.env.VERCEL_ENV) {
    throw new Error('simulation_refused');
  }
  simulation = value || null;
}

function readScheduledSimulation() {
  return simulation;
}

function disabled(code) {
  return {
    status: 403,
    body: { success: false, code, executed: false, providerRequests: 0 },
  };
}

function activationCode(kind, env) {
  if (kind === 'schedule' && (!env || env.UGC_SCHEDULER_ENABLED !== 'true')) return 'scheduler_not_activated';
  if (kind === 'dispatch' && (!env || env.UGC_DISPATCHER_ENABLED !== 'true')) return 'dispatcher_not_activated';
  return null;
}

async function trustedFinancial(mode, env, readPreflight) {
  if (mode === 'simulation') {
    const fixture = readScheduledSimulation();
    if (!fixture || !fixture.financial) return null;
    return fixture.financial;
  }
  if (mode !== 'production' || !env) return null;
  const reader = readPreflight || module.exports.readProductionPreflight;
  const result = await reader();
  if (!result || result.ok === false || !result.snapshot) return null;
  return {
    preflight: result.snapshot,
    expectedAccountId: result.expectedAccountId || result.snapshot.userId,
    concurrentReservedUsd: result.concurrentReservedUsd,
    creditReservedUsd: result.creditReservedUsd,
    concurrentExecutions: result.concurrentExecutions,
  };
}

const EXPECTED_APIFY_USER = 'DMESa3klvZdnInBLw';
const EXPECTED_APIFY_USERNAME = 'vridhio';

async function readProductionPreflight() {
  const token = process.env.APIFY_API_TOKEN;
  if (!token) return { ok: false, code: 'preflight_failed' };
  const { readApifyPreflight } = require('../execution/providerPreflight');
  const { PRIMARY_ACTOR } = require('../providers/instagram/adapter');
  const UgcBudgetDay = require('../../../models/UgcBudgetDay');
  const UgcSynchronization = require('../../../models/UgcSynchronization');
  const { ACTIVE_SYNC_STATUSES } = require('../../../models/UgcSynchronization');

  const preflight = await readApifyPreflight(fetch, token);
  if (!preflight.ok || !preflight.snapshot) return { ok: false, code: 'preflight_failed' };

  let pricingModel = null;
  try {
    const response = await fetch('https://api.apify.com/v2/acts/instagram-data-api~instagram-scraper', {
      headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
    });
    const body = await response.json();
    const pricing = body && body.data && Array.isArray(body.data.pricingInfos) ? body.data.pricingInfos : [];
    const current = pricing.slice().sort((left, right) => new Date(right.startedAt || 0) - new Date(left.startedAt || 0))[0];
    pricingModel = current ? current.pricingModel : null;
    if (response.status !== 200 || pricingModel !== 'PAY_PER_EVENT') {
      return { ok: false, code: 'preflight_failed' };
    }
  } catch {
    return { ok: false, code: 'preflight_failed' };
  }

  const snapshot = { ...preflight.snapshot, pricingModel };
  if (snapshot.userId !== EXPECTED_APIFY_USER || snapshot.username !== EXPECTED_APIFY_USERNAME) {
    return { ok: false, code: 'preflight_failed' };
  }

  const now = new Date();
  const dayKey = now.toISOString().slice(0, 10);
  const day = await UgcBudgetDay.findOne({ dayKey, provider: PRIMARY_ACTOR }).lean();
  const concurrentReservedUsd = day ? Number(day.reservedUsd || 0) : 0;
  const { providerExposure } = require('../historical/service');
  const exposure = await providerExposure(now);
  const concurrentExecutions = await UgcSynchronization.countDocuments({ status: { $in: ACTIVE_SYNC_STATUSES } });

  return {
    ok: true,
    snapshot,
    expectedAccountId: snapshot.userId,
    concurrentReservedUsd: Number.isFinite(concurrentReservedUsd) ? concurrentReservedUsd : 0,
    creditReservedUsd: exposure.reservedUsd,
    concurrentExecutions: Number.isInteger(concurrentExecutions) ? concurrentExecutions : 0,
  };
}

function ugcIdentity(input = {}) {
  if (input.identity) return input.identity;
  try {
    return connectionIdentity(getUgcConnection(input.env || process.env) || mongoose.connection);
  } catch {
    return connectionIdentity(mongoose.connection);
  }
}

async function handleScheduleRequest(input = {}) {
  const env = input.env || process.env;
  const inactive = activationCode('schedule', env);
  if (inactive) return disabled(inactive);
  const identity = ugcIdentity(input);
  const mode = decideScheduledMode(env, identity);
  if (!mode.ok) return disabled(mode.code);
  const started = Date.now();
  const scheduleNow = input.now || (readScheduledSimulation() && readScheduledSimulation().now ? readScheduledSimulation().now() : new Date());
  await migrateOnce(mode, input, env, scheduleNow);
  const automation = await readAutomation(input, env);
  if (!automation.sync.ok) return skipped(automation.sync.code);
  const financial = input.financial || await trustedFinancial(mode.mode, env, input.readPreflight);
  if (!financial || !financial.preflight) return disabled('preflight_failed');
  const reserved = await reserveDueOccurrences({
    now: scheduleNow,
    preflight: financial.preflight,
    expectedAccountId: financial.expectedAccountId,
    concurrentReservedUsd: financial.concurrentReservedUsd,
    creditReservedUsd: financial.creditReservedUsd,
    concurrentExecutions: financial.concurrentExecutions,
    batchSize: 5,
  });
  return {
    status: 200,
    body: {
      success: reserved.ok,
      code: reserved.created > 0 ? 'scheduled' : 'no_work',
      executed: false,
      providerRequests: 0,
      considered: reserved.considered,
      created: reserved.created,
      elapsedMs: Date.now() - started,
      results: (reserved.results || []).map((result) => ({
        ok: result.ok === true,
        code: result.code || null,
        accountId: result.accountId ? String(result.accountId) : null,
        created: result.created === true,
        duplicate: result.duplicate === true,
      })),
    },
  };
}

async function runDispatchRequest(input = {}) {
  const env = input.env || process.env;
  const inactive = activationCode('dispatch', env);
  if (inactive) return disabled(inactive);
  const identity = ugcIdentity(input);
  const mode = decideScheduledMode(env, identity);
  if (!mode.ok) return disabled(mode.code);
  const started = Date.now();
  await migrateOnce(mode, input, env, input.now || new Date());
  const automation = await readAutomation(input, env);
  // Emergency stop ends everything. A pause stops new work but lets running provider operations finish.
  if (automation.settings.emergencyStop.active) return skipped('emergency_stop');
  const financial = input.financial || await trustedFinancial(mode.mode, env, input.readPreflight);
  if (!financial || !financial.preflight) return disabled('preflight_failed');
  const fixture = mode.mode === 'simulation' ? readScheduledSimulation() : null;
  let engine = input.engine || (fixture && fixture.engine) || null;
  if (!engine && mode.mode === 'production') {
    try {
      engine = createLiveExecutionEngine(env);
    } catch (err) {
      return disabled((err && err.code) || 'provider_execution_disabled');
    }
  }
  if (!engine || engine.live === true) return disabled('provider_execution_disabled');
  const now = input.now || (fixture && fixture.now ? fixture.now() : new Date());
  const budgetMs = Number.isFinite(input.invocationBudgetMs) ? input.invocationBudgetMs : 20000;
  const advanced = await dispatchDurableOperations({
    engine,
    now: () => now,
    invocationBudgetMs: budgetMs,
    batchSize: 1,
    workerId: 'ugc-dispatch',
    rereadPreflight: async () => ({ ok: true, snapshot: financial.preflight }),
    live: false,
  });
  const remainingMs = budgetMs - (Date.now() - started);
  let recovered = null;
  if (remainingMs > 0 && automation.sync.ok) {
    recovered = await reserveDueOccurrences({
      now,
      preflight: financial.preflight,
      expectedAccountId: financial.expectedAccountId,
      concurrentReservedUsd: financial.concurrentReservedUsd,
      creditReservedUsd: financial.creditReservedUsd,
      concurrentExecutions: financial.concurrentExecutions,
      batchSize: 1,
    });
  }
  // Multimedia needs the real function budget, not the short provider-polling budget. The polling budget
  // (default 20 s) is below the same-invocation floor, so using it left every deferred handoff unprocessed.
  const functionBudgetMs = Number.isFinite(input.functionBudgetMs)
    ? input.functionBudgetMs
    : (Number.isFinite(input.invocationBudgetMs) ? input.invocationBudgetMs : VERCEL_FUNCTION_MAX_MS - SAFETY_MARGIN_MS);
  const functionRemaining = () => functionBudgetMs - (Date.now() - started);
  // An approved historical collection advances one bounded batch at a time. It is off unless its own flag is
  // set, runs after scheduled synchronization, and never changes what that synchronization does.
  let historical = null;
  const historicalEnabled = env.UGC_HISTORICAL_COLLECTION_ENABLED === 'true';
  if (historicalEnabled && automation.any.ok) {
    const historicalBudget = Math.min(25000, functionRemaining() - 15000);
    if (historicalBudget >= 8000) {
      try {
        let historicalEngine = input.historicalEngine || (fixture && fixture.historicalEngine) || null;
        if (!historicalEngine && mode.mode === 'production') {
          const { createHistoricalExecutionEngine } = require('../historical/engine');
          historicalEngine = createHistoricalExecutionEngine(env);
        }
        const { advanceHistoricalCollections } = require('../historical/worker');
        historical = await advanceHistoricalCollections({
          engine: historicalEngine || engine,
          env,
          now,
          financial,
          budgetMs: historicalBudget,
          workerId: 'ugc-historical-dispatch',
        });
      } catch (err) {
        historical = { ok: false, code: (err && err.code) || 'historical_dispatch_failed', processed: 0, results: [] };
      }
    } else {
      historical = { ok: true, code: 'invocation_budget', processed: 0, results: [] };
    }
  }
  let multimedia = null;
  let historicalUpgrade = null;
  const multimediaEnabled = classificationEnabled() && mediaDownloadEnabled() && automation.any.ok;
  const automaticClassification = multimediaEnabled && automation.classification.ok;
  if (functionRemaining() > 8000 && multimediaEnabled) {
    // The single queued historical upgrade (if any) runs first; it is bound to one grant and never loops.
    try {
      const { processQueuedHistoricalUpgrades } = require('../classification/historicalMultimediaUpgrade');
      historicalUpgrade = await processQueuedHistoricalUpgrades({
        env,
        now,
        remainingMs: functionRemaining(),
        deadlineMs: Math.max(10000, functionRemaining() - 15000),
      });
    } catch (err) {
      historicalUpgrade = { ok: false, code: (err && err.code) || 'historical_upgrade_dispatch_failed', processed: 0 };
    }
  }
  const multimediaRemaining = functionRemaining();
  const spentOnUpgrade = Boolean(historicalUpgrade && historicalUpgrade.processed > 0);
  if (!spentOnUpgrade && multimediaRemaining > 8000 && automaticClassification) {
    try {
      const { processDeferredMultimedia } = require('../media/deferred');
      multimedia = await processDeferredMultimedia({
        limit: 1,
        env,
        now,
        remainingMs: multimediaRemaining,
        deadlineMs: Math.max(10000, multimediaRemaining - 15000),
      });
    } catch (err) {
      multimedia = { ok: false, code: (err && err.code) || 'deferred_multimedia_failed', processed: 0 };
    }
  }
  let classification = null;
  const classificationRemaining = functionRemaining();
  if (classificationRemaining > 2000 && classificationEnabled() && automation.classification.ok) {
    try {
      const { runClassificationPass } = require('../classification/lifecycle');
      classification = await runClassificationPass({
        limit: 1,
        owner: 'ugc-dispatch-classification',
        env,
        now,
      });
    } catch (err) {
      classification = { ok: false, code: (err && err.code) || 'classification_pass_failed' };
    }
  }
  let historicalQueue = null;
  try {
    const { backfillHistoricalClassificationQueue, processQueuedHistoricalClassification } = require('../classification/historicalQueue');
    const backfill = automation.any.ok ? await backfillHistoricalClassificationQueue({ env, limit: 50 }) : { queued: 0, code: automation.any.code };
    let processed = null;
    if (!spentOnUpgrade && functionRemaining() > 8000 && multimediaEnabled) {
      processed = await processQueuedHistoricalClassification({
        env,
        now,
        remainingMs: functionRemaining(),
        deadlineMs: Math.max(10000, functionRemaining() - 15000),
        allowLiveProvider: mode.mode === 'production',
      });
    }
    historicalQueue = {
      ok: true,
      queued: backfill.queued || 0,
      processed: processed ? processed.processed || 0 : 0,
      code: (processed && processed.code) || backfill.code || null,
    };
  } catch (err) {
    historicalQueue = { ok: false, queued: 0, processed: 0, code: (err && err.code) || 'historical_queue_failed' };
  }
  const advancedCode = advanced.results && advanced.results.length
    ? (advanced.results[0].code || advanced.results[0].status || 'advanced')
    : null;
  const recoveredCreated = recovered && recovered.created > 0;
  return {
    status: 200,
    body: {
      success: advanced.results && advanced.results.length ? advanced.ok === true : (recovered ? recovered.ok === true : true),
      code: advancedCode || (recoveredCreated ? 'scheduled' : 'no_work'),
      executed: advanced.executed === true,
      providerRequests: 0,
      elapsedMs: Date.now() - started,
      results: advanced.results || [],
      recovered: recoveredCreated ? 1 : 0,
      automation: {
        sync: automation.sync.ok ? 'on' : automation.sync.code,
        classification: automation.classification.ok ? 'on' : automation.classification.code,
      },
      ...(historicalEnabled
        ? {
          historicalCollection: historical
            ? {
              ok: historical.ok === true,
              processed: historical.processed || 0,
              code: historical.code || null,
              results: (historical.results || []).map((row) => ({ outcome: row.outcome || null, status: row.status || null, code: row.code || null })),
            }
            : null,
        }
        : {}),
      historicalUpgrade: historicalUpgrade
        ? {
          ok: historicalUpgrade.ok === true,
          processed: historicalUpgrade.processed || 0,
          code: historicalUpgrade.code || null,
        }
        : null,
      multimedia: multimedia
        ? {
          ok: multimedia.ok === true,
          processed: multimedia.processed || 0,
          code: multimedia.code || null,
          authority: multimedia.authorityKind || null,
          cleanup: multimedia.cleanup || null,
        }
        : null,
      classification: classification
        ? {
          ok: classification.ok === true,
          processed: classification.processed || 0,
          liveSubmission: classification.liveSubmission || 'disabled',
          code: classification.code || null,
        }
        : null,
      historicalQueue: historicalQueue
        ? {
          ok: historicalQueue.ok === true,
          queued: historicalQueue.queued || 0,
          processed: historicalQueue.processed || 0,
          code: historicalQueue.code || null,
        }
        : null,
    },
  };
}

// Records the result codes of every run, including refused ones, so the admin console can show why queued
// posts are not moving. Recording never changes the response.
async function handleDispatchRequest(input = {}) {
  const result = await runDispatchRequest(input);
  const { recordDispatchOutcome } = require('../classification/pipelineStatus');
  await recordDispatchOutcome(result && result.body, { env: input.env || process.env });
  return result;
}

module.exports = {
  setScheduledSimulation,
  readScheduledSimulation,
  readProductionPreflight,
  handleScheduleRequest,
  handleDispatchRequest,
};
