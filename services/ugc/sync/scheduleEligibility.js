'use strict';

const { MIN_SPACING_MS, expectedIntervalMs } = require('./cadence');

const PROPOSED_INTERVAL_MS = 86400000;

function evaluateScheduleEligibility(policy, authorization, now) {
  const clock = now instanceof Date ? now : new Date(now);
  if (!policy || policy.enabled !== true) return { ok: false, code: 'policy_disabled' };
  if (policy.paused === true) return { ok: false, code: 'automatic_paused' };
  if (policy.platform === 'youtube') return { ok: false, code: 'youtube_operational_restricted' };
  if (!authorization || authorization.scope !== 'recurring' || authorization.status !== 'active') {
    return { ok: false, code: 'recurring_authorization_required' };
  }
  if (String(authorization.accountId) !== String(policy.accountId)) {
    return { ok: false, code: 'authorization_account_mismatch' };
  }
  if (!(authorization.expiresAt instanceof Date) && typeof authorization.expiresAt !== 'string') {
    return { ok: false, code: 'authorization_expired' };
  }
  if (new Date(authorization.expiresAt).getTime() <= clock.getTime()) return { ok: false, code: 'authorization_expired' };
  if (authorization.startsAt && new Date(authorization.startsAt).getTime() > clock.getTime()) {
    return { ok: false, code: 'schedule_not_started' };
  }
  if (Number(authorization.remainingProfile) < 1 || Number(authorization.remainingContent) < 1) {
    return { ok: false, code: 'authorization_exhausted' };
  }
  const used = Number(authorization.maxProfileExecutions) - Number(authorization.remainingProfile);
  if (authorization.continuationApproved === false && used >= 1) {
    return { ok: false, code: 'first_occurrence_review_required' };
  }
  if (policy && policy.cadence === 'twice_daily_ist' && authorization.cadence !== 'twice_daily_ist') {
    return { ok: false, code: 'schedule_outside_authorization' };
  }
  if (authorization.cadence === 'twice_daily_ist') {
    if (policy.cadence !== 'twice_daily_ist') return { ok: false, code: 'schedule_outside_authorization' };
    if (authorization.intervalMs !== MIN_SPACING_MS) return { ok: false, code: 'schedule_outside_authorization' };
    if (Number(policy.profileIntervalMs) < MIN_SPACING_MS || Number(policy.contentIntervalMs) < MIN_SPACING_MS) {
      return { ok: false, code: 'schedule_outside_authorization' };
    }
    return { ok: true };
  }
  if (authorization.cadence && expectedIntervalMs(authorization.cadence) !== authorization.intervalMs) {
    return { ok: false, code: 'schedule_outside_authorization' };
  }
  if (!Number.isFinite(authorization.intervalMs) || authorization.intervalMs < PROPOSED_INTERVAL_MS) {
    return { ok: false, code: 'schedule_outside_authorization' };
  }
  if (Number(policy.profileIntervalMs) < authorization.intervalMs || Number(policy.contentIntervalMs) < authorization.intervalMs) {
    return { ok: false, code: 'schedule_outside_authorization' };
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
