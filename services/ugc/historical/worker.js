'use strict';

const crypto = require('crypto');
const UgcCreator = require('../../../models/UgcCreator');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcContent = require('../../../models/UgcContent');
const UgcContentAssociation = require('../../../models/UgcContentAssociation');
const UgcHistoricalCollection = require('../../../models/UgcHistoricalCollection');
const UgcProviderExecution = require('../../../models/UgcProviderExecution');
const UgcSynchronization = require('../../../models/UgcSynchronization');
const { ACTIVE_SYNC_STATUSES } = require('../../../models/UgcSynchronization');
const { ingestExecution } = require('../ingestion/orchestrator');
const { markBaselineRecorded } = require('../onboarding/initialCollection');
const { planNextBatch, checkpointDate } = require('./estimate');
const { reportedCoverage } = require('./present');
const { historicalActivation } = require('./service');
const {
  OPERATION,
  RUNNABLE_STATUSES,
  LEASE_MS,
  MAX_CHUNKS,
  round6,
} = require('./constants');

const WAIT_MS = 5 * 60 * 1000;
const POLL_WAIT_MS = 20 * 1000;
const MAX_INGEST_ATTEMPTS = 3;
const MAX_RATE_LIMIT_RETRIES = 6;
const RATE_LIMIT_WAIT_MS = 5 * 60 * 1000;

function stage(status, note = '') {
  return { status, at: new Date(), actorId: null, note };
}

function metricDate(field) {
  if (!field || field.availability !== 'present' || !field.value) return null;
  const date = new Date(field.value);
  return Number.isNaN(date.getTime()) ? null : date;
}

async function claimJob(clock, input) {
  const now = clock();
  const token = crypto.randomBytes(12).toString('hex');
  return UgcHistoricalCollection.findOneAndUpdate(
    {
      ...(input.jobId ? { _id: input.jobId } : {}),
      status: { $in: RUNNABLE_STATUSES },
      $and: [
        { $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $lte: now } }] },
        { $or: [{ nextRunAt: null }, { nextRunAt: { $lte: now } }] },
      ],
    },
    { $set: { leaseToken: token, leaseExpiresAt: new Date(now.getTime() + LEASE_MS) } },
    { sort: { updatedAt: 1 }, new: true }
  ).lean();
}

function owned(job) {
  return { _id: job._id, leaseToken: job.leaseToken };
}

async function release(job, clock, patch = {}, delayMs = 0) {
  await UgcHistoricalCollection.updateOne(owned(job), {
    $set: { leaseToken: null, leaseExpiresAt: null, nextRunAt: new Date(clock().getTime() + delayMs), ...patch },
  });
}

async function moveTo(job, status, note) {
  if (job.status === status) return job;
  const updated = await UgcHistoricalCollection.findOneAndUpdate(
    { ...owned(job), status: job.status },
    { $set: { status }, $push: { stageHistory: stage(status, note) } },
    { new: true }
  ).lean();
  return updated || job;
}

async function finalize(job, clock, status, stopReason, error = null) {
  const updated = await UgcHistoricalCollection.findOneAndUpdate(
    { ...owned(job), currentChunk: null },
    {
      $set: {
        status,
        stopReason,
        completedAt: clock(),
        leaseToken: null,
        leaseExpiresAt: null,
        nextRunAt: null,
        error: error ? { code: error.code || stopReason, message: String(error.message || '').slice(0, 300) } : { code: null, message: null },
      },
      $push: { stageHistory: stage(status, stopReason) },
    },
    { new: true }
  ).lean();
  return { ok: Boolean(updated), outcome: 'finished', jobId: String(job._id), status: updated ? status : job.status, code: stopReason };
}

async function wait(job, clock, code, message, delayMs = WAIT_MS) {
  await release(job, clock, { error: { code, message } }, delayMs);
  return { ok: true, outcome: 'waiting', jobId: String(job._id), status: job.status, code };
}

async function releaseReservation(job, chunk) {
  return UgcHistoricalCollection.findOneAndUpdate(
    { ...owned(job), 'currentChunk.index': chunk.index },
    { $set: { currentChunk: null } },
    { new: true }
  ).lean();
}

