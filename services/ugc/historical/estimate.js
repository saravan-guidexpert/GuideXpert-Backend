'use strict';

const {
  CHUNK_ITEMS,
  MAX_POSTS,
  OVERLAP_ALLOWANCE_ITEMS,
  START_USD,
  POST_EVENT_USD,
  round6,
} = require('./constants');

const BASIS = Object.freeze({
  kind: 'estimate',
  note: 'Calculated from the per-event prices measured on the free plan. It is not a charge and not a billing cap.',
  runStartUsd: START_USD,
  perPostUsd: POST_EVENT_USD,
});

/** Informational cost of one provider batch. It is recorded in the ledger; it never limits a batch. */
function batchEstimateUsd(items) {
  return round6(START_USD + POST_EVENT_USD * items);
}

function scopeFor(reportedPosts, alreadyCollected = 0) {
  if (!Number.isInteger(reportedPosts) || reportedPosts < 0) return { known: false, items: null, cappedByCeiling: false };
  const remaining = Math.max(0, reportedPosts - Math.max(0, alreadyCollected));
  return { known: true, items: Math.min(remaining, MAX_POSTS), cappedByCeiling: remaining > MAX_POSTS };
}

/**
 * The scope an operator confirms: how many posts and batches a collection is expected to take. The dollar figure
 * is informational only.
 */
function estimateCollection({ reportedPosts, alreadyCollected = 0 }) {
  const scope = scopeFor(reportedPosts, alreadyCollected);
  if (!scope.known) {
    return {
      ok: true,
      estimate: {
        basis: BASIS,
        mode: 'discovery',
        providerReportedPosts: null,
        alreadyCollected: Math.max(0, alreadyCollected),
        scopeItems: null,
        scopeCappedByCeiling: false,
        maxPostsCeiling: MAX_POSTS,
        batchItems: CHUNK_ITEMS,
        batches: null,
        overlapAllowanceItems: null,
        estimatedUsd: null,
        maxItems: Math.max(0, MAX_POSTS - alreadyCollected),
      },
    };
  }
  if (scope.items === 0) {
    return alreadyCollected > 0
      ? { ok: false, code: 'nothing_remaining', message: 'The stored posts already reach the provider-reported count.' }
      : { ok: false, code: 'no_public_posts', message: 'The provider reports no public posts for this account.' };
  }
  const chunks = Math.ceil(scope.items / CHUNK_ITEMS);
  const overlapItems = (chunks - 1) * OVERLAP_ALLOWANCE_ITEMS;
  const estimatedUsd = round6(chunks * START_USD + (scope.items + overlapItems) * POST_EVENT_USD);
  const estimate = {
    basis: BASIS,
    providerReportedPosts: reportedPosts,
    alreadyCollected: Math.max(0, alreadyCollected),
    scopeItems: scope.items,
    scopeCappedByCeiling: scope.cappedByCeiling,
    maxPostsCeiling: MAX_POSTS,
    batchItems: CHUNK_ITEMS,
    batches: chunks,
    overlapAllowanceItems: overlapItems,
    estimatedUsd,
    // Stops a runaway provider feed even when the budget would still allow more.
    maxItems: Math.min(MAX_POSTS, Math.ceil(scope.items * 1.25) + 25),
  };
  return { ok: true, estimate };
}

/**
 * The next batch. Only the post ceiling bounds it: a batch is never sized or refused by a dollar amount.
 * Returns a stop reason when the item ceiling is reached.
 */
function planNextBatch(job) {
  const itemsLeft = Math.max(0, Number(job.authorization && job.authorization.maxItems || 0) - Number(job.progress && job.progress.retrievedUnique || 0));
  const limit = Math.min(CHUNK_ITEMS, itemsLeft);
  if (!Number.isInteger(limit) || limit < 1) {
    return { ok: false, code: 'item_ceiling_reached', itemsLeft };
  }
  return { ok: true, limit, estimatedUsd: batchEstimateUsd(limit), itemsLeft };
}

/**
 * The provider checkpoint is a calendar date. Moving it one day past the oldest stored post re-reads that
 * day instead of risking a gap, and persistence removes the repeats.
 */
function checkpointDate(oldestPublishedAt) {
  const time = new Date(oldestPublishedAt).getTime();
  if (!Number.isFinite(time)) return null;
  return new Date(time + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

module.exports = {
  BASIS,
  batchEstimateUsd,
  estimateCollection,
  planNextBatch,
  checkpointDate,
  scopeFor,
};
