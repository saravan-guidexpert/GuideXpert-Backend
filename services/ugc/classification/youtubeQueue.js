'use strict';

const Content = require('../../../models/UgcContent');
const { addCalendarDays, STANDARD_RETENTION_DAYS } = require('../policy/retention');
const { readYouTubeGenreCapabilities } = require('../policy/capabilities');
const { noteIngestedContent } = require('./eligibility');
const { runClassificationPass } = require('./lifecycle');

// Bounded and configurable. Defaults keep one invocation well inside the Vercel limit; the per-pass cap of
// runClassificationPass (4) is the hard ceiling.
const DEFAULT_BATCH = 2;
const MAX_BATCH = 4;
const DEFAULT_CANDIDATES = 20;
const MAX_CANDIDATES = 50;

function boundedInt(value, fallback, max) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, max);
}

async function runYouTubeClassification({ env = process.env, now = new Date(), provider, limit, deadlineMs, candidateLimit } = {}) {
  const batch = boundedInt(limit != null ? limit : env.UGC_YOUTUBE_GENRE_BATCH, DEFAULT_BATCH, MAX_BATCH);
  const candidates_ = boundedInt(candidateLimit != null ? candidateLimit : env.UGC_YOUTUBE_GENRE_CANDIDATES, DEFAULT_CANDIDATES, MAX_CANDIDATES);
  if (!(await readYouTubeGenreCapabilities(env, now)).classification) {
    return { queued: 0, processed: 0, code: 'youtube_categorization_unavailable' };
  }
  // Finding older unqueued videos must never stop already queued ones from being classified.
  const candidates = await Content.aggregate([
    { $match: { platform: 'youtube', deletionLockRef: null, lastObservedAt: { $gt: addCalendarDays(now, -STANDARD_RETENTION_DAYS) } } },
    { $sort: { lastObservedAt: -1, _id: 1 } },
    { $lookup: { from: 'ugc_classification_attempts', localField: '_id', foreignField: 'contentId', as: 'attempts' } },
    { $lookup: { from: 'ugc_content_classifications', localField: '_id', foreignField: 'contentId', as: 'classifications' } },
    { $match: { 'attempts.0': { $exists: false }, classifications: { $not: { $elemMatch: { active: true } } } } },
    { $lookup: {
      from: 'ugc_content_associations', localField: '_id', foreignField: 'contentId', as: 'eligible',
      pipeline: [
        { $lookup: { from: 'ugc_creator_accounts', localField: 'accountId', foreignField: '_id', as: 'account' } },
        { $unwind: '$account' },
        { $match: { 'account.status': 'active', 'account.deletionStatus': null } },
        { $lookup: { from: 'ugc_creators', localField: 'creatorId', foreignField: '_id', as: 'creator' } },
        { $match: { 'creator.status': 'active' } },
        { $limit: 1 },
      ],
    } },
    { $match: { 'eligible.0': { $exists: true } } },
    { $limit: candidates_ },
  ]).option({ maxTimeMS: 8000 }).catch(() => null);
  // A slow or failed search for unqueued videos never stops already queued ones, but it is reported, not hidden.
  const scanFailed = candidates === null;
  let queued = 0;
  for (const content of candidates || []) {
    const result = await noteIngestedContent(content, { env, now, queueSource: 'historical' });
    if (result.recorded && !result.duplicate) queued += 1;
  }
  const result = await runClassificationPass({ env, now, platform: 'youtube', limit: batch, provider, deadlineMs: Math.max(3000, Number(deadlineMs) || 12000), owner: 'ugc-youtube-genre' });
  return { queued, processed: result.processed || 0, code: result.code || (scanFailed && !result.processed ? 'candidate_scan_failed' : null), results: result.results || [] };
}

module.exports = { runYouTubeClassification, boundedInt, DEFAULT_BATCH, MAX_BATCH };
