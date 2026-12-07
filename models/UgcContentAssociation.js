'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');
const { PLATFORMS, RELATIONSHIPS } = require('../services/ugc/persistence/schema');

const ugcContentAssociationSchema = new mongoose.Schema({
  accountId: { type: mongoose.Schema.Types.ObjectId, ref: 'UgcCreatorAccount', required: true },
  creatorId: { type: mongoose.Schema.Types.ObjectId, ref: 'UgcCreator', required: true },
  contentId: { type: mongoose.Schema.Types.ObjectId, ref: 'UgcContent', required: true },
  platform: { type: String, enum: PLATFORMS, required: true },
  trackedPlatformAccountId: { type: String, required: true, maxlength: 128 },
  relationship: { type: String, enum: RELATIONSHIPS, required: true },
  collaboratorOwned: { type: Boolean, required: true },
  relationshipEvidence: { type: String, default: null, maxlength: 80 },
  publishedAt: { type: Date, default: null },
  firstObservedAt: { type: Date, required: true },
  lastObservedAt: { type: Date, required: true },
  firstSourceExecutionId: { type: mongoose.Schema.Types.ObjectId, ref: 'UgcProviderExecution', required: true },
  lastSourceExecutionId: { type: mongoose.Schema.Types.ObjectId, ref: 'UgcProviderExecution', required: true },
}, {
  collection: 'ugc_content_associations',
  timestamps: true,
});

ugcContentAssociationSchema.index(
  { accountId: 1, contentId: 1 },
  { unique: true, name: 'ugc_content_association_account' }
);
ugcContentAssociationSchema.index({ contentId: 1, accountId: 1 }, { name: 'ugc_content_association_content' });
ugcContentAssociationSchema.index(
  { creatorId: 1, publishedAt: -1, contentId: 1 },
  { name: 'ugc_content_association_creator' }
);
ugcContentAssociationSchema.index(
  { accountId: 1, publishedAt: -1 },
  { name: 'ugc_content_association_account_published' }
);
ugcContentAssociationSchema.index(
  { accountId: 1, firstObservedAt: -1 },
  { name: 'ugc_content_association_first_observed' }
);

module.exports = bindUgcModel('UgcContentAssociation', ugcContentAssociationSchema);
