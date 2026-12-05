'use strict';

const UgcContent = require('../../../models/UgcContent');
const UgcContentClassification = require('../../../models/UgcContentClassification');
const UgcClassificationAttempt = require('../../../models/UgcClassificationAttempt');
const UgcMediaHandoff = require('../../../models/UgcMediaHandoff');
const UgcMediaRecovery = require('../../../models/UgcMediaRecovery');
const { SUPPORTED_AUTOMATIC_TYPES } = require('../classification/automaticEligibility');

const QUEUED = ['awaiting_evidence', 'pending', 'budget_blocked'];
const FAILED = ['failed', 'provider_failed', 'provider_unavailable', 'submission_unknown'];
const SCAN_LIMIT = 5000;
const SAMPLE = 10;

function bump(map, key, by = 1) {
  const name = key == null || key === '' ? 'none' : String(key);
  map[name] = (map[name] || 0) + by;
}

/**
 * Read-only categorisation of every Instagram post by what is happening to its genre classification. It starts no
 * request and changes nothing. Use it to see why posts are waiting: which are queued with media ready, which are
 * waiting for a retry, which lost their media, which came from a historical collection and which failed.
 */
async function readClassificationInventory(options = {}) {
  const now = options.now || new Date();
  const [contents, classified, attempts, handoffs, recoveries] = await Promise.all([
    UgcContent.find({ platform: 'instagram' }).select('_id platformContentId contentType collectionSource').limit(SCAN_LIMIT).lean(),
    UgcContentClassification.find({ active: true }).select('contentId').lean(),
    UgcClassificationAttempt.find({ platform: 'instagram' })
      .select('contentId platformContentId status ambiguous queueSource queueAttempts queueLastCode queueNextAt error.code failureReason createdAt')
      .lean(),
    UgcMediaHandoff.find({ status: 'ready', expiresAt: { $gt: now } }).select('platformContentId').lean(),
    UgcMediaRecovery.aggregate([{ $group: { _id: '$state', count: { $sum: 1 } } }]),
  ]);
  const classifiedIds = new Set(classified.map((row) => String(row.contentId)));
  const attemptByContent = new Map(attempts.map((row) => [String(row.contentId), row]));
  const readyMedia = new Set(handoffs.map((row) => row.platformContentId));
  const supported = new Set(SUPPORTED_AUTOMATIC_TYPES);

  const categories = {
    alreadyClassified: 0,
    queuedMediaReady: 0,
    queuedWaitingForRetry: 0,
    queuedMediaRecoverable: 0,
    processing: 0,
    mediaExpired: 0,
    failedOrAmbiguous: 0,
    skipped: 0,
    eligibleNotQueued: 0,
    unsupported: 0,
  };
  const origin = { historical: { total: 0 }, new_post: { total: 0 }, other: { total: 0 } };
  const queueSources = {};
  const failureCodes = {};
  const queuedSample = [];
  let nextRetryAt = null;

  for (const content of contents) {
    const id = String(content._id);
    const attempt = attemptByContent.get(id);
    const source = content.collectionSource === 'historical_backfill' ? 'historical' : (attempt && attempt.queueSource === 'new_post' ? 'new_post' : 'other');
    origin[source].total += 1;
    if (classifiedIds.has(id)) {
      categories.alreadyClassified += 1;
      continue;
    }
    if (!supported.has(content.contentType)) {
      categories.unsupported += 1;
      continue;
    }
    if (!attempt) {
      categories.eligibleNotQueued += 1;
      continue;
    }
    const code = attempt.error && attempt.error.code ? attempt.error.code : null;
    if (attempt.ambiguous === true || FAILED.includes(attempt.status)) {
      categories.failedOrAmbiguous += 1;
      bump(failureCodes, code || attempt.queueLastCode || attempt.status);
    } else if (attempt.status === 'skipped' && code === 'media_expired') {
      categories.mediaExpired += 1;
    } else if (attempt.status === 'skipped') {
      categories.skipped += 1;
      bump(failureCodes, code);
    } else if (attempt.status === 'processing') {
      categories.processing += 1;
    } else if (QUEUED.includes(attempt.status)) {
      bump(queueSources, attempt.queueSource || 'historical');
      const waiting = attempt.queueNextAt && new Date(attempt.queueNextAt).getTime() > now.getTime();
      if (waiting) {
        categories.queuedWaitingForRetry += 1;
        const at = new Date(attempt.queueNextAt).getTime();
        if (nextRetryAt == null || at < nextRetryAt) nextRetryAt = at;
      } else if (readyMedia.has(content.platformContentId)) {
        categories.queuedMediaReady += 1;
      } else {
        categories.queuedMediaRecoverable += 1;
      }
      if (attempt.queueLastCode) bump(failureCodes, attempt.queueLastCode);
      if (queuedSample.length < SAMPLE) {
        queuedSample.push({
          platformContentId: content.platformContentId,
          source: attempt.queueSource || 'historical',
          createdAt: attempt.createdAt,
          tries: attempt.queueAttempts || 0,
          lastCode: attempt.queueLastCode || null,
          nextAttemptAt: attempt.queueNextAt || null,
          mediaReady: readyMedia.has(content.platformContentId),
        });
      }
    } else {
      categories.alreadyClassified += attempt.status === 'classified' ? 1 : 0;
    }
  }

  const queued = categories.queuedMediaReady + categories.queuedWaitingForRetry + categories.queuedMediaRecoverable;
  return {
    ok: true,
    total: contents.length,
    scanTruncated: contents.length >= SCAN_LIMIT,
    categories,
    queue: {
      total: queued,
      bySource: queueSources,
      nextRetryAt: nextRetryAt ? new Date(nextRetryAt).toISOString() : null,
      lastCodes: failureCodes,
      sample: queuedSample,
    },
    origin,
    mediaRecovery: Object.fromEntries(recoveries.map((row) => [row._id || 'none', row.count])),
    notes: [
      'Posts whose media cannot be recovered end as media expired. A post is never classified from its caption alone.',
      'Queued posts from a historical collection count as the administrator\'s explicit selection.',
    ],
    providerRequests: 0,
    writes: false,
  };
}

module.exports = { readClassificationInventory };
