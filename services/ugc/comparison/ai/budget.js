'use strict';

const LEDGER_PROVIDER = 'openai-comparison';
const MAX_INPUT_TOKENS = 12000;
const MAX_OUTPUT_TOKENS = 2048;
const INPUT_USD_PER_MILLION = 0.1;
const CACHED_INPUT_USD_PER_MILLION = 0.01;
const CACHE_WRITE_30M_USD_PER_MILLION = 0.125;
const CACHE_WRITE_12H_USD_PER_MILLION = 0.25;
const OUTPUT_USD_PER_MILLION = 0.5;

function estimateComparisonUsd(inputTokens, outputTokens) {
  const input = Math.min(Math.max(0, Number(inputTokens) || 0), MAX_INPUT_TOKENS);
  const output = Math.min(Math.max(0, Number(outputTokens) || 0), MAX_OUTPUT_TOKENS);
  return Number(((input / 1e6) * INPUT_USD_PER_MILLION + (output / 1e6) * OUTPUT_USD_PER_MILLION).toFixed(6));
}

function worstCaseComparisonUsd(inputTokens = MAX_INPUT_TOKENS) {
  const input = Math.min(Math.max(0, Number(inputTokens) || 0), MAX_INPUT_TOKENS);
  return Number(((input * CACHE_WRITE_30M_USD_PER_MILLION + MAX_OUTPUT_TOKENS * OUTPUT_USD_PER_MILLION) / 1e6).toFixed(6));
}

function comparisonLedgerState() {
  return {
    provider: LEDGER_PROVIDER,
    reservedUsd: 0,
    settledUsd: 0,
    requestCount: 0,
    note: 'Comparison AI ledger is separate from Instagram collection, genre classification, and transcription.',
  };
}

/**
 * AI comparison runs only when an administrator asks for it. There is no spend ceiling and no approval flag: it is
 * admitted when the provider key is present and the emergency pause is off. The estimate is recorded, not enforced.
 */
function admitAiComparison(input = {}, env = process.env) {
  const estimate = worstCaseComparisonUsd(MAX_INPUT_TOKENS);
  const keyPresent = Boolean(String(env.UGC_OPENAI_API_KEY || '').trim());
  const blocked = input.blocked === true
    || env.UGC_EMERGENCY_PAUSE === 'true'
    || env.UGC_PROVIDER_FALLBACK_ENABLED === 'true';
  const admitted = keyPresent && !blocked;

  return {
    admitted,
    liveSubmission: admitted ? 'enabled' : 'disabled',
    provider: 'openai',
    ledgerProvider: LEDGER_PROVIDER,
    model: env.UGC_AI_COMPARISON_MODEL || 'gpt-6-luna',
    keyVariable: 'UGC_OPENAI_API_KEY',
    fallbackToSharedKey: false,
    estimateUsd: estimateComparisonUsd(MAX_INPUT_TOKENS, MAX_OUTPUT_TOKENS),
    maxEstimatedExposureUsd: estimate,
    configuredMaxExposureUsd: null,
    actualUsageUsd: null,
    actualBilledUsd: null,
    freeTierQuota: 'unknown',
    providerSpendingGuarantee: false,
    manualOnly: true,
    blocked,
    message: admitted
      ? 'Live OpenAI comparison is available for one explicit administrator request. Spend is recorded, not capped.'
      : 'Live OpenAI comparison is unavailable because UGC_OPENAI_API_KEY is missing, the emergency pause is on, or a provider fallback flag is set.',
  };
}

module.exports = {
  LEDGER_PROVIDER,
  MAX_INPUT_TOKENS,
  MAX_OUTPUT_TOKENS,
  INPUT_USD_PER_MILLION,
  CACHED_INPUT_USD_PER_MILLION,
  CACHE_WRITE_30M_USD_PER_MILLION,
  CACHE_WRITE_12H_USD_PER_MILLION,
  OUTPUT_USD_PER_MILLION,
  estimateComparisonUsd,
  worstCaseComparisonUsd,
  comparisonLedgerState,
  admitAiComparison,
};
