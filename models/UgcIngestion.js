'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');

const INGESTION_STATUSES = ['pending', 'processing', 'completed', 'partially_completed', 'failed', 'skipped'];

const failureSchema = new mongoose.Schema({
  key: { type: String, required: true, maxlength: 160 },
  code: { type: String, required: true, maxlength: 80 },
  message: { type: String, required: true, maxlength: 300 },
}, { _id: false });

const ugcIngestionSchema = new mongoose.Schema({
  executionId: { type: mongoose.Schema.Types.ObjectId, ref: 'UgcProviderExecution', required: true },
  accountId: { type: mongoose.Schema.Types.ObjectId, ref: 'UgcCreatorAccount', required: true },
  creatorId: { type: mongoose.Schema.Types.ObjectId, ref: 'UgcCreator', required: true },
  platform: { type: String, enum: ['instagram', 'youtube'], required: true },
  operation: { type: String, required: true, maxlength: 40 },
  status: { type: String, enum: INGESTION_STATUSES, default: 'pending', required: true },
  attemptCount: { type: Number, default: 0, min: 0 },
  claimToken: { type: String, default: null, maxlength: 80 },
  claimOwner: { type: String, default: null, maxlength: 80 },
  claimExpiresAt: { type: Date, default: null },
  startedAt: { type: Date, default: null },
  completedAt: { type: Date, default: null },
  resultFingerprint: { type: String, default: null, maxlength: 64 },
  progress: {
    total: { type: Number, default: 0, min: 0 },
    completedKeys: { type: [String], default: [] },
    failed: { type: [failureSchema], default: [] },
  },
  error: {
    code: { type: String, default: null, maxlength: 80 },
    message: { type: String, default: null, maxlength: 300 },
  },
  recovery: {
    lastStep: { type: String, default: null, maxlength: 40 },
    interrupted: { type: Boolean, default: false },
  },
}, {
  collection: 'ugc_ingestions',
  timestamps: true,
});

ugcIngestionSchema.index(
  { executionId: 1 },
  { unique: true, name: 'ugc_ingestions_execution' }
);
ugcIngestionSchema.index(
  { status: 1, claimExpiresAt: 1 },
  { name: 'ugc_ingestions_claim' }
);

const UgcIngestion = bindUgcModel('UgcIngestion', ugcIngestionSchema);
module.exports = UgcIngestion;
module.exports.INGESTION_STATUSES = INGESTION_STATUSES;
