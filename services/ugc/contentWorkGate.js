'use strict';

const UgcContent = require('../../models/UgcContent');
const UgcContentAssociation = require('../../models/UgcContentAssociation');
const UgcContentMetricSnapshot = require('../../models/UgcContentMetricSnapshot');

/**
 * Classification may proceed only while the post still belongs to an active account. Older isolated
 * classification fixtures can contain content without account associations; those remain processable only
 * when the content is not locked for deletion and has no orphaned account observations.
 */
async function contentHasEligibleAccount(contentId) {
  const content = await UgcContent.findById(contentId).select('deletionLockRef').lean();
  if (!content || content.deletionLockRef) return false;
  const associationCount = await UgcContentAssociation.countDocuments({ contentId });
  if (!associationCount) {
    return (await UgcContentMetricSnapshot.countDocuments({ contentId })) === 0;
  }
  const rows = await UgcContentAssociation.aggregate([
    { $match: { contentId } },
    { $lookup: { from: 'ugc_creator_accounts', localField: 'accountId', foreignField: '_id', as: 'account' } },
    { $unwind: '$account' },
    { $match: { 'account.status': 'active', 'account.deletionStatus': null } },
    { $lookup: { from: 'ugc_creators', localField: 'account.creatorId', foreignField: '_id', as: 'creator' } },
    { $unwind: '$creator' },
    { $match: { 'creator.status': 'active' } },
    { $limit: 1 },
    { $project: { _id: 1 } },
  ]);
  return rows.length > 0;
}

module.exports = { contentHasEligibleAccount };
