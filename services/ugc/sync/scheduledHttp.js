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

/**
 * Informational read of the provider account (credit balance and usage). It is shown on the dashboard and never
 * gates, delays or refuses any work, so it is not part of the scheduling or dispatch path.
 */
async function readProductionPreflight() {
  const token = process.env.APIFY_API_TOKEN;
  if (!token) return { ok: false, code: 'preflight_unavailable' };
  try {
    const { readApifyPreflight } = require('../execution/providerPreflight');
    const preflight = await readApifyPreflight(fetch, token);
    if (!preflight.ok || !preflight.snapshot) return { ok: false, code: 'preflight_unavailable' };
    return { ok: true, snapshot: preflight.snapshot, expectedAccountId: preflight.snapshot.userId };
  } catch {
    return { ok: false, code: 'preflight_unavailable' };
  }
}

function ugcIdentity(input = {}) {
  if (input.identity) return input.identity;
  try {
    return connectionIdentity(getUgcConnection(input.env || process.env) || mongoose.connection);
  } catch {
    return connectionIdentity(mongoose.connection);
  }
}

/**
 * The engine for one administrator-requested YouTube verification. It passes the same production gates as the
 * dispatcher. A null result leaves the request queued for the dispatcher.
 */
async function createInteractiveYouTubeEngine(input = {}) {
  const env = input.env || process.env;
  if (activationCode('dispatch', env)) return null;
  const mode = decideScheduledMode(env, ugcIdentity(input));
  if (!mode.ok || mode.mode !== 'production') return null;
  if (!(await readAutomation(input, env)).sync.ok) return null;
  try {
    return createLiveExecutionEngine(env, { invocationBudgetMs: 10000, requestTimeoutMs: 8000 });
  } catch {
    return null;
  }
}

