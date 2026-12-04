'use strict';

const { evidenceFromStoredContent } = require('./evidence');
const { enqueueClassification } = require('./lifecycle');
const { peekMediaHandoff } = require('../media/handoff');
const { classificationWritesBlocked } = require('./writeGate');
const { admitMultimedia } = require('../media/cost');
const { resolveClassificationAuthority } = require('../media/classificationAuthority');
const { assessAutomaticEligibility } = require('./automaticEligibility');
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
  // Defense in depth: a historical import is never enrolled by the recurring pipeline, whichever caller reaches here.
  if (content && content.collectionSource === 'historical_backfill') {
    return {
      ok: true,
      eligible: false,
      recorded: false,
      reason: 'historical_import',
      state: 'awaiting_historical_classification',
      liveSubmission: 'disabled',
    };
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
    // Existing classifications and attempts are permanently closed to automatic paid work. A re-synchronized
    // item (changed likes, comments, views or caption) is recognized here, before any handoff is read or any
    // reservation is taken.
    const existing = await assessAutomaticEligibility(content);
    if (!existing.ok) {
      return {
        ok: true,
        eligible: false,
        recorded: existing.code !== 'unsupported_content_type',
        duplicate: existing.code !== 'unsupported_content_type',
        processed: false,
        reason: existing.code,
        state: existing.state || null,
        temporary: false,
        liveSubmission: 'disabled',
      };
    }
    const handoff = await peekMediaHandoff('instagram', content.platformContentId, { env });
    if (handoff && handoff.readyCount > 0) {
      const multimedia = admitMultimedia({}, env);
      const authority = await resolveClassificationAuthority({ env });
      const bound = authority.ok ? authority.bound : (authority.bound || { ok: false, code: authority.code });
      let budgetBlocked = false;
      const budget = mayRunSameInvocation({
        remainingMs: options.remainingMs,
        itemCount: handoff.readyCount,
        frames: 4,
      });
      if (
        multimedia.admitted
        && authority.ok
        && options.sameInvocation !== false
        && (budget.ok === true || !Number.isFinite(Number(options.remainingMs)))
      ) {
        const { processSameInvocationMultimedia } = require('../media/sameInvocation');
        const processed = await processSameInvocationMultimedia(content, { ...options, env, authority });
        budgetBlocked = processed.budgetBlocked === true;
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
        authorization: authority.ok ? { executable: true, kind: authority.kind } : { executable: false, code: authority.code },
        budgetBlocked,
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
