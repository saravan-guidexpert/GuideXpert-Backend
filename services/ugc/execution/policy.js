'use strict';

const { providerError } = require('../providers/shared/errors');

function createBudgetPolicy({ dailyLimitUsd, dailyQuotaUnits }) {
  if (typeof dailyLimitUsd !== 'number' || !Number.isFinite(dailyLimitUsd) || dailyLimitUsd < 0) {
    throw providerError('budget_restriction', 'A daily spending limit is required.', { retryable: false });
  }
  if (typeof dailyQuotaUnits !== 'number' || !Number.isFinite(dailyQuotaUnits) || dailyQuotaUnits < 0) {
    throw providerError('budget_restriction', 'A daily quota limit is required.', { retryable: false });
  }
  return Object.freeze({
    dailyLimitUsd,
    dailyQuotaUnits,
    source: 'caller',
  });
}

// Permanent unrestricted-financial mode. It carries no limits: the ledger only records.
function unrestrictedBudgetPolicy() {
  return Object.freeze({
    dailyLimitUsd: null,
    dailyQuotaUnits: null,
    unrestricted: true,
    source: 'caller',
  });
}

function assertBudgetPolicy(policy) {
  if (!policy || policy.source !== 'caller' || !Object.isFrozen(policy)) {
    throw providerError('budget_restriction', 'A trusted budget policy is required.', { retryable: false });
  }
  return policy;
}

module.exports = {
  createBudgetPolicy,
  unrestrictedBudgetPolicy,
  assertBudgetPolicy,
};
