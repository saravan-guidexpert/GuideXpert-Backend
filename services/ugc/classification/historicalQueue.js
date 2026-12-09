'use strict';

const { readUnworkableContentIds } = require('../eligibility/deletionScope');

/**
 * Historical posts are stored first, then queued for video genre classification.
 * Queueing writes one attempt and does not call a model or download media.
 * The dispatcher classifies queued posts in a bounded loop. No spend cap or approval is consulted.
 */

const UgcContent = require('../../../models/UgcContent');
const UgcClassificationAttempt = require('../../../models/UgcClassificationAttempt');
const { evidenceFromStoredContent } = require('./evidence');
const { classificationWritesBlocked } = require('./writeGate');
const { PROMPT_VERSION } = require('./prompt');
const { TAXONOMY_VERSION } = require('./taxonomy');
const { approvedModelId } = require('./gemini');
const { MAX_ATTEMPTS } = require('./lifecycle');
const { contentHasEligibleAccount, withContentWrite } = require('../contentWorkGate');

const QUEUE_MARKER = 'historical_video_queue';
// budget_blocked is a legacy status from the former spend caps. Such rows are ordinary queued posts now.
const QUEUE_STATUSES = ['awaiting_evidence', 'budget_blocked'];
// Retry spacing for a queued post that did not classify. Each failure moves that post behind the others.
const BACKOFF_MS = [15 * 60 * 1000, 60 * 60 * 1000, 6 * 60 * 60 * 1000];
// A media run that is still pending is not a failure; it is checked again on the next runs.
const DEFERRAL_MS = 4 * 60 * 1000;
const MAX_QUEUE_FAILURES = 4;
const MAX_QUEUE_DEFERRALS = 40;
// A post waiting on a transcription service that keeps failing leaves the queue after this many tries.
const MAX_TRANSCRIPTION_DEFERRALS = 8;
const MAX_POSTS_PER_RUN = 3;
// Failures that retrying will never fix.
const PERMANENT_CODES = new Set(['permalink_missing', 'historical_video_url_missing', 'unsupported_content_type', 'not_instagram_content']);

function queueResult(extra) {
  return {
    ok: true,
    eligible: false,
    recorded: false,
    reason: QUEUE_MARKER,
    state: 'queued',
    liveSubmission: 'disabled',
    ...extra,
  };
}

/**
 * Whether the historical collection that fetched a post asked for its posts to be classified. The administrator
 * chooses this when confirming the collection. A post without a known collection (stored earlier, or by another
 * path) is queued as before.
 */
async function collectionAllowsQueue(execution) {
  const id = execution && execution.request && execution.request.historicalCollectionId;
  if (!id) return true;
  const UgcHistoricalCollection = require('../../../models/UgcHistoricalCollection');
  const job = await UgcHistoricalCollection.findById(id).select('classifyAfterCollection').lean();
  return !job || job.classifyAfterCollection !== false;
}

/**
 * Idempotent on content id. A second call returns the existing attempt and does not start classification.
 */
