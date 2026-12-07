'use strict';

const UgcContentAssociation = require('../../../models/UgcContentAssociation');
const UgcContentClassification = require('../../../models/UgcContentClassification');
const UgcClassificationAttempt = require('../../../models/UgcClassificationAttempt');

async function readClassificationSummary(accountId) {
  const contentIds = await UgcContentAssociation.distinct('contentId', { accountId });
  if (!contentIds.length) return { totalPosts: 0, queued: 0, classified: 0, failed: 0 };

  const contentId = { $in: contentIds };
  const [queued, classified, failed] = await Promise.all([
    UgcClassificationAttempt.distinct('contentId', {
      contentId,
      status: { $in: ['pending', 'awaiting_evidence', 'processing', 'budget_blocked'] },
    }),
    UgcContentClassification.distinct('contentId', { contentId, active: true }),
    UgcClassificationAttempt.distinct('contentId', {
      contentId,
      status: { $in: ['failed', 'provider_failed', 'provider_unavailable', 'submission_unknown'] },
    }),
  ]);
  return { totalPosts: contentIds.length, queued: queued.length, classified: classified.length, failed: failed.length };
}

module.exports = { readClassificationSummary };
