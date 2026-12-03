'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');

const ATTEMPT_STATUSES = [
  'pending',
  'awaiting_evidence',
  'processing',
  'classified',
  'insufficient_evidence',
  'review_required',
  'failed',
  'skipped',
  'provider_unavailable',
  'provider_failed',
  'submission_unknown',
  'budget_blocked',
];

const ugcClassificationAttemptSchema = new mongoose.Schema({
  idempotencyKey: { type: String, required: true, maxlength: 80 },
  contentId: { type: mongoose.Schema.Types.ObjectId, required: true },
  platform: { type: String, enum: ['instagram', 'youtube'], required: true },
  platformContentId: { type: String, required: true, maxlength: 128 },
  evidenceFingerprint: { type: String, required: true, maxlength: 80 },
  taxonomyVersion: { type: String, required: true, maxlength: 40 },
  promptVersion: { type: String, required: true, maxlength: 40 },
  modelId: { type: String, required: true, maxlength: 80 },
  status: { type: String, enum: ATTEMPT_STATUSES, required: true },
  attemptCount: { type: Number, default: 0, min: 0 },
  maxAttempts: { type: Number, required: true, min: 1, max: 5 },
  ambiguous: { type: Boolean, default: false },
  leaseToken: { type: String, default: null, maxlength: 80 },
  leaseOwner: { type: String, default: null, maxlength: 80 },
  leaseExpiresAt: { type: Date, default: null },
  submissionStarted: { type: Boolean, default: false },
  error: {
    code: { type: String, default: null, maxlength: 80 },
    message: { type: String, default: null, maxlength: 300 },
    retryable: { type: Boolean, default: false },
    submission: { type: String, default: null, maxlength: 20 },
  },
  classificationId: { type: mongoose.Schema.Types.ObjectId, default: null },
  invalidResponseSummary: { type: mongoose.Schema.Types.Mixed, default: null },
  usage: {
    inputTokens: { type: Number, default: null },
    cachedInputTokens: { type: Number, default: null },
    cacheWrite30mTokens: { type: Number, default: null },
    cacheWrite12hTokens: { type: Number, default: null },
    outputTokens: { type: Number, default: null },
    usageDerivedCostUsd: { type: Number, default: null },
  },
}, {
  collection: 'ugc_classification_attempts',
  timestamps: true,
});

ugcClassificationAttemptSchema.index(
  { idempotencyKey: 1 },
  { unique: true, name: 'ugc_classification_attempts_key' }
);
ugcClassificationAttemptSchema.index(
  { contentId: 1 },
  { unique: true, name: 'ugc_classification_attempts_content' }
);
ugcClassificationAttemptSchema.index(
  { status: 1, createdAt: 1 },
  { name: 'ugc_classification_attempts_pending', partialFilterExpression: { status: 'pending' } }
);
ugcClassificationAttemptSchema.index(
  { status: 1, leaseExpiresAt: 1 },
  { name: 'ugc_classification_attempts_lease', partialFilterExpression: { status: 'processing' } }
);

module.exports = bindUgcModel('UgcClassificationAttempt', ugcClassificationAttemptSchema);
module.exports.ATTEMPT_STATUSES = ATTEMPT_STATUSES;
