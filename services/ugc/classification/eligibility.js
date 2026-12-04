'use strict';

const { evidenceFromStoredContent } = require('./evidence');
const { enqueueClassification } = require('./lifecycle');
const { peekMediaHandoff } = require('../media/handoff');
const { classificationWritesBlocked } = require('./writeGate');
const { admitMultimedia } = require('../media/cost');
const { assertMultimediaExecutionAuthorized } = require('../media/multimediaAuthorization');
const { mayRunSameInvocation } = require('../media/budgetMs');

const VISUAL_CONTENT_TYPES = new Set(['reel', 'video', 'carousel', 'image']);

function contentNeedsVisualEvidence(content) {
  return Boolean(content && VISUAL_CONTENT_TYPES.has(content.contentType));
}

async function noteIngestedContent(content, options = {}) {
  const env = options.env || process.env;
  if (classificationWritesBlocked(env, options)) {
    return { ok: true, eligible: false, recorded: false, reason: 'persistent_validation_database', liveSubmission: 'disabled' };
  }
  if (!content || content.platform !== 'instagram') {
    return {
      ok: true,
      eligible: false,
      recorded: false,
      reason: content && content.platform === 'youtube' ? 'youtube_not_submitted' : 'platform_not_enqueued',
      liveSubmission: 'disabled',
    };
  }

  // Reels, carousels, and images must not burn the permanent classification slot on caption-only evidence.
  if (contentNeedsVisualEvidence(content)) {
    const handoff = await peekMediaHandoff('instagram', content.platformContentId, { env });
    if (handoff && handoff.readyCount > 0) {
      const multimedia = admitMultimedia({}, env);
      const bound = await assertMultimediaExecutionAuthorized({ env });
      const budget = mayRunSameInvocation({
        remainingMs: options.remainingMs,
        itemCount: handoff.readyCount,
        frames: 4,
      });
      if (
        multimedia.admitted
        && bound.ok
        && options.sameInvocation !== false
        && (budget.ok === true || !Number.isFinite(Number(options.remainingMs)))
      ) {
        const { processSameInvocationMultimedia } = require('../media/sameInvocation');
        const processed = await processSameInvocationMultimedia(content, { ...options, env });
        // processed.processed with ok:false is a paid but schema-invalid response; it is recorded, not re-attempted.
        if (processed.ok || processed.processed === true) {
          return {
            ok: true,
            eligible: true,
            recorded: true,
            processed: processed.processed === true,
            duplicate: processed.duplicate === true,
            reason: 'multimedia_same_invocation',
            state: processed.attempt ? processed.attempt.status : 'queued',
            liveSubmission: 'disabled',
            mediaHandoff: handoff,
          };
        }
        if (processed.deferred === true || processed.code === 'invocation_budget_insufficient') {
          return {
            ok: true,
            eligible: false,
            recorded: false,
            reason: 'awaiting_multimedia_evidence',
            state: 'waiting_for_evidence',
            temporary: true,
            deferred: true,
            liveSubmission: 'disabled',
            mediaHandoff: {
              readyCount: handoff.readyCount,
              earliestExpiry: handoff.earliestExpiry,
              expiresAt: handoff.expiresAt,
              durable: handoff.durable === true,
              temporary: true,
            },
          };
        }
      }
      return {
        ok: true,
        eligible: false,
        recorded: false,
        reason: 'awaiting_multimedia_evidence',
        state: 'waiting_for_evidence',
        temporary: true,
        liveSubmission: 'disabled',
        mediaHandoff: {
          readyCount: handoff.readyCount,
          earliestExpiry: handoff.earliestExpiry,
          expiresAt: handoff.expiresAt,
          durable: handoff.durable === true,
          temporary: true,
        },
        authorization: bound.ok ? { executable: true } : { executable: false, code: bound.code },
        budget: Number.isFinite(Number(options.remainingMs)) ? budget : undefined,
      };
    }
    return {
      ok: true,
      eligible: false,
      recorded: false,
      reason: 'media_permanently_unavailable',
      state: 'human_review_required',
      temporary: false,
      liveSubmission: 'disabled',
      // No caption-only enqueue: permanent opportunity is reserved for human verification or a later media-backed pass.
    };
  }

  const built = evidenceFromStoredContent(content);
  if (!built.ok) return { ok: false, eligible: false, recorded: false, code: built.code, liveSubmission: 'disabled' };
  const result = await enqueueClassification({
    contentId: content._id,
    platform: content.platform,
    platformContentId: content.platformContentId,
  }, built.evidence, { env, ...options });
  return {
    ok: result.ok !== false,
    eligible: result.ok !== false,
    recorded: result.ok !== false,
    processed: false,
    duplicate: result.duplicate === true,
    liveSubmission: 'disabled',
    state: result.attempt ? result.attempt.status : 'not_classified',
    code: result.code || null,
  };
}

module.exports = {
  contentNeedsVisualEvidence,
  noteIngestedContent,
};
