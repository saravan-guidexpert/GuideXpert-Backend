'use strict';

const { round6 } = require('./constants');

function reportedCoverage(reported, collected) {
  if (!Number.isInteger(reported)) return 'unknown';
  const tolerance = Math.max(2, Math.ceil(reported * 0.02));
  const delta = collected - reported;
  if (Math.abs(delta) <= tolerance) return 'matches';
  return delta < 0 ? 'fewer' : 'more';
}

function remainingUsd(job) {
  const budget = job.budget || {};
  const authorized = job.authorization && job.authorization.maxAuthorizedUsd;
  if (typeof authorized !== 'number') return null;
  return Math.max(0, round6(authorized - Number(budget.spentUsd || 0) - Number(budget.unresolvedUsd || 0) - Number(budget.reservedUsd || 0)));
}

/**
 * Coverage is reported as evidence, never as a bare percentage. A feed that ended is described against the
 * provider-reported count; a collection that stopped early is described as incomplete.
 */
function describeCoverage(job) {
  const reported = job.providerReportedPosts;
  const collected = Number(job.progress && job.progress.retrievedUnique || 0);
  const finished = ['completed', 'partially_completed', 'budget_exhausted', 'failed', 'cancelled'].includes(job.status);
  if (job.stopReason === 'item_ceiling_reached' || job.stopReason === 'batch_limit_reached') {
    return {
      state: 'stopped_at_ceiling',
      percent: null,
      message: `Collection stopped at its post ceiling after ${collected} public posts. Older public posts were not requested. This is not a complete collection.`,
    };
  }
  if (job.stopReason === 'checkpoint_stalled' || job.stopReason === 'checkpoint_unavailable') {
    return {
      state: 'checkpoint_incomplete',
      percent: null,
      message: `The provider checkpoint could not advance safely after ${collected} public posts, so the collection stopped incomplete. Continuing would repeat posts already stored or skip a day that holds more posts than one batch can return.`,
    };
  }
  if (!job.exhausted) {
    const percent = Number.isInteger(reported) && reported > 0 ? Math.min(99, Math.floor((collected / reported) * 100)) : null;
    return {
      state: finished ? 'stopped_before_exhaustion' : 'in_progress',
      percent: finished ? null : percent,
      message: finished
        ? `Collection stopped before the provider's feed ended. ${collected} public posts are stored; older posts may remain uncollected.`
        : `${collected} public posts stored so far. The provider's feed has not ended.`,
    };
  }
  if (!Number.isInteger(reported)) {
    return { state: 'exhausted_without_reported_count', percent: null, message: `The provider's feed ended after ${collected} public posts. No reported count was available to compare.` };
  }
  const delta = collected - reported;
  if (reportedCoverage(reported, collected) === 'matches') {
    return {
      state: 'exhausted_matches_reported',
      percent: null,
      message: `The provider's feed ended after ${collected} public posts, within normal variance of the reported ${reported}. This is the provider's end-of-feed signal, not a guarantee of every post.`,
    };
  }
  if (delta < 0) {
    return {
      state: 'exhausted_fewer_than_reported',
      percent: null,
      message: `The provider's feed ended after ${collected} public posts, ${Math.abs(delta)} fewer than the reported ${reported}. Private, archived, deleted or restricted posts, or a profile count that includes them, can explain the difference. No post was invented to close the gap.`,
    };
  }
  return {
    state: 'exhausted_more_than_reported',
    percent: null,
    message: `The provider's feed returned ${collected} public posts, ${delta} more than the reported ${reported}. Collaborator posts or a lagging profile count can explain the difference.`,
  };
}

function present(job, options = {}) {
  if (!job) return null;
  const progress = job.progress || {};
  const budget = job.budget || {};
  const authorized = job.authorization && typeof job.authorization.maxAuthorizedUsd === 'number'
    ? job.authorization.maxAuthorizedUsd
    : null;
  const scope = job.estimate && Number.isInteger(job.estimate.scopeItems) ? job.estimate.scopeItems : null;
  const collected = Number(progress.retrievedUnique || 0);
  const alreadyCollected = job.estimate && Number(job.estimate.alreadyCollected || 0);
  const estimatedRemaining = scope == null ? null : Math.max(0, scope - Math.max(0, collected - alreadyCollected));
  return {
    id: String(job._id),
    accountId: String(job.accountId),
    status: job.status,
    stageHistory: (job.stageHistory || []).map((row) => ({ status: row.status, at: row.at, note: row.note || '' })),
    resumedFromId: job.resumedFromId ? String(job.resumedFromId) : null,
    providerReportedPosts: job.providerReportedPosts == null ? null : job.providerReportedPosts,
    reportedAt: job.reportedAt || null,
    estimate: job.estimate || null,
    credit: job.credit || null,
    authorization: authorized == null
      ? null
      : {
        maxAuthorizedUsd: authorized,
        maxItems: job.authorization.maxItems,
        approvedAt: job.authorization.approvedAt || null,
        creditRemainingUsdAtApproval: job.authorization.creditRemainingUsd == null ? null : job.authorization.creditRemainingUsd,
      },
    spend: {
      currentUsd: round6(Number(budget.spentUsd || 0)),
      unresolvedUsd: round6(Number(budget.unresolvedUsd || 0)),
      reservedUsd: round6(Number(budget.reservedUsd || 0)),
      remainingAuthorizedUsd: remainingUsd(job),
      basis: 'Provider-reported charges for finished batches. An unknown charge is counted at its cap, not as zero.',
    },
    progress: {
      retrieved: Number(progress.retrieved || 0),
      stored: collected,
      newlyStored: Number(progress.newlyStored || 0),
      previouslyExisting: Number(progress.previouslyExisting || 0),
      duplicates: Number(progress.duplicates || 0),
      failed: Number(progress.failed || 0),
      collaboratorContent: Number(progress.collaboratorContent || 0),
      batchesCompleted: Number(progress.batchesCompleted || 0),
      batchesFailed: Number(progress.batchesFailed || 0),
      estimatedRemaining,
      oldestPublishedAt: progress.oldestPublishedAt || null,
      newestPublishedAt: progress.newestPublishedAt || null,
    },
    coverage: describeCoverage(job),
    checkpoint: job.checkpoint
      ? {
        olderThanDate: job.checkpoint.olderThanDate || null,
        oldestPublishedAt: job.checkpoint.oldestPublishedAt || null,
        batchIndex: Number(job.checkpoint.batchIndex || 0),
        savedAt: job.checkpoint.savedAt || null,
      }
      : null,
    inFlight: job.currentChunk ? { batchIndex: job.currentChunk.index, items: job.currentChunk.limit } : null,
    exhausted: job.exhausted === true,
    exhaustionEvidence: job.exhaustionEvidence || null,
    stopReason: job.stopReason || null,
    error: job.error && job.error.code ? { code: job.error.code, message: job.error.message } : null,
    cancelRequested: Boolean(job.cancelRequestedAt),
    classification: {
      state: 'queued',
      message: 'Historical posts are stored first, then queued for video genre classification. The genre screen shows the status. Classification runs under the existing spend caps.',
    },
    createdAt: job.createdAt || null,
    updatedAt: job.updatedAt || null,
    completedAt: job.completedAt || null,
    ...(options.extra || {}),
  };
}

module.exports = { present, describeCoverage, remainingUsd, reportedCoverage };
