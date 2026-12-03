'use strict';

function boundedToken(value, max) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || text.length > max || !/^[A-Za-z0-9._:-]+$/.test(text)) return null;
  return text;
}

class ProviderError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.retryable = options.retryable === true;
    this.retryAfterMs = options.retryAfterMs == null ? null : options.retryAfterMs;
    this.httpStatus = Number.isInteger(options.httpStatus) ? options.httpStatus : null;
    this.providerErrorType = boundedToken(options.providerErrorType, 80);
    this.requestId = boundedToken(options.requestId, 80);
    this.operation = boundedToken(options.operation, 40);
    this.submission = options.submission === 'rejected' || options.submission === 'ambiguous' ? options.submission : null;
  }
}

function providerError(code, message, options) {
  return new ProviderError(code, message, options);
}

module.exports = { ProviderError, providerError };
