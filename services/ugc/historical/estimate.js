'use strict';

const crypto = require('crypto');
const {
  CHUNK_ITEMS,
  MAX_POSTS,
  OVERLAP_ALLOWANCE_ITEMS,
  CHUNK_CAP_MARGIN,
  MIN_AUTHORIZED_USD,
  MAX_AUTHORIZED_USD,
  ESTIMATE_MARGIN,
  START_USD,
  POST_EVENT_USD,
  round6,
  ceilCent,
} = require('./constants');

const BASIS = Object.freeze({
  kind: 'estimate',
  note: 'Calculated from the per-event prices measured on the free plan. It is not a charge and not a billing cap.',
  runStartUsd: START_USD,
  perPostUsd: POST_EVENT_USD,
});

/**
 * Cost of one provider batch. The provider-enforced `maxTotalChargeUsd` is this estimate with a margin, never
 * more than what the authorization still allows.
 */
function batchEstimateUsd(items) {
  return round6(START_USD + POST_EVENT_USD * items);
}

function batchCapUsd(items) {
  return round6(START_USD + POST_EVENT_USD * items * CHUNK_CAP_MARGIN);
}

function scopeFor(reportedPosts, alreadyCollected = 0) {
  if (!Number.isInteger(reportedPosts) || reportedPosts < 0) return { known: false, items: null, cappedByCeiling: false };
  const remaining = Math.max(0, reportedPosts - Math.max(0, alreadyCollected));
  return { known: true, items: Math.min(remaining, MAX_POSTS), cappedByCeiling: remaining > MAX_POSTS };
}

/**
 * The estimate an operator approves. It is deterministic for one reported total, so the fingerprint proves the
 * operator saw the same figures that the server later authorizes.
 */
function estimateCollection({ reportedPosts, alreadyCollected = 0 }) {
  const scope = scopeFor(reportedPosts, alreadyCollected);
  if (!scope.known) {
    return {
      ok: false,
      code: 'post_count_unavailable',
      message: 'The provider did not report a post count, so a scope and cost cannot be estimated.',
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
  const recommended = Math.min(MAX_AUTHORIZED_USD, Math.max(MIN_AUTHORIZED_USD, ceilCent(estimatedUsd * ESTIMATE_MARGIN)));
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
    recommendedAuthorizationUsd: recommended,
    minAuthorizationUsd: MIN_AUTHORIZED_USD,
    maxAuthorizationUsd: MAX_AUTHORIZED_USD,
    // Stops a runaway provider feed even when the budget would still allow more.
    maxItems: Math.min(MAX_POSTS, Math.ceil(scope.items * 1.25) + 25),
  };
  estimate.fingerprint = crypto
    .createHash('sha256')
    .update(JSON.stringify([estimate.providerReportedPosts, estimate.alreadyCollected, estimate.scopeItems, estimate.batches, estimate.estimatedUsd, estimate.recommendedAuthorizationUsd]))
    .digest('hex')
    .slice(0, 24);
  return { ok: true, estimate };
}

/**
 * The next batch, sized to what the authorization still allows. Returns null when not even one post fits.
 */
function planNextBatch(job) {
  const budget = job.budget || {};
  const authorized = job.authorization && job.authorization.maxAuthorizedUsd;
  const used = Number(budget.spentUsd || 0) + Number(budget.unresolvedUsd || 0) + Number(budget.reservedUsd || 0);
  const remainingUsd = round6(Number(authorized || 0) - used);
  const itemsLeft = Math.max(0, Number(job.authorization && job.authorization.maxItems || 0) - Number(job.progress && job.progress.retrievedUnique || 0));
  const affordable = Math.floor((remainingUsd - START_USD) / (POST_EVENT_USD * CHUNK_CAP_MARGIN) + 1e-9);
  const limit = Math.min(CHUNK_ITEMS, itemsLeft, affordable);
  if (!Number.isInteger(limit) || limit < 1) {
    return { ok: false, code: itemsLeft < 1 ? 'item_ceiling_reached' : 'budget_exhausted', remainingUsd, itemsLeft };
  }
  return {
    ok: true,
    limit,
    capUsd: Math.min(batchCapUsd(limit), remainingUsd),
    estimatedUsd: batchEstimateUsd(limit),
    remainingUsd,
  };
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
  batchCapUsd,
  estimateCollection,
  planNextBatch,
  checkpointDate,
  scopeFor,
};
