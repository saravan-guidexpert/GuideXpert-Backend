'use strict';

const { providerError } = require('../providers/shared/errors');
const { assertLiveProviderAllowed } = require('../providers/shared/execution');

function createLiveExecutionEngine(env = process.env) {
  assertLiveProviderAllowed(env);
  throw providerError('provider_execution_disabled', 'Durable live execution is not wired in this phase.', { retryable: false });
}

module.exports = { createLiveExecutionEngine };
