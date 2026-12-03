'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');

const SYNC_STATUSES = [
  'pending',
  'processing',
  'awaiting_provider',
  'awaiting_ingestion',
  'completed',
  'partially_completed',
  'failed',
  'skipped',
  'cancelled',
];
const ACTIVE_SYNC_STATUSES = ['pending', 'processing', 'awaiting_provider', 'awaiting_ingestion'];

const ugcSynchronizationSchema = new mongoose.Schema({
  accountId: { type: mongoose.Schema.Types.ObjectId, ref: 'UgcCreatorAccount', required: true },
  creatorId: { type: mongoose.Schema.Types.ObjectId, ref: 'UgcCreator', required: true },
  platform: { type: String, enum: ['instagram', 'youtube'], required: true },
  intent: { type: String, enum: ['scheduled', 'manual'], required: true },
  scope: { type: String, enum: ['profile', 'content', 'full'], required: true },
  status: { type: String, enum: SYNC_STATUSES, default: 'pending', required: true },
  executionIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },
  ingestionIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },
  discoveredContentIds: { type: [String], default: [] },
  refreshedContentIds: { type: [String], default: [] },
  claimToken: { type: String, default: null, maxlength: 80 },
  claimOwner: { type: String, default: null, maxlength: 80 },
  claimExpiresAt: { type: Date, default: null },
  startedAt: { type: Date, default: null },
  completedAt: { type: Date, default: null },
  notBefore: { type: Date, default: null },
  occurrenceWindow: { type: String, default: null, maxlength: 20 },
  occurrenceIstDate: { type: String, default: null, maxlength: 10 },
  occurrenceClosesAt: { type: Date, default: null },
  error: {
    code: { type: String, default: null, maxlength: 80 },
    message: { type: String, default: null, maxlength: 300 },
  },
}, {
  collection: 'ugc_synchronizations',
  timestamps: true,
});

ugcSynchronizationSchema.index(
  { accountId: 1 },
  {
    unique: true,
    name: 'ugc_synchronizations_active',
    partialFilterExpression: { status: { $in: ACTIVE_SYNC_STATUSES } },
  }
);
ugcSynchronizationSchema.index(
  { accountId: 1, createdAt: -1 },
  { name: 'ugc_synchronizations_history' }
);
ugcSynchronizationSchema.index(
  { status: 1, claimExpiresAt: 1 },
  { name: 'ugc_synchronizations_lease' }
);
ugcSynchronizationSchema.index(
  { accountId: 1, startedAt: -1 },
  { name: 'ugc_synchronizations_started' }
);

const UgcSynchronization = bindUgcModel('UgcSynchronization', ugcSynchronizationSchema);
module.exports = UgcSynchronization;
module.exports.SYNC_STATUSES = SYNC_STATUSES;
module.exports.ACTIVE_SYNC_STATUSES = ACTIVE_SYNC_STATUSES;
