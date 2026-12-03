'use strict';

const { createValidationTransport } = require('../validation/transport');
const { createInstagramAdapter } = require('../providers/instagram/adapter');
const { createExecutionEngine } = require('../execution/engine');
const { productionExecutionActivation } = require('../operations/productionActivation');
const { createLiveExecutionEngine } = require('../execution/live');

function createLocalOnboardingEngine() {
  if (process.env.VERCEL || process.env.VERCEL_ENV) return null;
  if (process.env.UGC_LOCAL_EXECUTION !== 'local') return null;
  if (process.env.UGC_PROVIDER_EXECUTION_ENABLED === 'true') return null;
  const { ugcDatabaseName } = require('../db/connection');
  if (ugcDatabaseName() !== 'ugc_validation') return null;
  const token = process.env.APIFY_API_TOKEN;
  if (!token) return null;
  const transport = createValidationTransport({
    authorization: { ok: true, live: true },
    env: { APIFY_API_TOKEN: token, YOUTUBE_API_KEY: 'not-sent' },
    fetchImpl: async (url, init) => {
      const target = String(url);
      if (target.includes('youtube') || target.includes('googleapis.com') || target.includes('mongodb.net') || target.includes('generativelanguage')) {
        throw new Error('provider_refused');
      }
      return fetch(url, init);
    },
  });
  return createExecutionEngine({
    dailyLimitUsd: 0.5,
    dailyQuotaUnits: 0,
    invocationBudgetMs: 90000,
    pollIntervalMs: 3000,
    instagram: createInstagramAdapter({ request: transport.instagramRequest }),
    redactSecrets: [token],
  });
}

function createOnboardingEngine(env = process.env) {
  const production = productionExecutionActivation(env);
  if (production.ok) {
    try {
      return createLiveExecutionEngine(env);
    } catch {
      return null;
    }
  }
  return createLocalOnboardingEngine();
}

module.exports = { createOnboardingEngine, createLocalOnboardingEngine };
