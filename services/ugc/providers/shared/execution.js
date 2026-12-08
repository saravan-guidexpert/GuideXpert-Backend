'use strict';

const { hostedSideEffectsBlocked } = require('../../../../config/deploymentRuntime');

const { providerError } = require('./errors');

function assertLiveProviderAllowed(env = process.env) {
  if (!env || hostedSideEffectsBlocked(env) || env.UGC_ENABLED !== 'true' || env.UGC_PROVIDER_EXECUTION_ENABLED !== 'true') {
    throw providerError('provider_execution_disabled', 'Provider execution is disabled.', { retryable: false });
  }
}

function createLiveTransport(env = process.env) {
  assertLiveProviderAllowed(env);
  return async function liveRequest(options) {
    const headers = { Accept: 'application/json', ...(options.headers || {}) };
    let response;
    try {
      response = await fetch(options.url, {
        method: options.method || 'GET',
        signal: options.signal,
        headers,
        body: options.body == null ? undefined : JSON.stringify(options.body),
      });
    } catch (err) {
      const timedOut = err && (err.name === 'AbortError' || err.code === 'timeout' || /timeout/i.test(err.message || ''));
      throw providerError(
        timedOut ? 'network_timeout' : 'temporary_provider_failure',
        'The provider request did not complete.',
        { retryable: false }
      );
    }
    const text = await response.text();
    let body = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        throw providerError('invalid_provider_response', 'The provider returned a response that could not be read.', { retryable: false });
      }
    }
    return {
      status: response.status,
      retryAfterMs: retryAfter(response.headers.get('retry-after')),
      body,
    };
  };
}

function retryAfter(value) {
  if (value == null || value === '') return null;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.round(seconds * 1000);
}

module.exports = {
  assertLiveProviderAllowed,
  createLiveTransport,
};