// YouTube genre classification has its own invocation, so slow collection cannot skip it and it takes
// nothing from the Instagram classification slot. It classifies one video at a time until its time is used.
async function handleYouTubeGenreRequest(input = {}) {
  const env = input.env || process.env;
  const inactive = activationCode('dispatch', env);
  if (inactive) return disabled(inactive);
  const mode = decideScheduledMode(env, ugcIdentity(input));
  if (!mode.ok) return disabled(mode.code);
  const automation = await readAutomation(input, env);
  if (!automation.classification.ok) return skipped(automation.classification.code);
  const { runYouTubeClassification } = require('../classification/youtubeQueue');
  const started = Date.now();
  const budgetMs = Number.isFinite(input.budgetMs) ? input.budgetMs : 30000;
  let processed = 0;
  let queued = 0;
  let code = null;
  do {
    const remaining = budgetMs - (Date.now() - started);
    const step = await runYouTubeClassification({
      env, now: input.now || new Date(), provider: input.provider || (mode.mode === 'simulation' ? 'mock' : undefined),
      // One step never runs past the invocation budget (the cron function limit is 60 s).
      deadlineMs: Math.max(3000, Math.min(15000, remaining)),
    });
    processed += step.processed;
    queued += step.queued;
    // A rate limit, missing approval or unavailable provider ends this run. The queue keeps its place.
    code = step.code || (step.results || []).find((row) => row?.ok === false)?.code || null;
    if (!step.processed || code) break;
  } while (Date.now() - started < budgetMs);
  return { status: 200, body: { success: true, code: code || (processed ? 'classified' : 'no_work'), processed, queued } };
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
  const reserved = await reserveDueOccurrences({ now: scheduleNow, batchSize: 25 });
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
  const fixture = mode.mode === 'simulation' ? readScheduledSimulation() : null;
  const now = input.now || (fixture && fixture.now ? fixture.now() : new Date());
  await migrateOnce(mode, input, env, now);
  const automation = await readAutomation(input, env);
  // Emergency stop ends everything. A pause stops new work but lets running provider operations finish.
  if (automation.settings.emergencyStop.active) return skipped('emergency_stop');
  // Confirmed deletion jobs are independent of browser sessions and provider credentials. Advance at most one
  // durable job step per existing dispatcher invocation, using the lifecycle service's lease and checkpoints.
  const budgetMs = Number.isFinite(input.invocationBudgetMs) ? input.invocationBudgetMs : 20000;
  const functionBudgetMs = Number.isFinite(input.functionBudgetMs)
    ? input.functionBudgetMs
    : (Number.isFinite(input.invocationBudgetMs) ? input.invocationBudgetMs : VERCEL_FUNCTION_MAX_MS - SAFETY_MARGIN_MS);
  const functionRemaining = () => functionBudgetMs - (Date.now() - started);
  let accountDeletions;
  try {
    const lifecycle = require('../accountLifecycle');
    accountDeletions = await lifecycle.dispatchPendingDeletions({ now, limit: 1, deadline: Date.now() + Math.min(1500, functionRemaining() - 350) });
  } catch (err) {
    accountDeletions = {
      ok: false,
      processed: 0,
      code: (err && err.code) || 'deletion_dispatch_failed',
      results: [],
    };
  }
  let retention = null;
  if (env.UGC_RETENTION_CLEANUP_ENABLED === 'true' && functionRemaining() > 15000) {
    try {
      const { runRetentionSimulation } = require('../policy/retentionService');
      const result = mode.mode === 'production'
        ? await require('../policy/transactionalRetention').runScheduledRetention({ timeLimitMs: 2500 })
        : await runRetentionSimulation({ now, timeLimitMs: 2500 });
      retention = { ok: result.ok, executed: result.executed, code: result.code || null };
    } catch {
      retention = { ok: false, executed: false, code: 'cleanup_failed' };
    }
  }
  let engine = input.engine || (fixture && fixture.engine) || null;
  if (!engine && mode.mode === 'production') {
    try {
      engine = createLiveExecutionEngine(env);
    } catch (err) {
      const result = disabled((err && err.code) || 'provider_execution_disabled');
      return { ...result, body: { ...result.body, accountDeletions } };
    }
  }
  if (!engine || engine.live === true) {
    const result = disabled('provider_execution_disabled');
    return { ...result, body: { ...result.body, accountDeletions } };
  }
  const blockedDeletion = accountDeletions.results.find((row) => row.status === 'blocked');
  const settlementBudget = Math.min(1200, functionRemaining() - 15000);
  if (blockedDeletion && settlementBudget >= 200) {
    try {
      const { reconcileDeletionProviders } = require('../accountLifecycle');
      const settlementEngine = mode.mode === 'production' && !input.engine
        ? createLiveExecutionEngine(env, { invocationBudgetMs: settlementBudget, requestTimeoutMs: settlementBudget })
        : engine;
      await reconcileDeletionProviders(blockedDeletion.id, settlementEngine, {
        env, requestTimeoutMs: Math.min(600, settlementBudget), allowLiveProvider: mode.mode === 'production',
      });
    } catch {
      // The durable execution and deletion checkpoints retain the unresolved work for the next pass.
    }
  }
  let youtubeCollection = null;
  if (automation.sync.ok && engine.youtubePublicCollection && functionRemaining() > 12000) {
    const { advanceYouTubeCollection } = require('../onboarding/youtubeWorkflow');
    try {
      const workerEngine = mode.mode === 'production' && !input.engine
        ? createLiveExecutionEngine(env, { invocationBudgetMs: Math.min(12000, functionRemaining() - 4000), requestTimeoutMs: 10000 })
        : engine;
      youtubeCollection = await advanceYouTubeCollection({ engine: workerEngine, now });
    } catch {
      youtubeCollection = { code: 'youtube_collection_failed' };
    }
  }
  const providerBudget = Math.min(budgetMs, functionRemaining());
  const advanced = providerBudget <= 0 ? { ok: true, executed: false, results: [] } : await dispatchDurableOperations({
    engine,
    now: () => now,
    invocationBudgetMs: providerBudget,
    batchSize: 5,
    concurrency: 3,
    workerId: 'ugc-dispatch',
    live: false,
  });
  const remainingMs = budgetMs - (Date.now() - started);
  let recovered = null;
  if (remainingMs > 0 && automation.sync.ok) {
    recovered = await reserveDueOccurrences({ now, batchSize: 10 });
  }
  // Multimedia needs the real function budget, not the short provider-polling budget. The polling budget
  // (default 20 s) is below the same-invocation floor, so using it left every deferred handoff unprocessed.
  // A confirmed historical collection advances in bounded batches after scheduled synchronization and never
  // changes what that synchronization does. First reconcile any verified auto-onboarding accounts whose
  // historical finalization was interrupted.
  let historical = null;
  let onboardingReconciliation = null;
  const historicalEnabled = true;
  if (automation.any.ok) {
    try {
      const { reconcileIncompleteAutoOnboarding } = require('../onboarding/finalize');
      onboardingReconciliation = await reconcileIncompleteAutoOnboarding({ env, now, limit: 10 });
    } catch (err) {
      onboardingReconciliation = { ok: false, processed: 0, code: (err && err.code) || 'onboarding_reconcile_failed' };
    }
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
  let historicalUpgrade = null;
  const multimediaEnabled = classificationEnabled() && mediaDownloadEnabled() && automation.any.ok;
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
  // One paid unit of work per invocation: a historical upgrade that ran uses this invocation's budget.
  const spentOnUpgrade = Boolean(historicalUpgrade && Number(historicalUpgrade.processed) > 0);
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
  // The classification queue: a durable attempt exists for every eligible new post, and this worker takes them in a
  // bounded loop (new posts first, then posts whose media is ready, then the oldest of the rest).
  let historicalQueue = null;
  try {
    const { backfillHistoricalClassificationQueue, processClassificationQueue } = require('../classification/historicalQueue');
    const backfill = automation.any.ok ? await backfillHistoricalClassificationQueue({ env, limit: 50 }) : { queued: 0, code: automation.any.code };
    let processed = null;
    if (!spentOnUpgrade && functionRemaining() > 8000 && multimediaEnabled && automation.classification.ok) {
      processed = await processClassificationQueue({
        env,
        now,
        remainingMs: functionRemaining(),
        allowLiveProvider: mode.mode === 'production',
        // Re-read the settings between posts so a pause or an emergency stop takes effect within the run.
        shouldContinue: async () => {
          const current = input.automationSettings || await automationSettings.readSettings();
          return automationSettings.decide(current, 'classification', env).ok === true;
        },
      });
    }
    historicalQueue = {
      ok: true,
      queued: backfill.queued || 0,
      processed: processed ? processed.processed || 0 : 0,
      attempted: processed ? processed.attempted || 0 : 0,
      code: (processed && processed.code) || backfill.code || (automation.classification.ok ? null : automation.classification.code),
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
      accountDeletions,
      youtubeCollection,
      retention,
      elapsedMs: Date.now() - started,
      results: advanced.results || [],
      recovered: recoveredCreated ? 1 : 0,
      automation: {
        sync: automation.sync.ok ? 'on' : automation.sync.code,
        classification: automation.classification.ok ? 'on' : automation.classification.code,
      },
      ...(historicalEnabled
        ? {
          onboardingReconciliation,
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
          attempted: historicalQueue.attempted || 0,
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
  createInteractiveYouTubeEngine,
  handleYouTubeGenreRequest,
};