async function planAndReserve(job, ctx, clock) {
  if (job.cancelRequestedAt) return finalize(job, clock, 'cancelled', 'cancelled_by_operator');
  if (job.exhausted) return finalize(job, clock, 'completed', 'feed_exhausted');
  if (Number(job.checkpoint && job.checkpoint.batchIndex || 0) >= MAX_CHUNKS) {
    return finalize(job, clock, 'partially_completed', 'batch_limit_reached');
  }
  const activeSync = await UgcSynchronization.findOne({ accountId: job.accountId, status: { $in: ACTIVE_SYNC_STATUSES } }).select('_id').lean();
  if (activeSync) {
    return wait(job, clock, 'synchronization_in_progress', 'Recurring synchronization is currently active for this account.', POLL_WAIT_MS);
  }
  const plan = planNextBatch(job);
  if (!plan.ok) return finalize(job, clock, 'partially_completed', plan.code);
  const index = Number(job.checkpoint && job.checkpoint.batchIndex || 0);
  // Atomic claim of the next batch: one batch is in flight per collection. No amount is reserved or checked.
  const reserved = await UgcHistoricalCollection.findOneAndUpdate(
    {
      ...owned(job),
      status: { $in: ['authorized', 'queued'] },
      currentChunk: null,
      cancelRequestedAt: null,
    },
    {
      $set: {
        status: 'queued',
        currentChunk: {
          index,
          limit: plan.limit,
          capUsd: 0,
          olderThanDate: (job.checkpoint && job.checkpoint.olderThanDate) || null,
          executionId: null,
          reservedAt: clock(),
        },
        error: { code: null, message: null },
      },
      $push: { stageHistory: stage('queued', `Batch ${index + 1} queued.`) },
    },
    { new: true }
  ).lean();
  if (!reserved) return { ok: false, outcome: 'waiting', jobId: String(job._id), code: 'stale_worker' };
  return startExecution(reserved, ctx, clock);
}

async function startExecution(job, ctx, clock) {
  const chunk = job.currentChunk;
  const account = await UgcCreatorAccount.findById(job.accountId).lean();
  const created = await ctx.engine.createExecution({
    operation: OPERATION,
    creatorId: job.creatorId,
    accountId: job.accountId,
    actorId: job.authorization.approvedBy,
    unrestricted: true,
    idempotencyKey: Number(job.rateLimitRetries || 0) === 0
      ? `hist-${job._id}-${chunk.index}`
      : `hist-${job._id}-${chunk.index}:r${job.rateLimitRetries}`,
    resultsLimit: chunk.limit,
    olderThanDate: chunk.olderThanDate,
    trackedAccountId: account ? account.platformAccountId : null,
    historicalCollectionId: job._id,
    historicalChunkIndex: chunk.index,
  });
  if (!created.ok) {
    await releaseReservation(job, chunk);
    const stored = Number(job.progress && job.progress.retrievedUnique || 0) > 0;
    return finalize(
      { ...job, currentChunk: null },
      clock,
      stored ? 'partially_completed' : 'failed',
      created.code || 'execution_not_created',
      { code: created.code, message: created.message }
    );
  }
  const linked = await UgcHistoricalCollection.findOneAndUpdate(
    { ...owned(job), 'currentChunk.index': chunk.index },
    { $set: { 'currentChunk.executionId': created.execution._id }, $addToSet: { executionIds: created.execution._id } },
    { new: true }
  ).lean();
  if (!linked) return { ok: false, outcome: 'waiting', jobId: String(job._id), code: 'stale_worker' };
  return driveExecution(linked, ctx, clock);
}

