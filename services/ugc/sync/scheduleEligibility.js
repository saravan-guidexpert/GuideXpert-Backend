'use strict';

const PROPOSED_INTERVAL_MS = 86400000;

// Policy-only eligibility. The second argument is kept so existing callers do not change; it is not read.
// Automation is not gated by an authorization, its expiry, its remaining runs or its first-occurrence review.
function evaluateScheduleEligibility(policy, _authorization, now) {
  const clock = now instanceof Date ? now : new Date(now);
  if (!policy || policy.enabled !== true) return { ok: false, code: 'policy_disabled' };
  if (policy.paused === true) return { ok: false, code: 'automatic_paused' };
  if (policy.platform === 'youtube') return { ok: false, code: 'youtube_operational_restricted' };
  if (policy.cadence === 'manual_only') return { ok: false, code: 'policy_disabled' };
  if (policy.nextEligibleAt && new Date(policy.nextEligibleAt).getTime() > clock.getTime()) {
    return { ok: false, code: 'not_due' };
  }
  return { ok: true };
}

function schedulerActivation(env = process.env) {
  if (!env || env.UGC_SCHEDULER_ENABLED !== 'true') {
    return {
      ok: false,
      code: 'scheduler_not_activated',
      executed: false,
      providerRequests: 0,
      message: 'The UGC scheduler route is not activated.',
    };
  }
  return { ok: true, executed: false, providerRequests: 0 };
}

function schedulerHttpResult(env = process.env) {
  const activation = schedulerActivation(env);
  if (!activation.ok) {
    return { status: 403, body: { success: false, code: activation.code, executed: false, providerRequests: 0 } };
  }
  return {
    status: 403,
    body: {
      success: false,
      code: 'provider_execution_disabled',
      executed: false,
      providerRequests: 0,
      message: 'The scheduler route is prepared. It does not submit a provider run.',
    },
  };
}

module.exports = {
  PROPOSED_INTERVAL_MS,
  evaluateScheduleEligibility,
  schedulerActivation,
  schedulerHttpResult,
};
