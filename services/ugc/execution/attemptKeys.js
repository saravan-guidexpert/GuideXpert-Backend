'use strict';

const UgcProviderExecution = require('../../../models/UgcProviderExecution');

/**
 * One logical operation can need more than one provider submission, for example after the provider answered 429
 * and created nothing. Each submission has its own idempotency key: the base key for the first, then `:r1`, `:r2`.
 */
function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function findAttempts(baseKey) {
  return UgcProviderExecution.find({
    idempotencyKey: { $regex: `^${escapeRegex(baseKey)}(:r\\d+)?$` },
  }).sort({ createdAt: 1 }).lean();
}

function keyForAttempt(baseKey, attemptNumber) {
  return attemptNumber === 0 ? baseKey : `${baseKey}:r${attemptNumber}`;
}

/**
 * The key to use for a new request. A running or finished attempt is reused, so a repeated click or a replay never
 * submits twice. An attempt that ended as failed or cancelled gets a new key: an ambiguous or timed-out submission
 * is not "failed", it stays active, so it is never duplicated by this.
 */
async function currentAttemptKey(baseKey) {
  const attempts = await findAttempts(baseKey);
  if (attempts.length === 0) return { key: baseKey, attempts: 0, last: null };
  const last = attempts[attempts.length - 1];
  if (last.status === 'failed' || last.status === 'cancelled') {
    return { key: keyForAttempt(baseKey, attempts.length), attempts: attempts.length, last };
  }
  return { key: last.idempotencyKey, attempts: attempts.length, last };
}

module.exports = { findAttempts, keyForAttempt, currentAttemptKey };