async function readStats(job, execution, ingested) {
  const items = Array.isArray(execution.result && execution.result.content) ? execution.result.content : [];
  const keys = items
    .map((item) => (item.platformContentId && item.platformContentId.availability === 'present' ? item.platformContentId.value : null))
    .filter(Boolean);
  const unique = [...new Set(keys)];
  const contents = unique.length
    ? await UgcContent.find({ platform: 'instagram', platformContentId: { $in: unique } }).select('_id platformContentId firstSourceExecutionId publishedAt').lean()
    : [];
  const earlier = new Set((job.executionIds || []).map(String).filter((id) => id !== String(execution._id)));
  const seen = new Set((job.seenContentIds || []).map(String));
  const storedKeys = new Set(ingested.ingestion?.progress?.completedKeys || []);
  const persisted = contents.filter((row) => storedKeys.has(row.platformContentId));
  const freshRows = persisted.filter((row) => !seen.has(String(row._id)) && !earlier.has(String(row.firstSourceExecutionId)));
  const newlyStored = freshRows.filter((row) => String(row.firstSourceExecutionId) === String(execution._id)).length;
  const fresh = freshRows.length;
  const previouslyExisting = fresh - newlyStored;
  const freshIds = freshRows.map((row) => row._id);
  const collaborator = freshIds.length
    ? await UgcContentAssociation.countDocuments({ accountId: job.accountId, contentId: { $in: freshIds }, relationship: 'collaborator' })
    : 0;
  const ingestionFailed = ingested && ingested.ingestion && ingested.ingestion.progress && Array.isArray(ingested.ingestion.progress.failed)
    ? ingested.ingestion.progress.failed.length
    : 0;
  // The checkpoint reads the second half of the feed order. A pinned post is returned first and can be far
  // older than the rest, so it must not decide where the next batch starts.
  const dated = items.map((item) => metricDate(item.publishedAt));
  const tail = dated.slice(Math.floor(dated.length / 2)).filter(Boolean);
  const all = dated.filter(Boolean);
  const byTime = (left, right) => left.getTime() - right.getTime();
  const returned = execution.result?.datasetItems ?? keys.length;
  return {
    returned,
    newlyStored,
    previouslyExisting,
    fresh,
    freshIds,
    duplicates: keys.length - unique.length + persisted.length - fresh,
    collaborator,
    failed: Math.max(ingestionFailed, unique.length - persisted.length) + Math.max(0, returned - keys.length),
    tailOldest: tail.length ? tail.sort(byTime)[0] : null,
    oldest: all.length ? [...all].sort(byTime)[0] : null,
    newest: all.length ? [...all].sort(byTime)[all.length - 1] : null,
  };
}

async function settleSuccess(job, execution, ingested, clock) {
  const chunk = job.currentChunk;
  const stats = await readStats(job, execution, ingested);
  const known = execution.chargeState === 'known' && typeof execution.actualUsd === 'number';
  const spent = known ? round6(execution.actualUsd) : 0;
  // An unreported charge is recorded as an estimate for the ledger. It never stops or delays collection.
  const unresolved = known ? 0 : round6(Number(execution.estimatedUsd) || 0);
  // A short, usable dataset signals the end of the feed. Charge availability is tracked separately.
  const exhausted = !job.cancelRequestedAt && stats.returned < chunk.limit && stats.failed === 0;
  const nextDate = stats.tailOldest ? checkpointDate(stats.tailOldest) : null;
  const previousDate = (job.checkpoint && job.checkpoint.olderThanDate) || null;
  const stalled = !exhausted && (!nextDate || (previousDate && nextDate >= previousDate) || (stats.returned === chunk.limit && stats.fresh === 0));
  let status = 'queued';
  let stopReason = null;
  const collectedAfter = Number(job.progress && job.progress.retrievedUnique || 0) + stats.fresh;
  if (job.cancelRequestedAt) {
    status = 'cancelled';
    stopReason = 'cancelled_by_operator';
  } else if (exhausted) {
    // A short feed is only "completed" when it lands on the provider-reported count. Anything else stays incomplete.
    const matched = reportedCoverage(job.providerReportedPosts, collectedAfter) === 'matches';
    status = matched && !job.progress?.failed ? 'completed' : 'partially_completed';
    stopReason = 'feed_exhausted';
  } else if (stats.returned < chunk.limit && stats.failed > 0) {
    status = collectedAfter > 0 ? 'partially_completed' : 'failed';
    stopReason = 'batch_incomplete';
  } else if (stalled) {
    status = 'partially_completed';
    stopReason = !nextDate ? 'checkpoint_unavailable' : 'checkpoint_stalled';
  }
  const terminal = status !== 'queued';
  const oldest = job.progress && job.progress.oldestPublishedAt ? new Date(job.progress.oldestPublishedAt) : null;
  const newest = job.progress && job.progress.newestPublishedAt ? new Date(job.progress.newestPublishedAt) : null;
  const set = {
    status,
    currentChunk: null,
    ingestAttempts: 0,
    leaseToken: null,
    leaseExpiresAt: null,
    nextRunAt: terminal ? null : clock(),
    exhausted,
    stopReason,
    error: { code: null, message: null },
    'checkpoint.batchIndex': chunk.index + 1,
    'checkpoint.lastExecutionId': execution._id,
    'checkpoint.savedAt': clock(),
  };
  if (!stalled && nextDate) {
    set['checkpoint.olderThanDate'] = nextDate;
    set['checkpoint.oldestPublishedAt'] = stats.tailOldest;
  }
  if (stats.oldest && (!oldest || stats.oldest < oldest)) set['progress.oldestPublishedAt'] = stats.oldest;
  if (stats.newest && (!newest || stats.newest > newest)) set['progress.newestPublishedAt'] = stats.newest;
  if (exhausted) {
    set.exhaustionEvidence = {
      batchIndex: chunk.index,
      requested: chunk.limit,
      returned: stats.returned,
      chargeLimitReached: false,
      note: 'The provider returned fewer posts than requested without stopping at the charge limit. This is its end-of-feed signal, not proof that every post was returned.',
    };
  }
  if (terminal) set.completedAt = clock();
  const updated = await UgcHistoricalCollection.findOneAndUpdate(
    { ...owned(job), 'currentChunk.index': chunk.index, 'currentChunk.executionId': execution._id },
    {
      $set: set,
      $inc: {
        'budget.spentUsd': spent,
        'budget.unresolvedUsd': unresolved,
        'progress.batchesCompleted': 1,
        'progress.retrieved': stats.returned,
        'progress.retrievedUnique': stats.fresh,
        'progress.newlyStored': stats.newlyStored,
        'progress.previouslyExisting': stats.previouslyExisting,
        'progress.duplicates': stats.duplicates,
        'progress.failed': stats.failed,
        'progress.collaboratorContent': stats.collaborator,
      },
      $addToSet: { seenContentIds: { $each: stats.freshIds } },
      $push: { stageHistory: stage(status, stopReason || `Batch ${chunk.index + 1} stored ${stats.newlyStored} new posts.`) },
    },
    { new: true }
  ).lean();
  if (!updated) return { ok: false, outcome: 'waiting', jobId: String(job._id), code: 'stale_worker' };
  await markFirstBaseline(updated);
  return { ok: true, outcome: terminal ? 'finished' : 'progressed', jobId: String(job._id), status, code: stopReason };
}

