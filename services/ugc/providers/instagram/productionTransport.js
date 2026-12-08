'use strict';

const { hostedSideEffectsBlocked } = require('../../../../config/deploymentRuntime');

const { providerError } = require('../shared/errors');
const { PRIMARY_ACTOR, FALLBACK_ACTOR } = require('../../../../feasibility/instagram/normalize');

function retryAfter(value) {
  if (value == null || value === '') return null;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.round(seconds * 1000);
}

function actorPathId(actorId) {
  return String(actorId).replace('/', '~');
}

function instagramAllowed(path, actorId) {
  const acts = `/acts/${actorPathId(actorId)}/runs`;
  return path === acts
    || path.startsWith('/actor-runs/')
    || path.startsWith('/datasets/');
}

async function readResponse(response) {
  const text = await response.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      throw providerError('invalid_provider_response', 'The provider returned a response that could not be read.', { retryable: false });
    }
  }
  const requestId = response.headers.get('x-apify-request-id') || response.headers.get('x-request-id');
  return {
    status: response.status,
    retryAfterMs: retryAfter(response.headers.get('retry-after')),
    requestId: typeof requestId === 'string' ? requestId : null,
    body,
  };
}

/**
 * Production Instagram Apify transport (path/query shape expected by createInstagramAdapter).
 * YouTube is intentionally not included — Gemini/YouTube live stay disabled for this deploy.
 */
function createProductionInstagramTransport(env = process.env, fetchImpl = fetch, requestTimeoutMs = 20000) {
  if (hostedSideEffectsBlocked(env)) {
    throw providerError('provider_execution_disabled', 'Provider execution is disabled in this deployment.', { retryable: false });
  }
  const token = env && env.APIFY_API_TOKEN;
  const actorId = env && env.UGC_INSTAGRAM_PRIMARY_ACTOR;
  if (!token || !actorId) {
    throw providerError('invalid_configuration', 'Instagram provider configuration is incomplete.', { retryable: false });
  }
  if (actorId === FALLBACK_ACTOR) {
    throw providerError('fallback_disabled', 'The Instagram fallback provider is disabled.', { retryable: false });
  }
  if (actorId !== PRIMARY_ACTOR) {
    throw providerError('invalid_configuration', 'Only the primary Instagram actor is permitted.', { retryable: false });
  }

  return {
    async instagramRequest(options) {
      const path = String(options && options.path || '');
      if (!instagramAllowed(path, actorId) || (options.query && Object.prototype.hasOwnProperty.call(options.query, 'token'))) {
        throw providerError('unauthorized_operation', 'That Instagram request is outside the production allowlist.', { retryable: false });
      }
      const url = new URL(`https://api.apify.com/v2${path}`);
      const query = options.query || {};
      for (const [name, value] of Object.entries(query)) {
        if (value != null) url.searchParams.set(name, String(value));
      }
      let response;
      try {
        response = await fetchImpl(url, {
          method: options.method || 'GET',
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${token}`,
            ...(options.body != null ? { 'Content-Type': 'application/json' } : {}),
            ...(options.headers || {}),
          },
          body: options.body == null ? undefined : JSON.stringify(options.body),
          signal: AbortSignal.timeout(requestTimeoutMs),
        });
      } catch (err) {
        const timedOut = err && (err.name === 'AbortError' || err.name === 'TimeoutError' || err.code === 'timeout');
        throw providerError(
          timedOut ? 'network_timeout' : 'temporary_provider_failure',
          'The provider request did not complete.',
          { retryable: false }
        );
      }
      return readResponse(response);
    },
  };
}

module.exports = {
  createProductionInstagramTransport,
};