async function enqueueHistoricalClassification(content, options = {}) {
  const env = options.env || process.env;
  if (classificationWritesBlocked(env, options)) {
    return queueResult({ reason: 'persistent_validation_database' });
  }
  if (!content || !content._id || content.platform !== 'instagram' || !content.platformContentId) {
    return queueResult({ reason: 'not_instagram_content' });
  }
  if (!(await contentHasEligibleAccount(content._id))) {
    return queueResult({ reason: 'account_unavailable' });
  }
  const UgcContentClassification = require('../../../models/UgcContentClassification');
  const [existing, activeClassification] = await Promise.all([
    UgcClassificationAttempt.findOne({ contentId: content._id }).lean(),
    UgcContentClassification.findOne({ contentId: content._id, active: true }).select('_id').lean(),
  ]);
  if (activeClassification) {
    return queueResult({
      eligible: false,
      recorded: false,
      duplicate: true,
      state: 'classified',
      reason: 'already_classified',
    });
  }
  if (existing) {
    return queueResult({
      eligible: true,
      recorded: true,
      duplicate: true,
      state: 'queued',
      attempt: existing,
    });
  }
  const built = evidenceFromStoredContent(content);
  const fingerprint = built.ok && built.evidence && built.evidence.fingerprint
    ? built.evidence.fingerprint
    : `queue:${String(content.platformContentId)}`.slice(0, 80);
  try {
    const attempt = await withContentWrite(content._id, async (session) => {
      const [row] = await UgcClassificationAttempt.create([{
        idempotencyKey: `content:${String(content._id)}`,
        contentId: content._id,
        platform: 'instagram',
        platformContentId: String(content.platformContentId),
        evidenceFingerprint: fingerprint,
        taxonomyVersion: TAXONOMY_VERSION,
        promptVersion: PROMPT_VERSION,
        modelId: options.modelId || approvedModelId(),
        status: 'awaiting_evidence',
        attemptCount: 0,
        maxAttempts: MAX_ATTEMPTS,
        ambiguous: false,
        submissionStarted: false,
        failureReason: QUEUE_MARKER,
        queueSource: options.queueSource || 'historical',
      }], { session });
      return row;
    });
    if (!attempt) return queueResult({ reason: 'account_unavailable' });
    return queueResult({
      eligible: true,
      recorded: true,
      attempt: attempt.toObject ? attempt.toObject() : attempt,
    });
  } catch (err) {
    if (err && err.code === 11000) {
      const raced = await UgcClassificationAttempt.findOne({ contentId: content._id }).lean();
      return queueResult({ eligible: true, recorded: true, duplicate: true, attempt: raced });
    }
    throw err;
  }
}

/**
 * Posts already stored before queueing existed, or whose enqueue was skipped, join the same queue.
 * Bounded so one dispatcher tick cannot walk an entire library.
 */
async function backfillHistoricalClassificationQueue(options = {}) {
  const env = options.env || process.env;
  if (classificationWritesBlocked(env, options)) {
    return { ok: true, queued: 0, code: 'persistent_validation_database' };
  }
  const limit = Math.min(50, Math.max(1, Number(options.limit) || 50));
  const attemptedIds = await UgcClassificationAttempt.distinct('contentId');
  // Posts fetched by a collection whose administrator chose not to classify them are left alone.
  const UgcHistoricalCollection = require('../../../models/UgcHistoricalCollection');
  const declined = await UgcHistoricalCollection.find({ classifyAfterCollection: false }).select('executionIds').lean();
  const declinedExecutions = declined.flatMap((job) => job.executionIds || []);
  // Posts with no eligible account (deleted, archived or archived creator) can never be queued. Leaving them in
  // the selection would let a few of them occupy the head of the queue and starve every eligible post behind them.
  const unworkable = await readUnworkableContentIds();
  const missing = await UgcContent.find({
    collectionSource: 'historical_backfill',
    platform: 'instagram',
    _id: { $nin: unworkable.length ? [...attemptedIds, ...unworkable] : attemptedIds },
    ...(declinedExecutions.length ? { firstSourceExecutionId: { $nin: declinedExecutions } } : {}),
  }).sort({ createdAt: 1 }).limit(limit).lean();
  let queued = 0;
  for (const content of missing) {
    const result = await enqueueHistoricalClassification(content, options);
    if (result.recorded === true && result.duplicate !== true) queued += 1;
  }
  return { ok: true, queued, considered: missing.length, code: missing.length ? 'historical_queue_backfill' : 'historical_queue_complete' };
}

function queueBackoffMs(failures) {
  return BACKOFF_MS[Math.min(BACKOFF_MS.length, Math.max(1, failures)) - 1];
}

/**
 * Records why a queued post did not classify and when it is tried again. A post that keeps failing, or whose
 * failure cannot be fixed by retrying, leaves the queue with a plain reason instead of blocking the posts behind it.
 */
