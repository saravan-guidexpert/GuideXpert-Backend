'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');

const ugcAccountDeletionPreviewSchema = new mongoose.Schema({
  tokenDigest: { type: String, required: true, maxlength: 64 },
  accountId: { type: mongoose.Schema.Types.ObjectId, required: true },
  creatorId: { type: mongoose.Schema.Types.ObjectId, required: true },
  platform: { type: String, enum: ['instagram', 'youtube'], required: true },
  previewHash: { type: String, required: true, maxlength: 64 },
  counts: { type: mongoose.Schema.Types.Mixed, required: true },
  previewedBy: { type: mongoose.Schema.Types.ObjectId, required: true },
  expiresAt: { type: Date, required: true },
}, {
  collection: 'ugc_account_deletion_previews',
  timestamps: true,
});

ugcAccountDeletionPreviewSchema.index({ tokenDigest: 1 }, { unique: true, name: 'ugc_account_deletion_previews_token' });
ugcAccountDeletionPreviewSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'ugc_account_deletion_previews_ttl' });
ugcAccountDeletionPreviewSchema.index({ accountId: 1, expiresAt: 1 }, { name: 'ugc_account_deletion_previews_account' });

module.exports = bindUgcModel('UgcAccountDeletionPreview', ugcAccountDeletionPreviewSchema);
