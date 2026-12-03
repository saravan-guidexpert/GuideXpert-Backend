'use strict';

const { providerError } = require('../providers/shared/errors');
const { PLAN } = require('./plan');

const YOUTUBE_PATHS = new Set([
  '/youtube/v3/channels',
  '/youtube/v3/playlistItems',
  '/youtube/v3/videos',
]);

function retryAfter(value) {
  if (value == null || value === '') return null;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.round(seconds * 1000);
}

function instagramAllowed(path) {
  return path === `/acts/${PLAN.actor.replace('/', '~')}/runs`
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

function createValidationTransport({ authorization, env, fetchImpl, requestTimeoutMs = 20000 } = {}) {
  if (!authorization || authorization.ok !== true || authorization.live !== true) {
    throw providerError('provider_execution_disabled', 'Live validation transport is not authorized.', { retryable: false });
  }
  const token = env && env.APIFY_API_TOKEN;
  const youtubeKey = env && env.YOUTUBE_API_KEY;
  if (!token || !youtubeKey) {
    throw providerError('invalid_configuration', 'Provider credentials are incomplete.', { retryable: false });
  }
  const fetchFn = fetchImpl || fetch;

  async function send(url, options, headers) {
    const outbound = { ...headers };
    if (options.body != null && outbound['Content-Type'] == null && outbound['content-type'] == null) {
      outbound['Content-Type'] = 'application/json';
    }
    let response;
    try {
      response = await fetchFn(url, {
        method: options.method || 'GET',
        headers: outbound,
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
  }

  return {
    async instagramRequest(options) {
      const path = String(options && options.path || '');
      if (!instagramAllowed(path) || (options.query && Object.prototype.hasOwnProperty.call(options.query, 'token'))) {
        throw providerError('unauthorized_operation', 'That Instagram request is outside the validation plan.', { retryable: false });
      }
      const url = new URL(`https://api.apify.com/v2${path}`);
      const query = options.query || {};
      for (const [name, value] of Object.entries(query)) {
        if (value != null) url.searchParams.set(name, String(value));
      }
      return send(url, options, {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
        ...(options.headers || {}),
      });
    },
    async youtubeRequest(options) {
      const path = String(options && options.path || '');
      const query = options && options.query || {};
      if (!YOUTUBE_PATHS.has(path) || Object.prototype.hasOwnProperty.call(query, 'key')) {
        throw providerError('unauthorized_operation', 'That YouTube request is outside the metadata plan.', { retryable: false });
      }
      const url = new URL(`https://www.googleapis.com${path}`);
      for (const [name, value] of Object.entries(query)) {
        if (value != null) url.searchParams.set(name, String(value));
      }
      return send(url, options, {
        Accept: 'application/json',
        'X-Goog-Api-Key': youtubeKey,
      });
    },
  };
}

module.exports = { createValidationTransport, YOUTUBE_PATHS };
