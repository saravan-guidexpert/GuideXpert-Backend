'use strict';

const UgcContent = require('../../../models/UgcContent');
const UgcContentClassification = require('../../../models/UgcContentClassification');
const UgcClassificationAttempt = require('../../../models/UgcClassificationAttempt');
const UgcMediaHandoff = require('../../../models/UgcMediaHandoff');
const { readDeletionBlockedContentIds } = require('../eligibility/deletionScope');
const { SUPPORTED_AUTOMATIC_TYPES } = require('./automaticEligibility');

const FAILED_ATTEMPT_STATUSES = new Set(['failed', 'provider_failed', 'provider_unavailable', 'submission_unknown', 'budget_blocked']);

/**
 * Mutually exclusive primary category for one content item, plus overlay flags.
 * Pure: takes already-loaded rows so it can be tested without a database.
 *
 *  unsupported                  platform or format never classified automatically
 *  human_reviewed               a person reviewed it; permanently protected
 *  classified                   an active successful classification exists
 *  metadata_only_insufficient   classified as insufficient evidence without any paid model call
 *  paid_insufficient            insufficient evidence after a paid multimedia attempt
 *  failed                       attempt failed, ambiguous, or was blocked, and nothing is stored
 *  unclassified_media_ready     never submitted, supported, and a live media handoff exists
 *  unclassified_missing_media   never submitted, supported, no usable media reference
 */
function categorizeContent({ content, classification, attempt, handoffReady }) {
  const flags = {
    locked: Boolean(classification && classification.locked === true),
    humanReviewed: Boolean(classification && classification.reviewStatus && classification.reviewStatus !== 'unreviewed'),
    priorPaidAttempt: Boolean(
      (attempt && (attempt.modelCalled === true || attempt.submissionStarted === true || attempt.chargeState === 'confirmed_usage' || attempt.chargeState === 'unknown'))
      || (classification && classification.modelCalled === true)
    ),
    ambiguous: Boolean(attempt && (attempt.ambiguous === true || attempt.status === 'submission_unknown')),
    mediaReady: Boolean(handoffReady),
  };
  let category;
  if (!content || content.platform !== 'instagram' || !SUPPORTED_AUTOMATIC_TYPES.has(content.contentType)) category = 'unsupported';
  else if (flags.humanReviewed) category = 'human_reviewed';
  else if (classification && (classification.status === 'classified' || classification.status === 'review_required')) category = 'classified';
  else if (classification && classification.status === 'insufficient_evidence') category = flags.priorPaidAttempt ? 'paid_insufficient' : 'metadata_only_insufficient';
  else if (attempt && (attempt.status === 'pending' || attempt.status === 'awaiting_evidence' || attempt.status === 'processing' || attempt.status === 'budget_blocked')) category = 'queued';
  else if (attempt) category = 'failed';
  else category = flags.mediaReady ? 'unclassified_media_ready' : 'unclassified_missing_media';
  // An item may only enter a bounded backfill if it has never been submitted. Anything with a prior paid
  // attempt needs its own separately authorized upgrade.
  const backfillEligible = category === 'unclassified_media_ready';
  const backfillNeedsMedia = category === 'unclassified_missing_media';
  const requiresSeparateUpgrade = flags.priorPaidAttempt && category !== 'classified' && category !== 'human_reviewed' && category !== 'unsupported';
  return { category, flags, backfillEligible, backfillNeedsMedia, requiresSeparateUpgrade };
}

async function buildHistoricalInventory(options = {}) {
  const now = options.now || new Date();
  const blocked = await readDeletionBlockedContentIds();
  const [contents, classifications, attempts, handoffs] = await Promise.all([
    UgcContent.find(blocked.length ? { _id: { $nin: blocked } } : {}).select('platform platformContentId contentType publishedAt ownerPlatformAccountId').lean(),
    UgcContentClassification.find({ active: true }).select('contentId status reviewStatus locked evidenceMode modelCalled version').lean(),
    UgcClassificationAttempt.find({}).select('contentId status ambiguous submissionStarted modelCalled chargeState').lean(),
    UgcMediaHandoff.find({ status: 'ready', expiresAt: { $gt: now } }).select('platformContentId').lean(),
  ]);
  const byContent = (rows) => new Map(rows.map((row) => [String(row.contentId), row]));
  const classificationMap = byContent(classifications);
  const attemptMap = byContent(attempts);
  const ready = new Set(handoffs.map((row) => row.platformContentId));
  const totals = {};
  const flagTotals = { locked: 0, humanReviewed: 0, priorPaidAttempt: 0, ambiguous: 0 };
  const items = [];
  let backfillEligible = 0;
  let backfillNeedsMedia = 0;
  let requiresSeparateUpgrade = 0;
  for (const content of contents) {
    const result = categorizeContent({
      content,
      classification: classificationMap.get(String(content._id)),
      attempt: attemptMap.get(String(content._id)),
      handoffReady: ready.has(content.platformContentId),
    });
    totals[result.category] = (totals[result.category] || 0) + 1;
    for (const key of Object.keys(flagTotals)) if (result.flags[key]) flagTotals[key] += 1;
    if (result.backfillEligible) backfillEligible += 1;
    if (result.backfillNeedsMedia) backfillNeedsMedia += 1;
    if (result.requiresSeparateUpgrade) requiresSeparateUpgrade += 1;
    items.push({
      id: String(content._id),
      platform: content.platform,
      contentType: content.contentType || null,
      publishedAt: content.publishedAt || null,
      category: result.category,
      flags: result.flags,
      requiresSeparateUpgrade: result.requiresSeparateUpgrade,
    });
  }
  return {
    ok: true,
    total: contents.length,
    categories: totals,
    overlays: flagTotals,
    backfill: {
      eligibleNow: backfillEligible,
      eligibleButNeedsMedia: backfillNeedsMedia,
      requireSeparatelyAuthorizedUpgrade: requiresSeparateUpgrade,
      reclassifiesExisting: false,
      note: 'A bounded backfill covers only items never submitted for classification. Items with a prior paid attempt are never included.',
    },
    items,
    writes: false,
    providerRequests: 0,
  };
}

module.exports = { categorizeContent, buildHistoricalInventory };
