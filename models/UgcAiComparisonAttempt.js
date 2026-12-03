'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');

const ATTEMPT_STATUSES = [
  'pending',
  'processing',
  'completed',
  'insufficient_evidence',
  'provider_unavailable',
  'provider_failed',
  'submission_unknown',
  'budget_blocked',
  'invalid_response',
];

const ugcAiComparisonAttemptSchema = new mongoose.Schema({
  idempotencyKey: { type: String, required: true, maxlength: 120 },
  evidenceFingerprint: { type: String, required: true, maxlength: 80 },
  promptVersion: { type: String, required: true, maxlength: 40 },
  schemaVersion: { type: String, required: true, maxlength: 40 },
  modelId: { type: String, required: true, maxlength: 80 },
  subjects: {
    type: [{
      type: { type: String, enum: ['creator', 'account'], required: true },
      id: { type: String, required: true, maxlength: 40 },
    }],
    required: true,
  },
  scope: { type: String, default: 'operational', maxlength: 40 },
  objective: { type: String, required: true, maxlength: 80 },
  requirements: { type: mongoose.Schema.Types.Mixed, default: null },
  status: { type: String, enum: ATTEMPT_STATUSES, required: true },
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
  comparisonId: { type: mongoose.Schema.Types.ObjectId, default: null },
  usage: {
    inputTokens: { type: Number, default: null },
    cachedInputTokens: { type: Number, default: null },
    cacheWrite30mTokens: { type: Number, default: null },
    cacheWrite12hTokens: { type: Number, default: null },
    outputTokens: { type: Number, default: null },
    usageDerivedCostUsd: { type: Number, default: null },
  },
  requestId: { type: String, default: null, maxlength: 80 },
  providerResponseId: { type: String, default: null, maxlength: 120 },
  adminId: { type: mongoose.Schema.Types.ObjectId, default: null },
  parentComparisonId: { type: mongoose.Schema.Types.ObjectId, default: null },
  financialSettlementStatus: { type: String, default: 'none', maxlength: 40 },
  ledgerProvider: { type: String, default: 'openai-comparison', maxlength: 40 },
}, {
  collection: 'ugc_ai_comparison_attempts',
  timestamps: true,
});

ugcAiComparisonAttemptSchema.index(
  { idempotencyKey: 1 },
  { unique: true, name: 'ugc_ai_comparison_attempts_key' }
);
ugcAiComparisonAttemptSchema.index(
  { status: 1, leaseExpiresAt: 1 },
  { name: 'ugc_ai_comparison_attempts_lease', partialFilterExpression: { status: 'processing' } }
);
ugcAiComparisonAttemptSchema.index(
  { evidenceFingerprint: 1, objective: 1 },
  { name: 'ugc_ai_comparison_attempts_fingerprint' }
);

module.exports = bindUgcModel('UgcAiComparisonAttempt', ugcAiComparisonAttemptSchema);
module.exports.ATTEMPT_STATUSES = ATTEMPT_STATUSES;
