'use strict';

const { verifyProviderPreflight } = require('./providerPreflight');

const DEFAULT_LIMITS = Object.freeze({
  maxOperationUsd: 0.4,
  maxAccountDayUsd: 0.5,
  maxProviderDayUsd: 0.5,
  maxMonthlyFreeCreditUsd: 5,
  maxConcurrentExecutions: 1,
  minimumRemainingCreditUsd: 1,
});

function failure(code, message) {
  return { ok: false, code, message, providerRequests: 0 };
}

function money(value) {
  return Number(Number(value).toFixed(6));
}

function evaluateFinancialReadiness(input = {}) {
  const limits = { ...DEFAULT_LIMITS, ...(input.limits || {}) };
  const snapshot = input.preflight;
  if (!snapshot || snapshot.pricingModel !== 'PAY_PER_EVENT') {
    return failure('provider_charge_control_unverified', 'The provider pricing model is not verified.');
  }
  if (!snapshot.userId || !input.expectedAccountId || snapshot.userId !== input.expectedAccountId) {
    return failure('account_unverified', 'The provider account was not verified.');
  }
  const verified = verifyProviderPreflight(snapshot);
  if (!verified.ok) return failure('preflight_failed', 'The provider preflight did not establish a free-plan execution.');
  if (typeof snapshot.remainingUsd !== 'number') {
    return failure('preflight_failed', 'Remaining included credit was not supplied.');
  }
  if (!Number.isFinite(input.requestedUsd) || input.requestedUsd <= 0) {
    return failure('invalid_charge', 'The requested charge is not a positive amount.');
  }
  if (!Number.isFinite(input.unresolvedExposureUsd) || input.unresolvedExposureUsd < 0) {
    return failure('exposure_unverified', 'Historical unresolved exposure was not supplied.');
  }
  const reserved = Number.isFinite(input.concurrentReservedUsd) ? input.concurrentReservedUsd : null;
  if (reserved == null || reserved < 0) return failure('exposure_unverified', 'Concurrent reservations were not supplied.');
  // Daily caps stay on this ledger. Free credit counts every ledger, so a historical reservation and a
  // scheduled reservation cannot both spend the same remaining credit.
  const creditReserved = Number.isFinite(input.creditReservedUsd) ? input.creditReservedUsd : reserved;
  if (creditReserved < 0 || creditReserved + 1e-9 < reserved) {
    return failure('exposure_unverified', 'Combined reservations were not supplied.');
  }
  if (!Number.isInteger(input.concurrentExecutions) || input.concurrentExecutions < 0) {
    return failure('exposure_unverified', 'Concurrent execution count was not supplied.');
  }
  if (input.requestedUsd - limits.maxOperationUsd > 1e-9) {
    return failure('operation_cap', 'The requested charge exceeds the operation cap.');
  }
  const dayCommitment = money(reserved + input.requestedUsd);
  if (dayCommitment - limits.maxAccountDayUsd > 1e-9 || dayCommitment - limits.maxProviderDayUsd > 1e-9) {
    return failure('daily_cap', 'The requested charge exceeds the daily exposure cap.');
  }
  if (input.concurrentExecutions >= limits.maxConcurrentExecutions) {
    return failure('concurrent_execution_limit', 'Another execution is already reserved.');
  }
  const needed = money(input.unresolvedExposureUsd + creditReserved + input.requestedUsd + limits.minimumRemainingCreditUsd);
  if (snapshot.remainingUsd + 1e-9 < needed) {
    return failure('insufficient_included_credit', 'Included credit does not cover exposure, this charge, and the remaining buffer.');
  }
  if (snapshot.remainingUsd - limits.maxMonthlyFreeCreditUsd > 1e-9) {
    return failure('preflight_failed', 'Remaining credit cannot exceed the included monthly ceiling.');
  }
  return {
    ok: true,
    providerRequests: 0,
    limits,
    remainingUsd: snapshot.remainingUsd,
    unresolvedExposureUsd: input.unresolvedExposureUsd,
  };
}

module.exports = {
  DEFAULT_LIMITS,
  evaluateFinancialReadiness,
};
