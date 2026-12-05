'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');

const REVIEW_STATUSES = ['unreviewed', 'approved', 'corrected', 'rejected', 'insufficient'];
const OUTCOMES = ['classified', 'insufficient_evidence', 'review_required'];

const correctionSchema = new mongoose.Schema({
  action: { type: String, required: true, maxlength: 40 },
  reviewerId: { type: String, required: true, maxlength: 80 },
  at: { type: Date, required: true },
  primaryGenre: { type: String, default: null, maxlength: 80 },
  secondaryGenres: { type: [String], default: [] },
  note: { type: String, default: null, maxlength: 300 },
  intelligence: { type: mongoose.Schema.Types.Mixed, default: undefined },
}, { _id: false });

const ugcContentClassificationSchema = new mongoose.Schema({
  contentId: { type: mongoose.Schema.Types.ObjectId, required: true },
  platform: { type: String, enum: ['instagram', 'youtube'], required: true },
  platformContentId: { type: String, required: true, maxlength: 128 },
  version: { type: Number, required: true, min: 1 },
  active: { type: Boolean, required: true, default: false },
  locked: { type: Boolean, required: true, default: false },
  primaryGenre: { type: String, required: true, maxlength: 80 },
  secondaryGenres: { type: [String], default: [] },
  presentationStyle: { type: String, required: true, maxlength: 40 },
  promotionalIntent: { type: String, required: true, maxlength: 40 },
  sponsorshipIndicators: { type: [String], default: [] },
  evidenceMode: { type: String, required: true, maxlength: 40 },
  evidenceFingerprint: { type: String, required: true, maxlength: 80 },
  modelId: { type: String, required: true, maxlength: 80 },
  // Real attribution of the request that produced this row. provider 'none' means no model was called.
  provider: { type: String, default: null, maxlength: 20 },
  modelCalled: { type: Boolean, default: null },
  failureReason: { type: String, default: null, maxlength: 80 },
  evidenceSupplied: { type: mongoose.Schema.Types.Mixed, default: null },
  // Audited metadata corrections that preserve prior values (never overwrites history silently).
  provenance: { type: [mongoose.Schema.Types.Mixed], default: [] },
  taxonomyVersion: { type: String, required: true, maxlength: 40 },
  promptVersion: { type: String, required: true, maxlength: 40 },
  classifiedAt: { type: Date, required: true },
  modelConfidence: { type: Number, default: null },
  confidenceMeaning: { type: String, required: true, default: 'model_reported_uncalibrated' },
  explanation: { type: String, required: true, maxlength: 600 },
  topics: { type: [String], default: [] },
  contentFormat: { type: String, default: null, maxlength: 40 },
  language: { type: String, default: null, maxlength: 40 },
  languages: { type: [String], default: [] },
  keywords: { type: [String], default: [] },
  evidenceTypes: { type: [String], default: [] },
  confidenceIndicator: { type: String, default: null, maxlength: 40 },
  missingEvidence: { type: [String], default: [] },
  reviewRequired: { type: Boolean, default: false },
  contentTitle: { type: String, default: null, maxlength: 100 },
  detailedGenre: { type: String, default: null, maxlength: 100 },
  // The specific niche within the primary genre. Null on rows classified before it existed.
  subgenre: { type: String, default: null, maxlength: 100 },
  contentSummary: { type: String, default: null, maxlength: 800 },
  contentIntent: { type: String, default: null, maxlength: 40 },
  keyTakeaways: { type: [String], default: [] },
  evidenceCoverage: { type: mongoose.Schema.Types.Mixed, default: null },
  status: { type: String, enum: OUTCOMES, required: true },
  reviewStatus: { type: String, enum: REVIEW_STATUSES, required: true, default: 'unreviewed' },
  modelOutput: { type: mongoose.Schema.Types.Mixed, required: true },
  corrections: { type: [correctionSchema], default: [] },
  sourceAttemptId: { type: mongoose.Schema.Types.ObjectId, required: true },
}, {
  collection: 'ugc_content_classifications',
  timestamps: true,
});

ugcContentClassificationSchema.index(
  { contentId: 1, evidenceFingerprint: 1, taxonomyVersion: 1, promptVersion: 1, modelId: 1 },
  { unique: true, name: 'ugc_content_classifications_config' }
);
ugcContentClassificationSchema.index(
  { contentId: 1 },
  { unique: true, partialFilterExpression: { active: true }, name: 'ugc_content_classifications_active' }
);
ugcContentClassificationSchema.index(
  { contentId: 1, version: -1 },
  { name: 'ugc_content_classifications_history' }
);
ugcContentClassificationSchema.index(
  { reviewStatus: 1, active: 1 },
  { name: 'ugc_content_classifications_review' }
);

module.exports = bindUgcModel('UgcContentClassification', ugcContentClassificationSchema);
module.exports.REVIEW_STATUSES = REVIEW_STATUSES;
