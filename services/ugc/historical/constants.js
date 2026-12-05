'use strict';

/**
 * Limits and vocabulary for the optional historical collection.
 *
 * Nothing here raises the ordinary five-item rule. A historical collection is its own operation
 * (`instagram_content_history`). It has no spending limit or authorization amount: the ledger records what each
 * batch costs, and the only bounds are post ceilings and the provider's own limits.
 */
const { PRIMARY_ACTOR, START_USD, POST_EVENT_USD, MAX_HISTORY_ITEMS } = require('../providers/instagram/adapter');

const STATUSES = Object.freeze([
  'requested',
  'awaiting_verification',
  'awaiting_cost_approval',
  'authorized',
  'queued',
  'collecting',
  'ingesting',
  'partially_completed',
  'completed',
  'budget_exhausted',
  'failed',
  'cancelled',
]);

// A job in one of these stages may still make a provider request. Only one is allowed per account.
const ACTIVE_STATUSES = Object.freeze([
  'requested',
  'awaiting_verification',
  'awaiting_cost_approval',
  'authorized',
  'queued',
  'collecting',
  'ingesting',
]);

const TERMINAL_STATUSES = Object.freeze(STATUSES.filter((status) => !ACTIVE_STATUSES.includes(status)));

// Stages the dispatcher may advance. The other active stages wait for an operator.
const RUNNABLE_STATUSES = Object.freeze(['authorized', 'queued', 'collecting', 'ingesting']);

const OPERATION = 'instagram_content_history';
const LEDGER_PROVIDER = `${PRIMARY_ACTOR}#historical`;

const CHUNK_ITEMS = MAX_HISTORY_ITEMS;
// The newest posts only. A larger profile is collected up to this ceiling and reported as partial.
const MAX_POSTS = 5000;
// A batch after the first re-reads a small window of already stored posts because the provider checkpoint is a date.
const OVERLAP_ALLOWANCE_ITEMS = 5;
const LEASE_MS = 90000;
const MAX_CHUNKS = Math.ceil(MAX_POSTS / CHUNK_ITEMS) + 10;

function round6(value) {
  return Number(Number(value).toFixed(6));
}

module.exports = {
  STATUSES,
  ACTIVE_STATUSES,
  TERMINAL_STATUSES,
  RUNNABLE_STATUSES,
  OPERATION,
  LEDGER_PROVIDER,
  CHUNK_ITEMS,
  MAX_POSTS,
  OVERLAP_ALLOWANCE_ITEMS,
  LEASE_MS,
  MAX_CHUNKS,
  START_USD,
  POST_EVENT_USD,
  round6,
};
