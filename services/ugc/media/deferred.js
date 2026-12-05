'use strict';

const UgcContent = require('../../../models/UgcContent');
const { transcriptionEnabled } = require('../classification/switches');
const UgcContentClassification = require('../../../models/UgcContentClassification');
const UgcClassificationAttempt = require('../../../models/UgcClassificationAttempt');
const { listReadyDurableHandoffs } = require('./durableHandoff');
const { admitMultimedia } = require('./cost');
const { resolveClassificationAuthority } = require('./classificationAuthority');
const { processSameInvocationMultimedia } = require('./sameInvocation');
const { classificationWritesBlocked } = require('../classification/writeGate');
const { recoverAbandoned } = require('./storage');

const VISUAL_CONTENT_TYPES = new Set(['reel', 'video', 'carousel', 'image']);

function contentNeedsVisualEvidence(content) {
  return Boolean(content && VISUAL_CONTENT_TYPES.has(content.contentType));
}

/**
 * Process newly discovered eligible content whose media references survived in
 * Atlas-encrypted handoffs across separate Vercel invocations.
 * Does not reopen permanent classification locks / existing attempts.
 */
async function processDeferredMultimedia(options = {}) {
  const env = options.env || process.env;
  const started = Date.now();
  if (classificationWritesBlocked(env, options)) {
    return { ok: false, code: 'persistent_validation_database', processed: 0, providerRequests: 0 };
  }
  const admission = admitMultimedia({}, env);
  if (!admission.admitted) {
    return { ok: true, code: 'multimedia_not_admitted', processed: 0, admission, providerRequests: 0 };
  }
  const authority = await resolveClassificationAuthority({ env, now: options.now });
  const bound = authority.ok ? authority.bound : (authority.bound || { ok: false, code: authority.code });
  if (!authority.ok) {
    return {
      ok: true,
      code: authority.code || 'multimedia_authorization_inactive',
      processed: 0,
      authorization: bound,
      providerRequests: 0,
    };
  }

  const abandoned = recoverAbandoned({ now: options.now || new Date() });
  const limit = Math.min(2, Math.max(1, Number(options.limit) || 1));
  const handoffs = await listReadyDurableHandoffs({ limit: limit * 3, now: options.now });
  if (!handoffs.length) {
    return { ok: true, code: 'no_ready_durable_handoffs', processed: 0, providerRequests: 0 };
  }

  const [classifications, attempts] = await Promise.all([
    UgcContentClassification.find({ active: true }).select('contentId platformContentId').lean(),
    UgcClassificationAttempt.find({}).select('contentId platformContentId').lean(),
  ]);
  const blockedContentIds = new Set([
    ...classifications.map((row) => String(row.contentId)),
    ...attempts.map((row) => String(row.contentId)),
  ]);
  const blockedPlatformIds = new Set([
    ...classifications.map((row) => row.platformContentId).filter(Boolean),
    ...attempts.map((row) => row.platformContentId).filter(Boolean),
  ]);

  const results = [];
  let processed = 0;
  for (const handoff of handoffs) {
    if (processed >= limit) break;
    if (blockedPlatformIds.has(handoff.platformContentId)) {
      results.push({
        platformContentId: handoff.platformContentId,
        ok: false,
        code: 'permanent_classification_lock',
        skipped: true,
      });
      continue;
    }
    const content = await UgcContent.findOne({
      platform: 'instagram',
      platformContentId: handoff.platformContentId,
    }).lean();
    if (!content) {
      results.push({ platformContentId: handoff.platformContentId, ok: false, code: 'content_missing' });
      continue;
    }
    if (blockedContentIds.has(String(content._id))) {
      results.push({
        platformContentId: handoff.platformContentId,
        ok: false,
        code: 'permanent_classification_lock',
        skipped: true,
      });
      continue;
    }
    if (!contentNeedsVisualEvidence(content)) {
      results.push({ platformContentId: handoff.platformContentId, ok: false, code: 'not_visual_content' });
      continue;
    }

    const remainingMs = Number.isFinite(options.remainingMs)
      ? Math.max(0, options.remainingMs - (Date.now() - started))
      : options.remainingMs;

    const outcome = await processSameInvocationMultimedia(content, {
      ...options,
      env,
      remainingMs,
      requireBudgetCheck: true,
      allowTranscription: transcriptionEnabled(),
      consumeAuthorization: true,
      authority,
    });
    results.push({
      platformContentId: handoff.platformContentId,
      contentId: String(content._id),
      ...outcome,
    });
    if (outcome.budgetBlocked === true) {
      // A ceiling refused this item, so every later item would meet the same ceiling. Stop and leave the rest for later.
      break;
    }
    if (outcome.processed === true || outcome.reservationRetained === true) {
      if (outcome.ok) processed += 1;
      // Single-use authorization: stop after the first path that consumed it, valid response or not.
      if (authority.kind === 'single_use') break;
      // Recurring: a paid path that ended ambiguously keeps its reservation; stop this tick rather than spend more.
      if (outcome.reservationRetained === true || outcome.ok !== true) break;
    }
  }
  const cleanup = results
    .map((row) => (row.tempStorage && row.tempStorage.cleanup ? row.tempStorage.cleanup.state : null))
    .filter(Boolean);

  return {
    ok: true,
    code: processed > 0 ? 'deferred_multimedia_processed' : 'deferred_multimedia_idle',
    processed,
    results,
    admission,
    authorization: bound,
    authorityKind: authority.kind,
    providerRequests: 0,
    // Sanitized cleanup telemetry: counts and states only, never a path or a URL.
    cleanup: {
      jobsCleaned: cleanup.filter((state) => state === 'cleanup_completed').length,
      jobsCleanupFailed: cleanup.filter((state) => state === 'cleanup_failed').length,
      abandonedJobsReclaimed: abandoned && Array.isArray(abandoned.removed) ? abandoned.removed.length : 0,
      jobDirectoriesRemaining: abandoned ? abandoned.remaining : null,
    },
    elapsedMs: Date.now() - started,
  };
}

module.exports = {
  processDeferredMultimedia,
};
