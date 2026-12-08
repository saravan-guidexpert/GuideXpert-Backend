'use strict';

const Content = require('../../../models/UgcContent');
const { addCalendarDays, STANDARD_RETENTION_DAYS } = require('../policy/retention');
const { readYouTubeGenreCapabilities } = require('../policy/capabilities');
const { noteIngestedContent } = require('./eligibility');
const { runClassificationPass } = require('./lifecycle');

async function runYouTubeClassification({ env, now = new Date(), provider } = {}) {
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
    { $limit: 10 },
  ]).option({ maxTimeMS: 8000 }).catch(() => []);
  let queued = 0;
  for (const content of candidates) {
    const result = await noteIngestedContent(content, { env, now, queueSource: 'historical' });
    if (result.recorded && !result.duplicate) queued += 1;
  }
  const result = await runClassificationPass({ env, now, platform: 'youtube', limit: 1, provider, deadlineMs: 15000, owner: 'ugc-youtube-genre' });
  return { queued, processed: result.processed || 0, code: result.code || null, results: result.results || [] };
}

module.exports = { runYouTubeClassification };
