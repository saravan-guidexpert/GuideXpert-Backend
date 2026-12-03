'use strict';

const INPUT_USD_PER_MILLION = 0.75;
const OUTPUT_USD_PER_MILLION = 3.75;
const MAX_REQUESTS = 3;
const MAX_USD = 1;
const MAX_OUTPUT_TOKENS = 1024;
const THINKING_ALLOWANCE_TOKENS = 1024;
const TOKENS_PER_SECOND = { low: 100, high: 300, none: 0 };

function estimateRequestUsd(options) {
  const resolution = options.includeVideo ? options.resolution : 'none';
  const perSecond = TOKENS_PER_SECOND[resolution];
  if (perSecond === undefined || options.durationSeconds == null || options.promptTokens == null) {
    return { ok: false, reason: 'estimate_missing', usd: null };
  }
  if (options.includeVideo && options.durationSeconds > 30) {
    return { ok: false, reason: 'excessive_duration', usd: null };
  }
  const videoTokens = options.includeVideo ? Math.ceil(options.durationSeconds * perSecond) : 0;
  const inputTokens = options.promptTokens + videoTokens;
  const outputTokens = MAX_OUTPUT_TOKENS + THINKING_ALLOWANCE_TOKENS;
  const usd = (inputTokens / 1e6) * INPUT_USD_PER_MILLION + (outputTokens / 1e6) * OUTPUT_USD_PER_MILLION;
  return {
    ok: true,
    usd,
    inputTokens,
    outputTokens,
    billingVerified: false,
    tier: 'paid_standard_upper_bound_through_2026_12_31',
  };
}

function gateEstimates(estimates) {
  if (!Array.isArray(estimates) || estimates.length === 0 || estimates.length > MAX_REQUESTS) {
    return { ok: false, reason: 'budget_exceeded' };
  }
  if (estimates.some((estimate) => !estimate || estimate.usd == null || !Number.isFinite(estimate.usd))) {
    return { ok: false, reason: 'estimate_missing' };
  }
  const totalUsd = estimates.reduce((sum, estimate) => sum + estimate.usd, 0);
  if (totalUsd > MAX_USD) return { ok: false, reason: 'budget_exceeded', totalUsd };
  return { ok: true, totalUsd };
}

function reconcileUsage(usage, rateDate) {
  if (!usage || usage.promptTokenCount == null || usage.candidatesTokenCount == null) {
    return { ok: false, reason: 'ambiguous_usage' };
  }
  const thoughts = usage.thoughtsTokenCount || 0;
  const outputTokens = usage.candidatesTokenCount + thoughts;
  const reportedTotal = usage.totalTokenCount;
  const summed = usage.promptTokenCount + outputTokens;
  if (reportedTotal != null && reportedTotal !== summed) {
    return { ok: false, reason: 'ambiguous_usage', reportedTotal, summed };
  }
  const inputRate = rateDate >= '2027-01-01' ? 1.5 : 0.75;
  const outputRate = rateDate >= '2027-01-01' ? 7.5 : 3.75;
  const estimatedUsd = (usage.promptTokenCount / 1e6) * inputRate + (outputTokens / 1e6) * outputRate;
  return {
    ok: true,
    inputTokens: usage.promptTokenCount,
    outputTokens: usage.candidatesTokenCount,
    thinkingTokens: thoughts,
    billedOutputTokens: outputTokens,
    estimatedUsd,
    actualBilledUsd: null,
  };
}

module.exports = {
  INPUT_USD_PER_MILLION,
  OUTPUT_USD_PER_MILLION,
  MAX_OUTPUT_TOKENS,
  estimateRequestUsd,
  gateEstimates,
  reconcileUsage,
};
