'use strict';

const { providerError } = require('../providers/shared/errors');

const TERMINAL = new Set(['succeeded', 'failed', 'timed_out', 'ambiguous_submission', 'cancelled']);

const ALLOWED = {
  queued: new Set(['submitting', 'failed', 'cancelled']),
  submitting: new Set(['submitted', 'running', 'succeeded', 'failed', 'timed_out', 'ambiguous_submission']),
  submitted: new Set(['running', 'succeeded', 'failed', 'timed_out', 'ambiguous_submission']),
  running: new Set(['running', 'succeeded', 'failed', 'timed_out']),
  succeeded: new Set(),
  failed: new Set(),
  timed_out: new Set(),
  ambiguous_submission: new Set(),
  cancelled: new Set(),
};

function assertTransition(from, to, options = {}) {
  if (from === 'ambiguous_submission' && options.manual === true) {
    if (to === 'submitted' || to === 'failed' || to === 'cancelled') return;
  }
  if (from === 'timed_out' && options.manual === true && (to === 'failed' || to === 'cancelled')) return;
  if (!ALLOWED[from] || !ALLOWED[from].has(to)) {
    throw providerError('invalid_transition', 'That execution state change is not allowed.', { retryable: false });
  }
}

module.exports = {
  TERMINAL,
  ALLOWED,
  assertTransition,
};
