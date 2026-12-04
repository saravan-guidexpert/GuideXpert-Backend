/**
 * Cron auth for /api/cron/* — supports a dedicated name if CRON_SECRET is used elsewhere.
 * Accepts either GUIDEXPERT_CRON_SECRET or CRON_SECRET (both may be set; request must match one).
 * UGC_EXTERNAL_CRON_SECRET is intentionally excluded; see utils/ugcExternalCronAuth.js.
 */

const crypto = require('crypto');

function timingSafeEqualStrings(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function getAcceptableCronSecrets() {
  const raw = [process.env.GUIDEXPERT_CRON_SECRET, process.env.CRON_SECRET].filter(Boolean);
  return [...new Set(raw)];
}

function hasCronSecretConfigured() {
  return getAcceptableCronSecrets().length > 0;
}

/** For ?key= on internal fetch — prefers GUIDEXPERT_CRON_SECRET when set. */
function getCronSecretForOutboundPing() {
  return process.env.GUIDEXPERT_CRON_SECRET || process.env.CRON_SECRET || null;
}

function isValidCronSecret(providedKey) {
  if (!providedKey || typeof providedKey !== 'string') return false;
  const acceptable = getAcceptableCronSecrets();
  for (const secret of acceptable) {
    if (timingSafeEqualStrings(providedKey, secret)) return true;
  }
  return false;
}

module.exports = {
  timingSafeEqualStrings,
  getAcceptableCronSecrets,
  hasCronSecretConfigured,
  getCronSecretForOutboundPing,
  isValidCronSecret,
};
