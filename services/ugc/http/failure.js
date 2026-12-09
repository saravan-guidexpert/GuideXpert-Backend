'use strict';

/**
 * Shared UGC request context and failure handling.
 *
 * - Every UGC request gets a validated correlation id (`x-request-id` is honoured only when it is a
 *   short, safe token) that is echoed in the response header and in every error body.
 * - Failures are classified (database timeout/unavailable, invalid input, provider, unexpected) and
 *   logged once as sanitized structured JSON. Stacks, payloads and credentials never reach the client.
 * - Existing UgcError codes and statuses, and the legacy `ugc_error` code for unexpected exceptions,
 *   are preserved so the frontend contract does not change.
 */

const crypto = require('crypto');
const { UgcError } = require('../errors');
const { isTransientMongoError, isQueryTimeLimitError } = require('../../../utils/mongoRetry');

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{8,64}$/;
const MAX_LOG_TEXT = 200;

function validRequestId(value) {
  return typeof value === 'string' && REQUEST_ID_PATTERN.test(value) ? value : null;
}

/** Attach `req.ugcContext` and the `X-Request-Id` header. Safe to apply more than once per request. */
function requestContext(req, res, next) {
  if (!req.ugcContext) {
    const requestId = validRequestId(req.get && req.get('x-request-id')) || crypto.randomUUID();
    req.ugcContext = { requestId, startedAt: Date.now() };
  }
  if (res.setHeader) {
    res.setHeader('X-Request-Id', req.ugcContext.requestId);
    res.setHeader('Access-Control-Expose-Headers', 'X-Request-Id');
  }
  next();
}

function sanitizeText(value) {
  return String(value == null ? '' : value)
    .replace(/mongodb(\+srv)?:\/\/[^\s'"]+/gi, 'mongodb://[redacted]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/(api[_-]?key|token|secret|password|authorization)(["'\s:=]+)[^\s,"'}]+/gi, '$1$2[redacted]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted]')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, '[host]')
    .replace(/\s+/g, ' ')
    .slice(0, MAX_LOG_TEXT);
}

function isProviderFailure(err) {
  const name = String(err && err.name || '');
  const code = String(err && err.code || '');
  return /Provider/i.test(name) || /^provider_/i.test(code) || err?.providerFailure === true;
}

function isInvalidInput(err) {
  const name = String(err && err.name || '');
  return name === 'CastError' || name === 'ValidationError' || name === 'BSONError' || name === 'BSONTypeError';
}

/** Returns { kind, status, code, message } for any thrown value. */
function classify(err) {
  if (err instanceof UgcError) {
    const status = Number(err.status) || 500;
    const kind = status === 401 || status === 403 ? 'authorization' : status >= 400 && status < 500 ? 'invalid_input' : 'unexpected';
    return { kind, status, code: err.code, message: err.message };
  }
  if (err && typeof err === 'object') {
    if (isQueryTimeLimitError(err)) {
      return { kind: 'database_timeout', status: 503, code: 'ugc_db_timeout', message: 'The data took too long to load. Please try again or narrow the filters.' };
    }
    if (isTransientMongoError(err)) {
      return { kind: 'database_unavailable', status: 503, code: 'ugc_db_unavailable', message: 'The database is temporarily unavailable. Please try again shortly.' };
    }
    if (isInvalidInput(err)) {
      return { kind: 'invalid_input', status: 400, code: 'ugc_invalid_input', message: 'The request contains an invalid value.' };
    }
    if (isProviderFailure(err)) {
      return { kind: 'provider', status: 502, code: 'ugc_provider_failed', message: 'The external provider could not complete the request.' };
    }
  }
  return { kind: 'unexpected', status: 500, code: 'ugc_error', message: 'The request could not be completed.' };
}

function routeOf(req) {
  const path = req.route && req.route.path ? String(req.route.path) : String(req.path || '');
  return `${req.baseUrl || ''}${path}`.slice(0, 160);
}

/** Single structured, sanitized log line. Never logs bodies, queries, headers or stacks. */
function logFailure(req, err, info, scope) {
  const ctx = req.ugcContext || {};
  const entry = {
    event: 'ugc_request_failed',
    requestId: ctx.requestId || null,
    scope: scope || 'ugc',
    method: req.method,
    route: routeOf(req),
    kind: info.kind,
    status: info.status,
    code: info.code,
    errorName: sanitizeText(err && err.name),
    errorCode: err && err.code != null ? sanitizeText(err.code) : null,
    mongoCode: err && Number.isInteger(err.code) ? err.code : null,
    durationMs: ctx.startedAt ? Date.now() - ctx.startedAt : null,
    adminId: req.admin && req.admin._id ? String(req.admin._id) : null,
    detail: info.kind === 'unexpected' || info.kind === 'provider' ? sanitizeText(err && err.message) : undefined,
  };
  const line = JSON.stringify(entry);
  if (info.status >= 500) console.error(line);
  else console.warn(line);
}

/** Send the classified error response. Replaces every router's local sendError. */
function sendUgcError(req, res, err, scope) {
  const info = classify(err);
  if (req && req.ugcContext === undefined) requestContext(req, res, () => {});
  logFailure(req, err, info, scope);
  if (res.headersSent) return undefined;
  if (info.status === 503) res.set('Retry-After', '5');
  return res.status(info.status).json({
    success: false,
    code: info.code,
    message: info.message,
    requestId: req.ugcContext ? req.ugcContext.requestId : null,
  });
}

/** Wrap an async route action so every failure goes through sendUgcError. */
function wrapHandler(scope) {
  return (action) => async (req, res) => {
    try {
      await action(req, res);
    } catch (err) {
      sendUgcError(req, res, err, scope);
    }
  };
}

/**
 * Reject nested or repeated query values (`?q=a&q=b`, `?q[x]=1`) before any handler reads them. Every UGC
 * endpoint accepts scalar query parameters only, so those shapes are a client error, not a server fault.
 */
function scalarQuery(req, res, next) {
  const query = req.query || {};
  for (const key of Object.keys(query)) {
    const value = query[key];
    if (value !== null && typeof value === 'object') {
      return sendUgcError(req, res, new UgcError('invalid_query', 400, 'Query parameters must be single values.'), 'ugc-query');
    }
  }
  return next();
}

module.exports = {
  requestContext,
  scalarQuery,
  sendUgcError,
  wrapHandler,
  classify,
  sanitizeText,
  validRequestId,
};