async function recordQueueOutcome(attempt, result, options = {}) {
  const now = options.now || new Date();
  const code = String((result && result.code) || 'historical_video_not_classified').slice(0, 80);
  const deferred = Boolean(result && (result.deferred === true || code === 'media_run_pending'));
  const previous = Number(attempt.queueAttempts) || 0;
  const failures = previous + 1;
  const base = { _id: attempt._id, submissionStarted: { $ne: true }, status: { $in: QUEUE_STATUSES } };
  const transcription = code === 'transcription_deferred';
  const permanent = PERMANENT_CODES.has(code)
    || (transcription ? failures >= MAX_TRANSCRIPTION_DEFERRALS : (deferred ? failures >= MAX_QUEUE_DEFERRALS : failures >= MAX_QUEUE_FAILURES));
  if (permanent) {
    await UgcClassificationAttempt.updateOne(base, {
      $set: {
        status: 'skipped',
        queueAttempts: failures,
        queueLastCode: code,
        queueLastAt: now,
        queueNextAt: null,
        error: {
          code,
          message: transcription
            ? 'The transcription service kept refusing this post, so it left the genre queue without being classified. No audio was invented.'
            : deferred
              ? 'The video fetch never finished for this post, so it left the genre queue.'
              : 'This post could not be classified after repeated tries, so it left the genre queue.',
          retryable: false,
          submission: null,
        },
      },
    });
    return { terminal: true, code };
  }
  const delay = transcription && result && result.retryAfterMs ? Math.max(DEFERRAL_MS, Number(result.retryAfterMs)) : (deferred ? DEFERRAL_MS : queueBackoffMs(failures));
  await UgcClassificationAttempt.updateOne(base, {
    $set: {
      queueAttempts: failures,
      queueLastCode: code,
      queueLastAt: now,
      queueNextAt: new Date(now.getTime() + delay),
    },
  });
  return { terminal: false, code, nextAt: new Date(now.getTime() + delay) };
}

async function classifyQueuedPost(content, attempt, options) {
  if (typeof options.runMultimedia === 'function') return options.runMultimedia(content, attempt, options);
  if (typeof options.loadRawPost === 'function') {
    // A caller-supplied source for the post's media (tests and one-off tools). The same handoff path follows.
    const raw = await options.loadRawPost(content, attempt);
    if (!raw || !raw.ok) return { ok: false, processed: false, code: (raw && raw.code) || 'media_unavailable', deferred: Boolean(raw && raw.deferred) };
    const { captureMediaHandoffFromRaw } = require('../media/handoff');
    const captured = await captureMediaHandoffFromRaw(raw.item, {
      platform: 'instagram',
      platformContentId: content.platformContentId,
      contentType: content.contentType,
      contentId: content._id,
    }, options);
    const ready = captured && captured.receipt && captured.receipt.readyCount > 0;
    if (!ready) return { ok: false, processed: false, code: (captured && captured.code) || 'media_handoff_capture_failed' };
  } else {
    const { recoverMedia } = require('../media/recovery');
    const recovered = await recoverMedia(content, attempt, options);
    if (!recovered.ok) {
      return {
        ok: false,
        processed: false,
        code: recovered.code,
        deferred: recovered.deferred === true,
        terminal: recovered.terminal === true,
        rateLimited: recovered.rateLimited === true,
        retryAfterMs: recovered.retryAfterMs || null,
      };
    }
  }
  const { processSameInvocationMultimedia } = require('../media/sameInvocation');
  const outcome = await processSameInvocationMultimedia(content, {
    env: options.env,
    historicalQueue: true,
    classifyInProcess: true,
    allowTranscription: true,
    remainingMs: options.remainingMs,
    deadlineMs: options.deadlineMs,
    fetch: options.fetch,
    classify: options.classify,
    runner: options.runner,
    lookup: options.lookup,
    requireBudgetCheck: Number.isFinite(Number(options.remainingMs)),
  });
  if (outcome && outcome.processed !== true && ['media_reference_expired', 'media_unavailable', 'media_handoff_missing'].includes(outcome.code)) {
    // The recovered reference could not be downloaded. A post that already used its one recovery run is finished.
    const { markMediaExpired } = require('../media/recovery');
    const marked = await markMediaExpired(content._id, outcome.code, options.now || new Date());
    if (marked.expired) return { ...outcome, code: 'media_expired', terminal: true };
  }
  return outcome;
}

/**
 * Chooses the next queued post: posts found by a sync first, then posts whose media is already ready, then the oldest
 * of the rest. A post waiting for its retry time is skipped, so one failing post never blocks the others.
 */
