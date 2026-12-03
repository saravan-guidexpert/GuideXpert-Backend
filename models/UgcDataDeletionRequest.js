'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');

const ugcDataDeletionRequestSchema = new mongoose.Schema({
  requestKey: { type: String, required: true, maxlength: 120 },
  requesterId: { type: mongoose.Schema.Types.ObjectId, required: true },
  creatorId: { type: mongoose.Schema.Types.ObjectId, required: true },
  accountId: { type: mongoose.Schema.Types.ObjectId, required: true },
  platform: { type: String, enum: ['instagram', 'youtube'], default: null },
  scope: { type: String, required: true, maxlength: 80 },
  status: {
    type: String,
    enum: ['verification_required', 'pending', 'processing', 'completed', 'failed', 'recorded'],
    default: 'verification_required',
    required: true,
  },
  recordedAt: { type: Date, required: true },
  dueAt: { type: Date, required: true },
  completedAt: { type: Date, default: null },
  attempts: { type: Number, default: 0 },
  failureCode: { type: String, default: null, maxlength: 80 },
  deletedCounts: { type: mongoose.Schema.Types.Mixed, default: null },
}, {
  collection: 'ugc_data_deletion_requests',
  timestamps: true,
});

ugcDataDeletionRequestSchema.index(
  { requestKey: 1 },
  { unique: true, name: 'ugc_data_deletion_request_key' }
);

module.exports = bindUgcModel('UgcDataDeletionRequest', ugcDataDeletionRequestSchema);
