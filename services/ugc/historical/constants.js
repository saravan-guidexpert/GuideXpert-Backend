'use strict';

/**
 * Limits and vocabulary for the optional historical collection.
 *
 * Nothing here raises the ordinary five-item rule. A historical collection is its own operation
 * (`instagram_content_history`) with its own authorization, its own budget ledger, and its own caps.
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
// The provider-enforced `maxTotalChargeUsd` for a batch is its estimate times this margin.
const CHUNK_CAP_MARGIN = 1.5;
const MIN_AUTHORIZED_USD = 0.01;
const MAX_AUTHORIZED_USD = 2;
const ESTIMATE_MARGIN = 1.25;
// Free-credit buffer that must remain after the whole authorization. Matches the platform financial rule.
const CREDIT_BUFFER_USD = 1;
const LEASE_MS = 90000;
const MAX_CHUNKS = Math.ceil(MAX_POSTS / CHUNK_ITEMS) + 10;

function round6(value) {
  return Number(Number(value).toFixed(6));
}

function ceilCent(value) {
  return Number((Math.ceil(Number(value) * 100 - 1e-9) / 100).toFixed(2));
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
  CHUNK_CAP_MARGIN,
  MIN_AUTHORIZED_USD,
  MAX_AUTHORIZED_USD,
  ESTIMATE_MARGIN,
  CREDIT_BUFFER_USD,
  LEASE_MS,
  MAX_CHUNKS,
  START_USD,
  POST_EVENT_USD,
  round6,
  ceilCent,
};
