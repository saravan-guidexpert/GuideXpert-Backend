'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');

const COMPARISON_STATUSES = [
  'completed',
  'insufficient_evidence',
  'invalid_response',
  'provider_failed',
  'submission_unknown',
];

const ugcAiComparisonSchema = new mongoose.Schema({
  adminId: { type: mongoose.Schema.Types.ObjectId, default: null },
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
  period: {
    publishedFrom: { type: String, default: null },
    publishedTo: { type: String, default: null },
    observedAt: { type: String, default: null },
  },
  dataSnapshot: { type: mongoose.Schema.Types.Mixed, default: null },
  evidenceFingerprint: { type: String, required: true, maxlength: 80 },
  result: { type: mongoose.Schema.Types.Mixed, default: null },
  provider: { type: String, default: 'openai', maxlength: 40 },
  model: { type: String, required: true, maxlength: 80 },
  promptVersion: { type: String, required: true, maxlength: 40 },
  schemaVersion: { type: String, required: true, maxlength: 40 },
  generatedAt: { type: Date, required: true },
  tokenUsage: {
    inputTokens: { type: Number, default: null },
    cachedInputTokens: { type: Number, default: null },
    cacheWrite30mTokens: { type: Number, default: null },
    cacheWrite12hTokens: { type: Number, default: null },
    outputTokens: { type: Number, default: null },
  },
  usageDerivedCostUsd: { type: Number, default: null },
  status: { type: String, enum: COMPARISON_STATUSES, required: true },
  requestId: { type: String, default: null, maxlength: 80 },
  providerResponseId: { type: String, default: null, maxlength: 120 },
  financialSettlementStatus: { type: String, default: 'settled_usage', maxlength: 40 },
  ledgerProvider: { type: String, default: 'openai-comparison', maxlength: 40 },
  potentiallyOutdated: { type: Boolean, default: false },
  currentEvidenceFingerprint: { type: String, default: null, maxlength: 80 },
  parentComparisonId: { type: mongoose.Schema.Types.ObjectId, default: null },
  attemptId: { type: mongoose.Schema.Types.ObjectId, default: null },
}, {
  collection: 'ugc_ai_comparisons',
  timestamps: true,
});

ugcAiComparisonSchema.index(
  { evidenceFingerprint: 1, objective: 1, status: 1 },
  { name: 'ugc_ai_comparisons_fingerprint' }
);
ugcAiComparisonSchema.index(
  { generatedAt: -1 },
  { name: 'ugc_ai_comparisons_generated' }
);
ugcAiComparisonSchema.index(
  { adminId: 1, generatedAt: -1 },
  { name: 'ugc_ai_comparisons_admin' }
);

module.exports = bindUgcModel('UgcAiComparison', ugcAiComparisonSchema);
module.exports.COMPARISON_STATUSES = COMPARISON_STATUSES;
