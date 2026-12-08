'use strict';

const { evidenceFromStoredContent } = require('./evidence');
const { enqueueClassification } = require('./lifecycle');
const { classificationWritesBlocked } = require('./writeGate');
const { assessAutomaticEligibility } = require('./automaticEligibility');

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
  if (!content || !['instagram', 'youtube'].includes(content.platform)) {
    return {
      ok: true,
      eligible: false,
      recorded: false,
      reason: 'platform_not_enqueued',
      liveSubmission: 'disabled',
    };
  }

  // Reels, carousels, and images must not burn the permanent classification slot on caption-only evidence.
  if (content.platform === 'instagram' && contentNeedsVisualEvidence(content)) {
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
    // Every eligible new post gets a durable attempt now, whether or not its media handoff is still ready. Nothing is
    // classified here: the classification worker picks the post up (new posts first), uses the ready handoff when
    // there is one and recovers the media when there is not. A post is never classified from its caption alone.
    const { enqueueHistoricalClassification } = require('./historicalQueue');
    const queued = await enqueueHistoricalClassification(content, { env, queueSource: 'new_post' });
    if (queued.recorded !== true) {
      return { ok: true, eligible: false, recorded: false, reason: queued.reason || 'queue_not_recorded', liveSubmission: 'disabled' };
    }
    return {
      ok: true,
      eligible: true,
      recorded: true,
      processed: false,
      duplicate: queued.duplicate === true,
      reason: 'new_post_queued',
      state: 'queued',
      liveSubmission: 'disabled',
      attempt: queued.attempt || null,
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
    reason: result.code || null,
  };
}

module.exports = {
  contentNeedsVisualEvidence,
  noteIngestedContent,
};