async function selectNextQueued(options = {}) {
  const now = options.now || new Date();
  const skip = Array.isArray(options.skipIds) ? options.skipIds : [];
  const base = {
    failureReason: QUEUE_MARKER,
    status: { $in: QUEUE_STATUSES },
    submissionStarted: { $ne: true },
    ambiguous: { $ne: true },
    $and: [{ $or: [{ queueNextAt: null }, { queueNextAt: { $lte: now } }] }],
    ...(skip.length ? { _id: { $nin: skip } } : {}),
  };
  if (options.attemptId) base._id = options.attemptId;
  const fresh = await UgcClassificationAttempt.findOne({ ...base, queueSource: 'new_post' }).sort({ createdAt: 1 }).lean();
  if (fresh) return fresh;
  try {
    const UgcMediaHandoff = require('../../../models/UgcMediaHandoff');
    const ready = await UgcMediaHandoff.find({ status: 'ready', expiresAt: { $gt: now } }).select('platformContentId').limit(50).lean();
    if (ready.length) {
      const withMedia = await UgcClassificationAttempt.findOne({ ...base, platformContentId: { $in: ready.map((row) => row.platformContentId) } }).sort({ createdAt: 1 }).lean();
      if (withMedia) return withMedia;
    }
  } catch {
    // Ordering is an optimisation. A failed read falls back to the oldest queued post.
  }
  return UgcClassificationAttempt.findOne(base).sort({ createdAt: 1 }).lean();
}

async function defer(attempt, code, retryAfterMs, now) {
  await UgcClassificationAttempt.updateOne(
    { _id: attempt._id, submissionStarted: { $ne: true }, status: { $in: QUEUE_STATUSES } },
    { $set: { queueLastCode: String(code).slice(0, 80), queueLastAt: now, queueNextAt: new Date(now.getTime() + Math.max(1000, retryAfterMs || DEFERRAL_MS)) }, $inc: { rateLimitedCount: 1 } }
  );
}

/**
 * Classifies one queued post and records what happened to it.
 */
async function processQueuedAttempt(attempt, options = {}) {
  const now = options.now || new Date();
  const content = await UgcContent.findById(attempt.contentId).lean();
  // The attempt itself carries the queue marker, so a post stored by an earlier fetch and queued by a historical
  // collection is processed like any other. Only a missing or non-Instagram post is skipped.
  if (!content || content.platform !== 'instagram') {
    await UgcClassificationAttempt.updateOne(
      { _id: attempt._id, submissionStarted: { $ne: true }, status: { $in: QUEUE_STATUSES } },
      { $set: { status: 'skipped', error: { code: 'historical_content_missing', message: 'This queued post is no longer available for video genre classification.', retryable: false, submission: null } } }
    );
    return { ok: true, code: 'historical_content_missing', processed: 0, attemptId: String(attempt._id) };
  }
  if (!(await contentHasEligibleAccount(content._id))) {
    await UgcClassificationAttempt.updateOne(
      { _id: attempt._id, submissionStarted: { $ne: true }, status: { $in: QUEUE_STATUSES } },
      { $set: { status: 'skipped', error: { code: 'account_unavailable', message: 'No active account remains associated with this post.', retryable: false, submission: null } } },
    );
    return { ok: true, code: 'account_unavailable', processed: 0, attemptId: String(attempt._id) };
  }
  let result;
  try {
    result = await classifyQueuedPost(content, attempt, options);
  } catch (err) {
    // An unexpected error counts as a failed try for this post only.
    result = { ok: false, processed: false, code: String((err && err.code) || 'historical_classification_error').slice(0, 80) };
  }
  if (result && (result.code === 'unsupported_content_type' || result.code === 'not_instagram_content')) {
    await UgcClassificationAttempt.updateOne(
      { _id: attempt._id, submissionStarted: { $ne: true }, status: { $in: QUEUE_STATUSES } },
      { $set: { status: 'skipped', error: { code: result.code, message: 'This post is not eligible for video genre classification.', retryable: false, submission: null } } }
    );
    return { ok: true, code: result.code, processed: 0, attemptId: String(attempt._id) };
  }
  if (result && result.code === 'media_expired') {
    await UgcClassificationAttempt.updateOne(
      { _id: attempt._id, submissionStarted: { $ne: true }, status: { $in: QUEUE_STATUSES } },
      { $set: { status: 'skipped', queueLastCode: 'media_expired', queueLastAt: now, queueNextAt: null, error: { code: 'media_expired', message: 'The post media expired and could not be recovered, so the post was not classified. It is never classified from its caption alone.', retryable: false, submission: null } } }
    );
    return { ok: true, code: 'media_expired', processed: 0, terminal: true, attemptId: String(attempt._id) };
  }
  if (result && result.rateLimited === true) {
    // The provider asked us to wait. The post keeps its place, nothing is counted as a failure.
    if (!result.attempt) await defer(attempt, result.code || 'rate_limited', result.retryAfterMs, now);
    return { ok: true, code: result.code || 'rate_limited', processed: 0, rateLimited: true, attemptId: String(attempt._id) };
  }
  if (result && result.busy === true) {
    return { ok: true, code: 'content_in_progress', processed: 0, busy: true, attemptId: String(attempt._id) };
  }
  const processed = Boolean(result && (result.processed === true || result.ok === true) && result.code !== 'media_run_pending' && result.deferred !== true);
  if (!processed) {
    try {
      await recordQueueOutcome(attempt, result, options);
    } catch (err) {
      // Pacing is bookkeeping. A failed write must not hide the real outcome.
    }
  }
  const stored = result && result.attempt ? result.attempt : null;
  return {
    ok: result ? result.ok !== false : false,
    code: (result && result.code) || (processed ? 'historical_video_classified' : 'historical_video_not_classified'),
    processed: processed ? 1 : 0,
    deferred: Boolean(result && result.deferred),
    ambiguous: Boolean(stored && (stored.ambiguous === true || stored.status === 'submission_unknown')),
    attemptId: String(attempt._id),
  };
}

