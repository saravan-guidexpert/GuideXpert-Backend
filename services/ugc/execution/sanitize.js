'use strict';

function boundedToken(value, max) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || text.length > max || !/^[A-Za-z0-9._:-]+$/.test(text)) return null;
  return text;
}

function sanitizeError(err, secrets = []) {
  const code = err && typeof err.code === 'string' && err.code ? err.code.slice(0, 80) : 'provider_failure';
  let message = err && err.message ? String(err.message) : 'The provider request failed.';
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) message = message.split(secret).join('[redacted]');
  }
  message = message.replace(/bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'bearer [redacted]');
  message = message.replace(/(api[_-]?key|token|key)=([^&\s]+)/gi, '$1=[redacted]');
  message = message.replace(/https?:\/\/\S+/gi, '[url]');
  const httpStatus = Number.isInteger(err && err.httpStatus) ? err.httpStatus : null;
  const submission = err && (err.submission === 'rejected' || err.submission === 'ambiguous') ? err.submission : null;
  return {
    code,
    message: message.slice(0, 300),
    httpStatus,
    providerErrorType: boundedToken(err && err.providerErrorType, 80),
    requestId: boundedToken(err && err.requestId, 80),
    operation: boundedToken(err && err.operation, 40),
    retryable: Boolean(err && err.retryable === true),
    submission,
  };
}

module.exports = { sanitizeError };
