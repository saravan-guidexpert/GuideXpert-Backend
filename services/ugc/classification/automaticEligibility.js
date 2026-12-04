'use strict';

const UgcContentClassification = require('../../../models/UgcContentClassification');
const UgcClassificationAttempt = require('../../../models/UgcClassificationAttempt');

const SUPPORTED_AUTOMATIC_TYPES = new Set(['reel', 'video', 'carousel', 'image']);

/**
 * Decides, before anything is reserved, downloaded or transcribed, whether ordinary synchronization may
 * start paid work for a content item. Anything that already has a classification row (any version, any
 * review state) or any attempt (including failed, insufficient and ambiguous ones) is permanently closed
 * to automatic paid work. A changed caption, like count, view count or comment count never reopens it.
 */
async function assessAutomaticEligibility(content) {
  if (!content || content.platform !== 'instagram' || !content.platformContentId) {
    return { ok: false, code: 'not_instagram_content', paid: false };
  }
  if (!SUPPORTED_AUTOMATIC_TYPES.has(content.contentType)) {
    return { ok: false, code: 'unsupported_content_type', paid: false };
  }
  const contentId = content._id || content.contentId;
  const [classification, attempt] = await Promise.all([
    UgcContentClassification.findOne({ contentId }).select('_id active locked reviewStatus status version').sort({ version: -1 }).lean(),
    UgcClassificationAttempt.findOne({ contentId }).select('_id status ambiguous submissionStarted').lean(),
  ]);
  if (classification) {
    const human = classification.locked === true || (classification.reviewStatus && classification.reviewStatus !== 'unreviewed');
    return { ok: false, code: human ? 'human_reviewed_or_locked' : 'already_classified', paid: false, state: classification.status || null };
  }
  if (attempt) {
    return {
      ok: false,
      code: attempt.ambiguous === true || attempt.status === 'submission_unknown' ? 'ambiguous_submission_retained' : 'attempt_already_recorded',
      paid: false,
      state: attempt.status,
    };
  }
  return { ok: true, code: 'eligible', paid: false };
}

module.exports = { SUPPORTED_AUTOMATIC_TYPES, assessAutomaticEligibility };