async function markFirstBaseline(job) {
  const stored = Number(job.progress && job.progress.retrievedUnique || 0);
  if (stored < 1 || !job.authorization || !job.authorization.approvedBy) return;
  try {
    const account = await UgcCreatorAccount.findById(job.accountId).select('onboardingStage').lean();
    if (account && ['verified', 'initial_collection_pending'].includes(account.onboardingStage)) {
      await markBaselineRecorded(job.authorization.approvedBy, job.accountId);
    }
  } catch {
    // A display stage only. Stored content and money are already settled.
  }
}

async function settleFailure(job, execution, clock) {
  const chunk = job.currentChunk;
  const known = execution.chargeState === 'known' && typeof execution.actualUsd === 'number';
  const rejected = execution.error && execution.error.submission === 'rejected';
  const spent = known ? round6(execution.actualUsd) : 0;
  const unresolved = known || (rejected && !execution.providerRunId) ? 0 : round6(Number(execution.estimatedUsd) || 0);
  if (
    rejected
    && execution.error.code === 'rate_limited'
    && !execution.providerRunId
    && !job.cancelRequestedAt
    && Number(job.rateLimitRetries || 0) < MAX_RATE_LIMIT_RETRIES
  ) {
    // The provider answered 429 and created nothing. The same batch is tried again later under a new key.
    const retried = await UgcHistoricalCollection.findOneAndUpdate(
      { ...owned(job), 'currentChunk.index': chunk.index, 'currentChunk.executionId': execution._id },
      {
        $set: {
          status: 'queued',
          currentChunk: null,
          leaseToken: null,
          leaseExpiresAt: null,
          nextRunAt: new Date(clock().getTime() + RATE_LIMIT_WAIT_MS),
          error: { code: 'rate_limited', message: 'The provider is rate limiting requests. The batch will be tried again.' },
        },
        $inc: { rateLimitRetries: 1 },
        $push: { stageHistory: stage('queued', 'Provider rate limit. Batch will be retried.') },
      },
      { new: true }
    ).lean();
    if (retried) return { ok: true, outcome: 'waiting', jobId: String(job._id), status: 'queued', code: 'rate_limited' };
  }
  const stored = Number(job.progress && job.progress.retrievedUnique || 0) > 0;
  const status = job.cancelRequestedAt ? 'cancelled' : (stored ? 'partially_completed' : 'failed');
  const reason = job.cancelRequestedAt ? 'cancelled_by_operator' : (execution.status === 'ambiguous_submission' ? 'ambiguous_submission' : `batch_${execution.status}`);
  const updated = await UgcHistoricalCollection.findOneAndUpdate(
    { ...owned(job), 'currentChunk.index': chunk.index, 'currentChunk.executionId': execution._id },
    {
      $set: {
        status,
        currentChunk: null,
        stopReason: reason,
        completedAt: clock(),
        leaseToken: null,
        leaseExpiresAt: null,
        nextRunAt: null,
        error: {
          code: (execution.error && execution.error.code) || reason,
          message: (execution.error && execution.error.message) || 'The provider batch did not succeed. It was not resubmitted.',
        },
        'checkpoint.batchIndex': chunk.index,
      },
      $inc: {
        'budget.spentUsd': spent,
        'budget.unresolvedUsd': unresolved,
        'progress.batchesFailed': 1,
      },
      $push: { stageHistory: stage(status, reason) },
    },
    { new: true }
  ).lean();
  if (!updated) return { ok: false, outcome: 'waiting', jobId: String(job._id), code: 'stale_worker' };
  return { ok: true, outcome: 'finished', jobId: String(job._id), status, code: reason };
}

