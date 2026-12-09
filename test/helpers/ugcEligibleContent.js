'use strict';

/**
 * Stores a piece of content together with the active account and active creator that classification work now
 * requires (see services/ugc/contentWorkGate.js). Raw inserts keep fixtures independent of unrelated schema fields.
 */

const mongoose = require('mongoose');
const UgcCreator = require('../../models/UgcCreator');
const UgcCreatorAccount = require('../../models/UgcCreatorAccount');
const UgcContent = require('../../models/UgcContent');
const UgcContentAssociation = require('../../models/UgcContentAssociation');

async function seedEligibleContent({ contentId = new mongoose.Types.ObjectId(), platform = 'instagram', platformContentId } = {}) {
  const now = new Date();
  const creatorId = new mongoose.Types.ObjectId();
  const accountId = new mongoose.Types.ObjectId();
  const key = platformContentId || String(contentId);
  await UgcCreator.collection.insertOne({ _id: creatorId, displayName: 'Fixture creator', status: 'active', createdAt: now, updatedAt: now });
  await UgcCreatorAccount.collection.insertOne({
    _id: accountId, creatorId, platform, status: 'active', deletionStatus: null,
    normalizedAccountKey: String(accountId), handle: 'fixture', verification: {}, createdAt: now, updatedAt: now,
  });
  await UgcContent.collection.insertOne({ _id: contentId, platform, platformContentId: key, createdAt: now });
  await UgcContentAssociation.collection.insertOne({
    _id: new mongoose.Types.ObjectId(), contentId, accountId, creatorId, platform,
  });
  return { contentId, accountId, creatorId };
}

async function clearEligibleContent() {
  for (const model of [UgcCreator, UgcCreatorAccount, UgcContent, UgcContentAssociation]) {
    await model.collection.deleteMany({});
  }
}

module.exports = { seedEligibleContent, clearEligibleContent };
