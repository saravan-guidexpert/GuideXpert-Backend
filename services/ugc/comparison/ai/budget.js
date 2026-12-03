'use strict';

const LEDGER_PROVIDER = 'openai-comparison';
const MAX_INPUT_TOKENS = 12000;
const MAX_OUTPUT_TOKENS = 2048;
const INPUT_USD_PER_MILLION = 0.1;
const CACHED_INPUT_USD_PER_MILLION = 0.01;
const CACHE_WRITE_30M_USD_PER_MILLION = 0.125;
const CACHE_WRITE_12H_USD_PER_MILLION = 0.25;
const OUTPUT_USD_PER_MILLION = 0.5;
const DEFAULT_MAX_EXPOSURE_USD = 0.002524;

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

function admitAiComparison(input = {}, env = process.env) {
  const ceiling = worstCaseComparisonUsd(MAX_INPUT_TOKENS);
  const configuredCeiling = Number(env.UGC_AI_COMPARISON_MAX_USD);
  const maxExposure = Number.isFinite(configuredCeiling) && configuredCeiling > 0
    ? configuredCeiling
    : DEFAULT_MAX_EXPOSURE_USD;
  const keyPresent = Boolean(String(env.UGC_OPENAI_API_KEY || '').trim());
  const enabled = env.UGC_AI_COMPARISON_ENABLED === 'true';
  const approved = env.UGC_AI_COMPARISON_APPROVAL === 'owner-approved';
  const blocked = input.blocked === true
    || env.UGC_EMERGENCY_PAUSE === 'true'
    || env.UGC_PROVIDER_FALLBACK_ENABLED === 'true';
  const underCeiling = ceiling <= maxExposure + 1e-9;
  const admitted = enabled && approved && keyPresent && underCeiling && !blocked;

  return {
    admitted,
    liveSubmission: admitted ? 'enabled' : 'disabled',
    provider: 'openai',
    ledgerProvider: LEDGER_PROVIDER,
    model: env.UGC_AI_COMPARISON_MODEL || 'gpt-6-luna',
    keyVariable: 'UGC_OPENAI_API_KEY',
    fallbackToSharedKey: false,
    estimateUsd: estimateComparisonUsd(MAX_INPUT_TOKENS, MAX_OUTPUT_TOKENS),
    maxEstimatedExposureUsd: ceiling,
    configuredMaxExposureUsd: maxExposure,
    actualUsageUsd: null,
    actualBilledUsd: null,
    dailyComparisonBudgetUsd: null,
    monthlyComparisonBudgetUsd: null,
    freeTierQuota: 'unknown',
    providerSpendingGuarantee: false,
    blocked,
    message: admitted
      ? 'Live OpenAI comparison is admitted for one explicit user-triggered request under the configured ceiling.'
      : 'Live OpenAI comparison is disabled until UGC_AI_COMPARISON_ENABLED=true, UGC_AI_COMPARISON_APPROVAL=owner-approved, UGC_OPENAI_API_KEY, and the exposure ceiling are satisfied.',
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
  DEFAULT_MAX_EXPOSURE_USD,
  estimateComparisonUsd,
  worstCaseComparisonUsd,
  comparisonLedgerState,
  admitAiComparison,
};
