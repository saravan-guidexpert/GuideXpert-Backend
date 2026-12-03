'use strict';

function classifyProviderError(error) {
  const status = Number(error && error.status);
  const message = String((error && (error.message || error.reason)) || '').toLowerCase();
  if (status === 400 && message.includes('api key')) return { code: 'invalid_api_key', retry: false };
  if (message.includes('api_key_invalid') || message.includes('api key not valid')) {
    return { code: 'invalid_api_key', retry: false };
  }
  if (message.includes('quota') || message.includes('resource_exhausted')) return { code: 'quota_exhausted', retry: false };
  if (status === 429 || message.includes('rate limit')) return { code: 'rate_limit', retry: false };
  if (message.includes('timeout') || message.includes('timed out') || status === 504) {
    return { code: 'timeout', retry: false };
  }
  if (message.includes('ambiguous') || message.includes('incomplete')) {
    return { code: 'ambiguous_completion', retry: false };
  }
  if (status === 500 || status === 503) return { code: 'temporary_failure', retry: false };
  return { code: 'unknown', retry: false };
}

module.exports = { classifyProviderError };
