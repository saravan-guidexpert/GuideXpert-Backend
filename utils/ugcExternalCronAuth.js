'use strict';

/**
 * Dedicated external UGC schedule authentication (cron-job.org).
 * UGC_EXTERNAL_CRON_SECRET is accepted only via Authorization: Bearer on
 * GET /api/cron/ugc-schedule (and the read-only auth verification route).
 * It must never be mixed into shared verifyCronSecret acceptable secrets.
 */

const crypto = require('crypto');
const { hasCronSecretConfigured, isValidCronSecret } = require('./cronSecret');

const PLACEHOLDER_RE = /your_|changeme|example|placeholder|replace_me|xxx+|todo/i;
const MIN_EXTERNAL_SECRET_LENGTH = 24;

function timingSafeEqualStrings(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function normalizeSecret(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isRejectedExternalSecretValue(value) {
  const normalized = normalizeSecret(value);
  if (!normalized) return true;
  if (normalized.length < MIN_EXTERNAL_SECRET_LENGTH) return true;
  if (PLACEHOLDER_RE.test(normalized)) return true;
  return false;
}

function configuredUgcExternalCronSecret(env = process.env) {
  const configured = normalizeSecret(env && env.UGC_EXTERNAL_CRON_SECRET);
  if (!configured || isRejectedExternalSecretValue(configured)) return null;
  return configured;
}

function hasUgcExternalCronSecretConfigured(env = process.env) {
  return Boolean(configuredUgcExternalCronSecret(env));
}

function extractBearerToken(req) {
  const authHeader = (req && (req.headers.authorization || req.headers.Authorization)) || '';
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  return token.length > 0 ? token : null;
}

function isValidUgcExternalCronSecret(providedKey, env = process.env) {
  const expected = configuredUgcExternalCronSecret(env);
  if (!expected || !providedKey || typeof providedKey !== 'string') return false;
  if (isRejectedExternalSecretValue(providedKey)) return false;
  return timingSafeEqualStrings(providedKey, expected);
}

function unauthorized(res) {
  return res.status(401).json({ success: false, message: 'Unauthorized' });
}

function notConfigured(res) {
  return res.status(500).json({ success: false, message: 'Cron not configured' });
}

/**
 * Dedicated-secret Bearer auth only. Used by the read-only verification endpoint.
 */
function verifyUgcExternalCronBearer(req, res, next) {
  if (!hasUgcExternalCronSecretConfigured()) {
    return notConfigured(res);
  }
  const bearer = extractBearerToken(req);
  if (!isValidUgcExternalCronSecret(bearer)) {
    return unauthorized(res);
  }
  console.log('[Cron] Authenticated request', {
    path: req.path,
    mode: 'ugc-external-bearer',
    userAgent: req.headers['user-agent'] || 'unknown',
  });
  return next();
}

/**
 * GET /api/cron/ugc-schedule access: shared Vercel cron secrets (all existing modes)
 * OR dedicated UGC_EXTERNAL_CRON_SECRET via Bearer only.
 */
function verifyUgcScheduleCronAccess(req, res, next) {
  const bearer = extractBearerToken(req);
  if (bearer && isValidUgcExternalCronSecret(bearer)) {
    console.log('[Cron] Authenticated request', {
      path: req.path,
      mode: 'ugc-external-bearer',
      userAgent: req.headers['user-agent'] || 'unknown',
    });
    return next();
  }

  if (!hasCronSecretConfigured()) {
    // External-only deployments can still schedule via the dedicated secret.
    if (hasUgcExternalCronSecretConfigured()) {
      return unauthorized(res);
    }
    console.error('[Cron] No cron secret — set GUIDEXPERT_CRON_SECRET, CRON_SECRET, or UGC_EXTERNAL_CRON_SECRET');
    return notConfigured(res);
  }

  const queryKey = req.query && req.query.key;
  const headerKey = req.headers['x-cron-key'];
  const providedKey = queryKey || headerKey || bearer;
  if (!isValidCronSecret(providedKey)) {
    return unauthorized(res);
  }

  const authMode = bearer && isValidCronSecret(bearer)
    ? 'bearer'
    : (headerKey ? 'x-cron-key' : 'query');
  console.log('[Cron] Authenticated request', {
    path: req.path,
    mode: authMode,
    userAgent: req.headers['user-agent'] || 'unknown',
  });
  return next();
}

function ugcExternalAuthVerificationResult() {
  return {
    success: true,
    code: 'ugc_external_cron_ok',
    executed: false,
    providerRequests: 0,
    openaiRequests: 0,
    apifyRequests: 0,
    mutations: false,
    message: 'UGC external cron authentication verified.',
  };
}

module.exports = {
  MIN_EXTERNAL_SECRET_LENGTH,
  timingSafeEqualStrings,
  isRejectedExternalSecretValue,
  configuredUgcExternalCronSecret,
  hasUgcExternalCronSecretConfigured,
  extractBearerToken,
  isValidUgcExternalCronSecret,
  verifyUgcExternalCronBearer,
  verifyUgcScheduleCronAccess,
  ugcExternalAuthVerificationResult,
};
