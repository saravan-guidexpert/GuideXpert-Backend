'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');

const ugcAccountDeletionSchema = new mongoose.Schema({
  previewId: { type: mongoose.Schema.Types.ObjectId, required: true },
  confirmationDigest: { type: String, required: true, maxlength: 64 },
  accountId: { type: mongoose.Schema.Types.ObjectId, required: true },
  creatorId: { type: mongoose.Schema.Types.ObjectId, required: true },
  platform: { type: String, enum: ['instagram', 'youtube'], required: true },
  scope: { type: String, enum: ['account'], required: true, default: 'account' },
  status: {
    type: String,
    enum: ['requested', 'preparing', 'processing', 'completed', 'failed', 'blocked'],
    required: true,
    default: 'requested',
  },
  requestedBy: { type: mongoose.Schema.Types.ObjectId, required: true },
  requestedAt: { type: Date, required: true, default: Date.now },
  completedAt: { type: Date, default: null },
  nextAttemptAt: { type: Date, default: null },
  lastDispatchedAt: { type: Date, default: null },
  manualReviewRequired: { type: Boolean, default: false },
  blockers: { type: mongoose.Schema.Types.Mixed, default: null },
  retryCount: { type: Number, default: 0, min: 0 },
  counts: { type: mongoose.Schema.Types.Mixed, required: true },
  removedCounts: { type: mongoose.Schema.Types.Mixed, default: {} },
  phase: { type: String, default: 'prepare', maxlength: 40 },
  failureCode: { type: String, default: null, maxlength: 80 },
  leaseToken: { type: String, default: null, maxlength: 80 },
  leaseExpiresAt: { type: Date, default: null },
}, {
  collection: 'ugc_account_deletions',
  timestamps: true,
});

ugcAccountDeletionSchema.index({ previewId: 1 }, { unique: true, name: 'ugc_account_deletions_preview' });
ugcAccountDeletionSchema.index({ confirmationDigest: 1 }, { unique: true, name: 'ugc_account_deletions_confirmation' });
ugcAccountDeletionSchema.index({ status: 1, requestedAt: -1 }, { name: 'ugc_account_deletions_history' });
ugcAccountDeletionSchema.index({ status: 1, lastDispatchedAt: 1, requestedAt: 1 }, { name: 'ugc_account_deletions_dispatch' });
ugcAccountDeletionSchema.index({ accountId: 1, status: 1 }, { name: 'ugc_account_deletions_account' });

module.exports = bindUgcModel('UgcAccountDeletion', ugcAccountDeletionSchema);
