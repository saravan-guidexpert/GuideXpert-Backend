'use strict';

const { providerError } = require('../providers/shared/errors');
const { assertLiveProviderAllowed } = require('../providers/shared/execution');
const { createLiveInstagramAdapter } = require('../providers/instagram/adapter');
const { createExecutionEngine } = require('./engine');

function createLiveExecutionEngine(env = process.env, overrides = {}) {
  assertLiveProviderAllowed(env);
  if (env.UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED === 'true' || env.UGC_GEMINI_BATCH_ENABLED === 'true') {
    throw providerError('provider_execution_disabled', 'YouTube derived analytics and Gemini stay disabled for this deploy.', {
      retryable: false,
    });
  }
  if (!env.APIFY_API_TOKEN || !env.UGC_INSTAGRAM_PRIMARY_ACTOR) {
    throw providerError('provider_execution_disabled', 'Instagram provider configuration is incomplete.', { retryable: false });
  }
  const instagram = createLiveInstagramAdapter(env);
  const dailyLimitUsd = Number(env.UGC_DAILY_LIMIT_USD);
  const dailyQuotaUnits = Number(env.UGC_DAILY_QUOTA_UNITS);
  const engine = createExecutionEngine({
    instagram,
    youtube: null,
    dailyLimitUsd: Number.isFinite(overrides.dailyLimitUsd) && overrides.dailyLimitUsd > 0
      ? overrides.dailyLimitUsd
      : (Number.isFinite(dailyLimitUsd) && dailyLimitUsd > 0 ? dailyLimitUsd : 0.5),
    dailyQuotaUnits: Number.isFinite(dailyQuotaUnits) && dailyQuotaUnits >= 0 ? dailyQuotaUnits : 0,
    invocationBudgetMs: 55000,
  });
  // Durable Apify path marks live:false internally (same as local dispatch). The factory is "live" only
  // in the sense that it uses production credentials under production gates.
  engine.live = false;
  engine.production = true;
  return engine;
}

module.exports = { createLiveExecutionEngine };
