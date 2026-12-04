'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');

/**
 * Atomic monthly counters (integer units of 1e-8 USD) and per-day transcription request counts for one
 * recurring classification account (shared by every policy code, so replacing a policy never resets spending). The daily dollar ceiling and classification request ceiling live in the existing
 * ugc_budget_days provider ledger; this document adds the month and the transcription counter.
 */
const ugcClassificationUsagePeriodSchema = new mongoose.Schema({
  policyCode: { type: String, required: true, maxlength: 80 },
  monthKey: { type: String, required: true, maxlength: 7 },
  monthCommittedUnits: { type: Number, default: 0 },
  monthReservedUnits: { type: Number, default: 0 },
  monthConfirmedUnits: { type: Number, default: 0 },
  monthEstimatedUnits: { type: Number, default: 0 },
  monthUnresolvedUnits: { type: Number, default: 0 },
  monthClassificationRequests: { type: Number, default: 0 },
  monthTranscriptionRequests: { type: Number, default: 0 },
  // Entries currently counted in the month's committed total. Gates every increment and decrement so each applies once.
  reservedEntryIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },
  // days.dYYYYMMDD.transcriptionRequests
  days: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
}, {
  collection: 'ugc_classification_usage_periods',
  timestamps: true,
  minimize: false,
});

ugcClassificationUsagePeriodSchema.index(
  { policyCode: 1, monthKey: 1 },
  { unique: true, name: 'ugc_classification_usage_period' }
);

module.exports = bindUgcModel('UgcClassificationUsagePeriod', ugcClassificationUsagePeriodSchema);
