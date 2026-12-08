'use strict';

const UgcContent = require('../../models/UgcContent');
const UgcContentAssociation = require('../../models/UgcContentAssociation');
const UgcContentMetricSnapshot = require('../../models/UgcContentMetricSnapshot');

const UgcCreatorAccount = require('../../models/UgcCreatorAccount');
const { withUgcTransaction } = require('./accountWriteGate');

async function eligibleAccount(contentId, session, allowArchived) {
  const association = await UgcContentAssociation.exists({ contentId }).session(session);
  if (!association) {
    // Legacy content fixtures may have no account associations or observations.
    return (await UgcContentMetricSnapshot.exists({ contentId }).session(session)) ? null : { legacy: true };
  }
  const rows = await UgcContentAssociation.aggregate([
    { $match: { contentId } },
    { $lookup: { from: 'ugc_creator_accounts', localField: 'accountId', foreignField: '_id', as: 'account' } },
    { $unwind: '$account' },
    { $match: { 'account.deletionStatus': null, ...(allowArchived ? {} : { 'account.status': 'active' }) } },
    { $lookup: { from: 'ugc_creators', localField: 'account.creatorId', foreignField: '_id', as: 'creator' } },
    { $unwind: '$creator' },
    ...(allowArchived ? [] : [{ $match: { 'creator.status': 'active' } }]),
    { $limit: 1 },
    { $project: { accountId: 1 } },
  ]).session(session);
  return rows[0] || null;
}

async function contentHasEligibleAccount(contentId) {
  const content = await UgcContent.exists({ _id: contentId, deletionLockRef: null });
  return Boolean(content && await eligibleAccount(contentId, null, false));
}

async function withContentWrite(contentId, work, { allowArchived = false } = {}) {
  return withUgcTransaction(UgcContent.db, async (session) => {
    if (!session) {
      const content = await UgcContent.exists({ _id: contentId, deletionLockRef: null });
      return content && await eligibleAccount(contentId, null, allowArchived) ? work(null) : null;
    }
    const content = await UgcContent.updateOne(
      { _id: contentId, deletionLockRef: null }, { $inc: { associationRevision: 1 } }, { session },
    );
    if (!content.matchedCount) return null;
    const eligible = await eligibleAccount(contentId, session, allowArchived);
    if (!eligible) return null;
    if (eligible.accountId) {
      const account = await UgcCreatorAccount.updateOne(
        { _id: eligible.accountId, deletionStatus: null, ...(allowArchived ? {} : { status: 'active' }) },
        { $inc: { workRevision: 1 } }, { session },
      );
      if (!account.matchedCount) return null;
    }
    return work(session);
  });
}

module.exports = { contentHasEligibleAccount, withContentWrite };
