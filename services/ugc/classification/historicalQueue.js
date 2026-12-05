'use strict';

/**
 * Historical posts are stored first, then queued for video genre classification.
 * Queueing writes one attempt and does not call a model or download media.
 * The dispatcher classifies one queued post per run, under the recurring spend caps.
 * The recurring policy flag historicalBackfill stays false.
 */

const UgcContent = require('../../../models/UgcContent');
const UgcClassificationAttempt = require('../../../models/UgcClassificationAttempt');
const { evidenceFromStoredContent } = require('./evidence');
const { classificationWritesBlocked } = require('./writeGate');
const { PROMPT_VERSION } = require('./prompt');
const { TAXONOMY_VERSION } = require('./taxonomy');
const { approvedModelId } = require('./gemini');
const { MAX_ATTEMPTS } = require('./lifecycle');

const QUEUE_MARKER = 'historical_video_queue';
const QUEUE_STATUSES = ['awaiting_evidence', 'budget_blocked'];
// Retry spacing for a queued post that did not classify. Each failure moves that post behind the others.
const BACKOFF_MS = [15 * 60 * 1000, 60 * 60 * 1000, 6 * 60 * 60 * 1000];
// A media run that is still pending is not a failure; it is checked again on the next runs.
const DEFERRAL_MS = 4 * 60 * 1000;
const MAX_QUEUE_FAILURES = 4;
const MAX_QUEUE_DEFERRALS = 40;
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
  const existing = await UgcClassificationAttempt.findOne({ contentId: content._id }).lean();
  if (existing) {
    return queueResult({
      eligible: true,
      recorded: true,
      duplicate: true,
      state: existing.status === 'budget_blocked' ? 'budget_blocked' : 'queued',
      attempt: existing,
    });
  }
  const built = evidenceFromStoredContent(content);
  const fingerprint = built.ok && built.evidence && built.evidence.fingerprint
    ? built.evidence.fingerprint
    : `queue:${String(content.platformContentId)}`.slice(0, 80);
  try {
    const attempt = await UgcClassificationAttempt.create({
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
    });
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
  const missing = await UgcContent.find({
    collectionSource: 'historical_backfill',
    platform: 'instagram',
    _id: { $nin: attemptedIds },
    ...(declinedExecutions.length ? { firstSourceExecutionId: { $nin: declinedExecutions } } : {}),
  }).sort({ createdAt: 1 }).limit(limit).lean();
  let queued = 0;
  const skipped = 0;
  for (const content of missing) {
    const result = await enqueueHistoricalClassification(content, options);
    if (result.recorded === true && result.duplicate !== true) queued += 1;
  }
  return { ok: true, queued, skipped, considered: missing.length, code: missing.length ? 'historical_queue_backfill' : 'historical_queue_complete' };
}

async function capAllowsAnother(options) {
  const recurring = require('../media/recurringPolicy');
  const now = options.now || new Date();
  const env = options.env || process.env;
  const authorized = await recurring.assertRecurringAuthorized({ env, now });
  if (!authorized.ok) return { ok: false, code: authorized.code, waiting: false };
  const status = await recurring.readRecurringStatus({ now, code: authorized.policy && authorized.policy.code });
  const perItem = Number(authorized.policy && authorized.policy.maxPerContentUsd) || 0;
  const remaining = status && status.remaining ? status.remaining : {};
  const items = Number(remaining.authorizedItems) || 0;
  const dailyUsd = Number(remaining.dailyUsd) || 0;
  const monthlyUsd = Number(remaining.monthlyUsd) || 0;
  if (items < 1 || dailyUsd + 1e-9 < perItem || monthlyUsd + 1e-9 < perItem) {
    return { ok: false, code: 'budget_blocked', waiting: true };
  }
  return { ok: true, code: 'recurring_policy_active' };
}

async function markBudgetBlocked(attempt) {
  await UgcClassificationAttempt.updateOne(
    { _id: attempt._id, status: { $in: QUEUE_STATUSES }, submissionStarted: { $ne: true } },
    {
      $set: {
        status: 'budget_blocked',
        failureReason: QUEUE_MARKER,
        error: {
          code: 'budget_blocked',
          message: 'The daily or monthly classification cap is closed. This post stays queued.',
          retryable: true,
          submission: null,
        },
      },
    }
  );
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
  const permanent = PERMANENT_CODES.has(code)
    || (deferred ? failures >= MAX_QUEUE_DEFERRALS : failures >= MAX_QUEUE_FAILURES);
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
          message: deferred
            ? 'The video fetch never finished for this post, so it left the genre queue.'
            : 'This post could not be classified after repeated tries, so it left the genre queue.',
          retryable: false,
          submission: null,
        },
      },
    });
    return { terminal: true, code };
  }
  const delay = deferred ? DEFERRAL_MS : queueBackoffMs(failures);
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

