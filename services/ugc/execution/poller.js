'use strict';

/**
 * One-shot polling entry. A future cron would call runOnce and return.
 * This module does not register a timer or a Vercel cron.
 */
function pollingDelay({ pollCount, pollIntervalMs, maxBackoffMs, retryAfterMs }) {
  const exponent = Math.max(0, Number(pollCount) - 1);
  const backoff = Math.min(pollIntervalMs * (2 ** exponent), maxBackoffMs);
  if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) return Math.max(backoff, retryAfterMs);
  return backoff;
}

function createPoller(engine) {
  if (!engine || typeof engine.pollDue !== 'function') {
    throw new Error('A durable execution engine is required.');
  }
  return {
    async runOnce(workerId) {
      return engine.pollDue({ workerId });
    },
  };
}

module.exports = {
  pollingDelay,
  createPoller,
};
