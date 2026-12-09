'use strict';

/**
 * One definition of "an account is being or has been deleted".
 *
 * An account with any non-null `deletionStatus` (requested, preparing, processing, blocked, failed or
 * completed) is excluded from every operational read and from processing, immediately when deletion is
 * confirmed. This is separate from an ordinary archive, which stays visible in archived views.
 *
 * Content is deletion-blocked only when EVERY account associated with it is being deleted. Content shared
 * with a surviving account stays visible, and creators keep their other accounts.
 */

const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcContentAssociation = require('../../../models/UgcContentAssociation');
const UgcCreator = require('../../../models/UgcCreator');

const OPERATIONAL_ACCOUNT = Object.freeze({ deletionStatus: null });
const DELETING_ACCOUNT = Object.freeze({ deletionStatus: { $ne: null } });
const MAX_BLOCKED_CONTENT = 50000;
const QUERY_MS = 5000;

function isDeletionAffected(account) {
  return Boolean(account && account.deletionStatus);
}

async function contentOnlyAssociatedWith(accountIds) {
  if (accountIds.length === 0) return [];
  const rows = await UgcContentAssociation.aggregate([
    { $match: { accountId: { $in: accountIds } } },
    { $group: { _id: '$contentId' } },
    { $limit: MAX_BLOCKED_CONTENT },
    { $lookup: {
      from: UgcContentAssociation.collection.name,
      let: { content: '$_id' },
      pipeline: [
        { $match: { $expr: { $and: [{ $eq: ['$contentId', '$$content'] }, { $not: [{ $in: ['$accountId', accountIds] }] }] } } },
        { $limit: 1 },
        { $project: { _id: 1 } },
      ],
      as: 'survivor',
    } },
    { $match: { 'survivor.0': { $exists: false } } },
    { $project: { _id: 1 } },
  ]).option({ maxTimeMS: QUERY_MS });
  return rows.map((row) => row._id);
}

/** Ids of content whose only associations are with accounts under deletion. Bounded and read-only. */
async function readDeletionBlockedContentIds() {
  const deletingIds = await UgcCreatorAccount.distinct('_id', DELETING_ACCOUNT).maxTimeMS(QUERY_MS);
  return contentOnlyAssociatedWith(deletingIds);
}

/**
 * Ids of content that no work (classification, queueing) may start for: every associated account is deleting,
 * archived or owned by an archived creator. Used so an unworkable item can never sit at the head of a queue.
 */
async function readUnworkableContentIds() {
  const archivedCreators = await UgcCreator.distinct('_id', { status: { $ne: 'active' } }).maxTimeMS(QUERY_MS);
  const accountIds = await UgcCreatorAccount.distinct('_id', {
    $or: [
      DELETING_ACCOUNT,
      { status: { $ne: 'active' } },
      ...(archivedCreators.length ? [{ creatorId: { $in: archivedCreators } }] : []),
    ],
  }).maxTimeMS(QUERY_MS);
  return contentOnlyAssociatedWith(accountIds);
}

module.exports = {
  OPERATIONAL_ACCOUNT,
  DELETING_ACCOUNT,
  isDeletionAffected,
  readDeletionBlockedContentIds,
  readUnworkableContentIds,
};