async function ingestAndSettle(job, execution, ctx, clock) {
  const current = await moveTo(job, 'ingesting', 'Provider batch finished. Storing posts.');
  const ingested = await ingestExecution(execution._id, { clock });
  const partial = ingested && ingested.status === 'partially_completed';
  if (!ingested || (!ingested.ok && !partial)) {
    if (ingested && ingested.code === 'claim_rejected') {
      return wait(current, clock, 'ingestion_busy', 'Another worker is storing this batch.', POLL_WAIT_MS);
    }
    const attempts = Number(current.ingestAttempts || 0) + 1;
    if (attempts < MAX_INGEST_ATTEMPTS) {
      await UgcHistoricalCollection.updateOne(owned(current), { $set: { ingestAttempts: attempts } });
      return wait(current, clock, (ingested && ingested.code) || 'ingestion_failed', 'Storing the batch failed and will be retried.', 2 * 60 * 1000);
    }
    // Spend is settled either way; the batch is not stored again by a blind rerun.
    const failedJob = await UgcHistoricalCollection.findOneAndUpdate(
      { ...owned(current), 'currentChunk.executionId': execution._id },
      {
        $set: {
          status: Number(current.progress && current.progress.retrievedUnique || 0) > 0 ? 'partially_completed' : 'failed',
          stopReason: 'ingestion_failed',
          error: { code: (ingested && ingested.code) || 'ingestion_failed', message: 'The batch result could not be stored after repeated attempts.' },
          completedAt: clock(),
          currentChunk: null,
          leaseToken: null,
          leaseExpiresAt: null,
          nextRunAt: null,
          'checkpoint.batchIndex': current.currentChunk.index,
        },
        $inc: {
          'budget.spentUsd': execution.chargeState === 'known' && typeof execution.actualUsd === 'number' ? round6(execution.actualUsd) : 0,
          'budget.unresolvedUsd': 0,
          'progress.batchesFailed': 1,
        },
        $push: { stageHistory: stage('failed', 'ingestion_failed') },
      },
      { new: true }
    ).lean();
    return { ok: Boolean(failedJob), outcome: 'finished', jobId: String(job._id), status: failedJob ? failedJob.status : current.status, code: 'ingestion_failed' };
  }
  return settleSuccess(current, execution, ingested, clock);
}