/**
 * Classifies at most one queued post.
 */
async function processQueuedHistoricalClassification(options = {}) {
  const env = options.env || process.env;
  if (classificationWritesBlocked(env, options)) {
    return { ok: false, code: 'persistent_validation_database', processed: 0 };
  }
  const attempt = await selectNextQueued(options);
  if (!attempt) return { ok: true, code: 'none_queued', processed: 0 };
  return processQueuedAttempt(attempt, options);
}

/**
 * Works through the queue inside one invocation. Each post is processed only while enough time is left for its
 * download, frames and classification. The loop stops on an emergency stop or pause, a provider rate limit, an
 * ambiguous submission, or when the invocation budget runs out. Expect a few posts per run.
 */
async function processClassificationQueue(options = {}) {
  const env = options.env || process.env;
  if (classificationWritesBlocked(env, options)) {
    return { ok: false, code: 'persistent_validation_database', processed: 0, attempted: 0, results: [] };
  }
  const { mayRunSameInvocation } = require('../media/budgetMs');
  const maxPosts = Math.max(1, Number(options.maxPosts) || MAX_POSTS_PER_RUN);
  const clock = options.clock || (() => Date.now());
  const budgetKnown = Number.isFinite(Number(options.remainingMs));
  const started = clock();
  const results = [];
  const seen = [];
  let processed = 0;
  let code = 'none_queued';
  for (let index = 0; index < maxPosts; index += 1) {
    const remainingMs = budgetKnown ? Number(options.remainingMs) - (clock() - started) : undefined;
    if (budgetKnown && mayRunSameInvocation({ remainingMs, itemCount: 1, frames: 4 }).ok !== true) {
      code = results.length ? 'budget_used' : 'invocation_budget_insufficient';
      break;
    }
    if (typeof options.shouldContinue === 'function' && (await options.shouldContinue()) !== true) {
      code = 'automation_stopped';
      break;
    }
    const attempt = await selectNextQueued({ ...options, skipIds: seen });
    if (!attempt) {
      code = results.length ? 'queue_drained' : 'none_queued';
      break;
    }
    seen.push(attempt._id);
    const outcome = await processQueuedAttempt(attempt, {
      ...options,
      remainingMs,
      deadlineMs: budgetKnown ? Math.max(10000, remainingMs - 15000) : options.deadlineMs,
    });
    results.push(outcome);
    code = outcome.code || code;
    if (outcome.processed) processed += 1;
    if (outcome.rateLimited === true || outcome.ambiguous === true) break;
  }
  return { ok: true, code, processed, attempted: results.length, results };
}

module.exports = {
  QUEUE_MARKER,
  QUEUE_STATUSES,
  enqueueHistoricalClassification,
  collectionAllowsQueue,
  backfillHistoricalClassificationQueue,
  processQueuedHistoricalClassification,
  processClassificationQueue,
  processQueuedAttempt,
  selectNextQueued,
  recordQueueOutcome,
  MAX_QUEUE_FAILURES,
};
