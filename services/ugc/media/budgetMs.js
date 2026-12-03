'use strict';

const { LIMITS } = require('./limits');

/**
 * Same-invocation multimedia (download + FFmpeg prepare + enqueue) must fit inside
 * the Vercel maxDuration budget. Classification OpenAI submit is a separate pass.
 * Do not assume 60s is always enough — downloads alone can consume downloadTimeoutMs.
 */
const VERCEL_FUNCTION_MAX_MS = 60 * 1000;
const SAFETY_MARGIN_MS = 5 * 1000;
const MIN_SAME_INVOCATION_MS = 25 * 1000;

function estimateSameInvocationMs(input = {}) {
  const itemCount = Math.max(1, Number(input.itemCount) || 1);
  const frames = Math.min(LIMITS.maxFrames, Math.max(1, Number(input.frames) || 4));
  const downloadMs = itemCount * (Number(input.downloadTimeoutMs) || LIMITS.downloadTimeoutMs);
  // Probe + frames + audio are sequential; each op uses process timeout budget but typically finishes faster.
  const processMs = Math.min(
    LIMITS.processTimeoutMs,
    4000 + (frames * 2500) + 6000
  );
  const enqueueMs = 2000;
  const total = downloadMs + processMs + enqueueMs + SAFETY_MARGIN_MS;
  return {
    estimatedMs: total,
    downloadMs,
    processMs,
    enqueueMs,
    safetyMarginMs: SAFETY_MARGIN_MS,
    vercelMaxMs: VERCEL_FUNCTION_MAX_MS,
    fitsDefaultVercelBudget: total <= (VERCEL_FUNCTION_MAX_MS - SAFETY_MARGIN_MS),
    recommendation: total <= (VERCEL_FUNCTION_MAX_MS - SAFETY_MARGIN_MS)
      ? 'same_invocation_preferred_when_remaining_budget_sufficient'
      : 'prefer_durable_handoff_then_deferred_prepare',
  };
}

function mayRunSameInvocation(options = {}) {
  const remainingMs = Number(options.remainingMs);
  const estimate = estimateSameInvocationMs(options);
  if (!Number.isFinite(remainingMs)) {
    return {
      ok: false,
      code: 'invocation_budget_unknown',
      estimate,
      message: 'Invocation remaining time was not provided; durable handoff + deferred processing is safer on Vercel.',
    };
  }
  if (remainingMs < MIN_SAME_INVOCATION_MS) {
    return {
      ok: false,
      code: 'invocation_budget_insufficient',
      remainingMs,
      estimate,
      message: `Remaining ${remainingMs}ms is below the ${MIN_SAME_INVOCATION_MS}ms same-invocation floor.`,
    };
  }
  if (remainingMs < estimate.estimatedMs) {
    return {
      ok: false,
      code: 'invocation_budget_below_estimate',
      remainingMs,
      estimate,
      message: 'Estimated download+prepare work exceeds the remaining function budget.',
    };
  }
  return {
    ok: true,
    code: 'same_invocation_budget_ok',
    remainingMs,
    estimate,
  };
}

function processTimeoutForBudget(remainingMs) {
  if (!Number.isFinite(remainingMs)) return Math.min(20000, LIMITS.processTimeoutMs);
  return Math.max(5000, Math.min(20000, Math.floor(remainingMs - SAFETY_MARGIN_MS - 8000)));
}

module.exports = {
  VERCEL_FUNCTION_MAX_MS,
  SAFETY_MARGIN_MS,
  MIN_SAME_INVOCATION_MS,
  estimateSameInvocationMs,
  mayRunSameInvocation,
  processTimeoutForBudget,
};