async function loadPostMedia(content, attempt, options) {
  if (typeof options.loadRawPost === 'function') return options.loadRawPost(content, attempt);
  const permalink = content.permalink && content.permalink.availability === 'present' ? content.permalink.value : null;
  if (!permalink) return { ok: false, code: 'permalink_missing' };
  let adapter = options.adapter || null;
  if (!adapter && options.allowLiveProvider === true) {
    try {
      const { createLiveInstagramAdapter } = require('../providers/instagram/adapter');
      adapter = createLiveInstagramAdapter(options.env || process.env);
    } catch (err) {
      return { ok: false, code: (err && err.code) || 'media_provider_unavailable' };
    }
  }
  if (!adapter) return { ok: false, code: 'media_provider_unavailable' };
  const remembered = attempt.providerResponse && attempt.providerResponse.historicalMediaRunId;
  let run = null;
  if (remembered) {
    run = await adapter.getRun(remembered);
  } else {
    const { estimateInstagramUsd } = require('../providers/instagram/adapter');
    const cap = Math.min(1, Number((estimateInstagramUsd('content', 1) * 3).toFixed(6)));
    const submitted = await adapter.submitRun({
      profileUrl: permalink,
      mode: 'content',
      maxTotalChargeUsd: cap,
      resultsLimit: 1,
      executionId: String(content._id),
    });
    if (!submitted || submitted.outcome !== 'succeeded') {
      if (submitted && submitted.runId) {
        await UgcClassificationAttempt.updateOne(
          { _id: attempt._id, submissionStarted: { $ne: true } },
          { $set: { providerResponse: { historicalMediaRunId: submitted.runId }, failureReason: QUEUE_MARKER } }
        );
      }
      return { ok: false, code: 'media_run_pending', deferred: true };
    }
    run = submitted;
  }
  if (!run || run.outcome !== 'succeeded') return { ok: false, code: 'media_run_pending', deferred: true };
  const items = await adapter.getDatasetItems(run);
  const match = (items || []).find((item) => String(item && (item.id || item.shortCode)) === String(content.platformContentId))
    || (items || []).find((item) => typeof item?.url === 'string' && item.url.includes(String(content.platformContentId)))
    || (items || [])[0];
  if (!match) return { ok: false, code: 'historical_video_url_missing' };
  return { ok: true, item: match };
}

async function classifyQueuedPost(content, attempt, options) {
  if (typeof options.runMultimedia === 'function') return options.runMultimedia(content, attempt, options);
  const raw = await loadPostMedia(content, attempt, options);
  if (!raw.ok) return { ok: false, processed: false, code: raw.code, deferred: raw.deferred === true };
  const { captureMediaHandoffFromRaw } = require('../media/handoff');
  const captured = await captureMediaHandoffFromRaw(raw.item, {
    platform: 'instagram',
    platformContentId: content.platformContentId,
    contentType: content.contentType,
    contentId: content._id,
  }, options);
  const ready = captured && captured.receipt && captured.receipt.readyCount > 0;
  if (!captured || (captured.ok === false && !ready)) {
    return { ok: false, processed: false, code: (captured && captured.code) || 'media_handoff_capture_failed' };
  }
  const { processSameInvocationMultimedia } = require('../media/sameInvocation');
  return processSameInvocationMultimedia(content, {
    env: options.env,
    historicalQueue: true,
    classifyInProcess: true,
    remainingMs: options.remainingMs,
    deadlineMs: options.deadlineMs,
    fetch: options.fetch,
    classify: options.classify,
    requireBudgetCheck: Number.isFinite(Number(options.remainingMs)),
  });
}

/**
 * Classifies at most one queued historical post. A closed spend cap marks that post budget_blocked
 * and leaves every later post queued. No classification slot is consumed when the cap refuses.
 */
async function processQueuedHistoricalClassification(options = {}) {
  const env = options.env || process.env;
  if (classificationWritesBlocked(env, options)) {
    return { ok: false, code: 'persistent_validation_database', processed: 0 };
  }
  const now = options.now || new Date();
  // A post that failed earlier waits for its retry time, so the oldest failing post cannot block the rest.
  const attempt = await UgcClassificationAttempt.findOne({
    failureReason: QUEUE_MARKER,
    status: { $in: QUEUE_STATUSES },
    submissionStarted: { $ne: true },
    ambiguous: { $ne: true },
    $or: [{ queueNextAt: null }, { queueNextAt: { $lte: now } }],
  }).sort({ createdAt: 1 }).lean();
  if (!attempt) return { ok: true, code: 'none_queued', processed: 0 };

  const cap = await capAllowsAnother(options);
  if (!cap.ok) {
    if (cap.waiting === true) await markBudgetBlocked(attempt);
    return { ok: true, code: cap.code, processed: 0, budgetBlocked: cap.waiting === true };
  }

  const content = await UgcContent.findById(attempt.contentId).lean();
  // The attempt itself carries the historical queue marker, so a post stored by an earlier fetch and queued by a
  // historical collection is processed like any other. Only a missing or non-Instagram post is skipped.
  if (!content || content.platform !== 'instagram') {
    await UgcClassificationAttempt.updateOne(
      { _id: attempt._id, submissionStarted: { $ne: true }, status: { $in: QUEUE_STATUSES } },
      { $set: { status: 'skipped', error: { code: 'historical_content_missing', message: 'This queued post is no longer available for video genre classification.', retryable: false, submission: null } } }
    );
    return { ok: true, code: 'historical_content_missing', processed: 0 };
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
    return { ok: true, code: result.code, processed: 0 };
  }
  if (result && result.budgetBlocked === true) {
    await markBudgetBlocked(attempt);
    return { ok: true, code: result.code || 'budget_blocked', processed: 0, budgetBlocked: true };
  }
  const processed = Boolean(result && (result.processed === true || result.ok === true) && result.code !== 'media_run_pending' && result.deferred !== true);
  if (!processed) {
    try {
      await recordQueueOutcome(attempt, result, options);
    } catch (err) {
      // Pacing is bookkeeping. A failed write must not hide the real outcome.
    }
  }
  return {
    ok: result ? result.ok !== false : false,
    code: (result && result.code) || (processed ? 'historical_video_classified' : 'historical_video_not_classified'),
    processed: processed ? 1 : 0,
    deferred: Boolean(result && result.deferred),
  };
}

module.exports = {
  QUEUE_MARKER,
  QUEUE_STATUSES,
  enqueueHistoricalClassification,
  collectionAllowsQueue,
  backfillHistoricalClassificationQueue,
  processQueuedHistoricalClassification,
  recordQueueOutcome,
  MAX_QUEUE_FAILURES,
};
