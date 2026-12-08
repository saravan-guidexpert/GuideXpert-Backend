'use strict';

const { providerError } = require('../providers/shared/errors');
const { assertLiveProviderAllowed } = require('../providers/shared/execution');
const { createLiveInstagramAdapter } = require('../providers/instagram/adapter');
const { createLiveYouTubeAdapter } = require('../providers/youtube/adapter');
const { createExecutionEngine } = require('./engine');

function createLiveExecutionEngine(env = process.env, options = {}) {
  assertLiveProviderAllowed(env);
  if (env.UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED === 'true' || env.UGC_GEMINI_BATCH_ENABLED === 'true') {
    throw providerError('provider_execution_disabled', 'YouTube derived analytics and Gemini stay disabled for this deploy.', {
      retryable: false,
    });
  }
  if (!env.APIFY_API_TOKEN || !env.UGC_INSTAGRAM_PRIMARY_ACTOR) {
    throw providerError('provider_execution_disabled', 'Instagram provider configuration is incomplete.', { retryable: false });
  }
  const instagram = createLiveInstagramAdapter(env, options);
  // Permanent unrestricted-financial mode: no daily limit or quota is read from the environment. The ledger
  // records every reservation and settlement, and the provider's own account limits are the only external bound.
  const youtube = env.UGC_YOUTUBE_PUBLIC_COLLECTION_ENABLED === 'true' && env.UGC_YOUTUBE_PROJECT_QUOTA_VERIFIED === 'true' && env.YOUTUBE_API_KEY?.trim()
    ? createLiveYouTubeAdapter(env) : null;
  const engine = createExecutionEngine({
    instagram,
    youtube,
    unrestricted: true,
    invocationBudgetMs: options.invocationBudgetMs ?? 55000,
    requestTimeoutMs: options.requestTimeoutMs,
  });
  // Durable Apify path marks live:false internally (same as local dispatch). The factory is "live" only
  // in the sense that it uses production credentials under production gates.
  engine.live = false;
  engine.production = true;
  engine.youtubePublicCollection = Boolean(youtube);
  return engine;
}

module.exports = { createLiveExecutionEngine };
