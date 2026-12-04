'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');

const STATUSES = ['prepared_inactive', 'active', 'paused', 'revoked', 'expired'];

// Hard schema ceilings. They cannot be exceeded even by a mistaken preparation call.
const HARD_MAX_MONTHLY_USD = 10;
const HARD_MAX_DAILY_USD = 1;
const HARD_MAX_PER_CONTENT_USD = 0.05;

function mustStayFalse(value) {
  return value === false;
}

const auditSchema = new mongoose.Schema({
  action: { type: String, required: true, maxlength: 60 },
  at: { type: Date, required: true },
  actorId: { type: mongoose.Schema.Types.ObjectId, default: null },
  note: { type: String, default: '', maxlength: 200 },
}, { _id: false });

const ugcRecurringClassificationPolicySchema = new mongoose.Schema({
  code: { type: String, required: true, maxlength: 80 },
  status: { type: String, enum: STATUSES, required: true, default: 'prepared_inactive' },
  platform: { type: String, enum: ['instagram'], required: true, default: 'instagram' },
  contentTypes: { type: [String], default: () => ['reel', 'video', 'carousel', 'image'] },
  classificationModel: { type: String, required: true, default: 'gpt-6-luna', maxlength: 80 },
  transcriptionModel: { type: String, required: true, default: 'gpt-transcribe', maxlength: 80 },
  promptVersion: { type: String, required: true, maxlength: 80 },
  taxonomyVersion: { type: String, required: true, maxlength: 80 },

  // Ceilings (USD). Reservations are taken at maxPerContentUsd and settled to the actual amount.
  monthlyCeilingUsd: { type: Number, required: true, min: 0, max: HARD_MAX_MONTHLY_USD },
  dailyCeilingUsd: { type: Number, required: true, min: 0, max: HARD_MAX_DAILY_USD },
  maxPerContentUsd: { type: Number, required: true, min: 0, max: HARD_MAX_PER_CONTENT_USD },
  maxClassificationRequestsPerDay: { type: Number, required: true, min: 0, max: 200 },
  maxTranscriptionRequestsPerDay: { type: Number, required: true, min: 0, max: 200 },
  maxConcurrentJobs: { type: Number, required: true, min: 1, max: 2, default: 1 },
  maxDurationSeconds: { type: Number, required: true, min: 1, max: 180, default: 60 },
  maxFrames: { type: Number, required: true, min: 1, max: 12, default: 4 },
  maxOutputTokens: { type: Number, required: true, min: 1, max: 4096, default: 1024 },

  // Planning provenance. The exchange rate is an owner-supplied planning assumption, never a quote.
  planning: {
    monthlyInr: { type: Number, default: null },
    inrPerUsd: { type: Number, default: null },
    derivedMonthlyUsd: { type: Number, default: null },
    exchangeRateVerified: { type: Boolean, default: false },
    note: { type: String, default: '', maxlength: 300 },
  },

  // Fixed safety invariants. The schema refuses any other value.
  retries: { type: Number, required: true, min: 0, max: 0, default: 0 },
  providerFallback: { type: Boolean, required: true, default: false, validate: mustStayFalse },
  storeProviderPayload: { type: Boolean, required: true, default: false, validate: mustStayFalse },
  reclassifyExisting: { type: Boolean, required: true, default: false, validate: mustStayFalse },
  historicalBackfill: { type: Boolean, required: true, default: false, validate: mustStayFalse },
  aiComparisonAuthorized: { type: Boolean, required: true, default: false, validate: mustStayFalse },

  // Reservations currently between admission and settlement (bounded by maxConcurrentJobs).
  inFlight: { type: Number, required: true, min: 0, default: 0 },
  // One token per held concurrency slot. Taking and returning a slot is idempotent, so a crash cannot leak one forever.
  slots: { type: [new mongoose.Schema({ token: { type: String, required: true, maxlength: 64 }, at: { type: Date, required: true } }, { _id: false })], default: [] },

  activatedAt: { type: Date, default: null },
  activatedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
  expiresAt: { type: Date, default: null },
  pausedAt: { type: Date, default: null },
  pausedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
  pauseReason: { type: String, default: null, maxlength: 200 },
  revokedAt: { type: Date, default: null },
  revokedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
  revokeReason: { type: String, default: null, maxlength: 200 },
  notes: { type: String, default: '', maxlength: 500 },
  audit: { type: [auditSchema], default: [] },
}, {
  collection: 'ugc_recurring_classification_policies',
  timestamps: true,
});

ugcRecurringClassificationPolicySchema.index({ code: 1 }, { unique: true, name: 'ugc_recurring_classification_policy_code' });
// At most one policy may be spendable (active or paused) at a time.
ugcRecurringClassificationPolicySchema.index(
  { platform: 1 },
  {
    unique: true,
    name: 'ugc_recurring_classification_policy_single_live',
    partialFilterExpression: { status: { $in: ['active', 'paused'] } },
  }
);

module.exports = bindUgcModel('UgcRecurringClassificationPolicy', ugcRecurringClassificationPolicySchema);
module.exports.STATUSES = STATUSES;
module.exports.HARD_MAX_MONTHLY_USD = HARD_MAX_MONTHLY_USD;
module.exports.HARD_MAX_DAILY_USD = HARD_MAX_DAILY_USD;
module.exports.HARD_MAX_PER_CONTENT_USD = HARD_MAX_PER_CONTENT_USD;