async function driveExecution(job, ctx, clock) {
  const chunk = job.currentChunk;
  let current = job;
  for (let pass = 0; pass < 4; pass += 1) {
    const execution = await UgcProviderExecution.findById(chunk.executionId).lean();
    if (!execution) return wait(current, clock, 'execution_missing', 'The batch execution record was not found.');
    if (execution.status === 'queued') {
      current = await moveTo(current, 'collecting', 'Submitting the batch to the provider.');
      await ctx.engine.submitExecution(execution._id, ctx.workerId);
      continue;
    }
    if (execution.status === 'submitting') {
      if (typeof ctx.engine.recoverInterrupted === 'function') await ctx.engine.recoverInterrupted();
      const again = await UgcProviderExecution.findById(execution._id).lean();
      if (again && again.status === 'submitting') return wait(current, clock, 'submission_in_progress', 'The submission is still in progress.', POLL_WAIT_MS);
      continue;
    }
    if (execution.status === 'submitted' || execution.status === 'running') {
      current = await moveTo(current, 'collecting', 'The provider is collecting posts.');
      if (execution.settlementPending && typeof ctx.engine.recoverInterrupted === 'function') await ctx.engine.recoverInterrupted();
      if (typeof ctx.engine.pollExecution === 'function') await ctx.engine.pollExecution(execution._id, ctx.workerId);
      const polled = await UgcProviderExecution.findById(execution._id).lean();
      if (polled && (polled.status === 'submitted' || polled.status === 'running')) {
        return wait(current, clock, 'provider_running', 'The provider batch is still running.', POLL_WAIT_MS);
      }
      continue;
    }
    if (execution.status === 'succeeded') return ingestAndSettle(current, execution, ctx, clock);
    return settleFailure(current, execution, clock);
  }
  return wait(current, clock, 'batch_pending', 'The batch is still being processed.', POLL_WAIT_MS);
}

async function stepJob(job, ctx, clock) {
  const [account, creator] = await Promise.all([
    UgcCreatorAccount.findById(job.accountId).select('status verification.publicAccessibility').lean(),
    UgcCreator.findById(job.creatorId).select('status').lean(),
  ]);
  const inFlight = Boolean(job.currentChunk);
  if (!inFlight && (!account || account.status !== 'active' || !creator || creator.status !== 'active')) {
    return finalize(job, clock, 'cancelled', 'account_unavailable');
  }
  if (!job.currentChunk?.executionId && account?.verification?.publicAccessibility === 'restricted') {
    const status = job.progress?.retrievedUnique > 0 ? 'partially_completed' : 'failed';
    return finalize(job, clock, status, 'restricted_profile');
  }
  if (inFlight && job.currentChunk.executionId) return driveExecution(job, ctx, clock);
  if (inFlight) return startExecution(job, ctx, clock);
  return planAndReserve(job, ctx, clock);
}

/**
 * Advances the historical collections the dispatcher may work on. One tick performs a few bounded steps and
 * never loops over the whole history: each batch is a separate durable execution that survives restarts.
 */
async function advanceHistoricalCollections(input = {}) {
  const env = input.env || process.env;
  const activation = historicalActivation(env);
  if (!activation.ok) return { ok: true, processed: 0, code: activation.code, providerRequests: 0, results: [] };
  if (!input.engine || input.engine.live === true) {
    return { ok: false, processed: 0, code: 'provider_execution_disabled', providerRequests: 0, results: [] };
  }
  const clock = () => (input.now instanceof Date ? new Date(input.now) : (typeof input.now === 'function' ? new Date(input.now()) : new Date()));
  const started = Date.now();
  const budgetMs = Number.isFinite(input.budgetMs) ? input.budgetMs : 20000;
  const ctx = { engine: input.engine, workerId: input.workerId || 'ugc-historical' };
  const results = [];
  while (Date.now() - started < budgetMs && results.length < (input.maxSteps || 6)) {
    const job = await claimJob(clock, input);
    if (!job) break;
    let outcome;
    try {
      outcome = await stepJob(job, ctx, clock);
    } catch (err) {
      await release(job, clock, { error: { code: (err && err.code) || 'step_failed', message: 'The step failed and will be retried.' } }, WAIT_MS).catch(() => null);
      outcome = { ok: false, outcome: 'waiting', jobId: String(job._id), code: (err && err.code) || 'step_failed' };
    }
    results.push(outcome);
    if (outcome.outcome === 'waiting' || outcome.ok === false) break;
    if (input.jobId && outcome.outcome === 'finished') break;
  }
  return { ok: results.every((row) => row.ok !== false), processed: results.length, providerRequests: 0, results };
}

module.exports = {
  advanceHistoricalCollections,
  claimJob,
  readStats,
};
