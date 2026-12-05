'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');

const STATES = ['reserved', 'settled', 'released'];

const auditSchema = new mongoose.Schema({
  action: { type: String, required: true, maxlength: 60 },
  at: { type: Date, required: true },
  note: { type: String, default: '', maxlength: 200 },
}, { _id: false });

/**
 * One row per content item ever admitted under a recurring policy. It is the per-content financial history:
 * reserved, then settled (confirmed + estimated + unresolved) or released (no provider work began).
 * Amounts are integer units of 1e-8 USD so concurrent increments never drift.
 */
const ugcClassificationSpendEntrySchema = new mongoose.Schema({
  policyCode: { type: String, default: 'unrestricted', maxlength: 80 },
  contentId: { type: mongoose.Schema.Types.ObjectId, required: true },
  platformContentId: { type: String, required: true, maxlength: 128 },
  dayKey: { type: String, required: true, maxlength: 10 },
  monthKey: { type: String, required: true, maxlength: 7 },
  state: { type: String, enum: STATES, required: true, default: 'reserved' },
  // admitted: nothing paid has started. paid_risk: a provider request may have started (never released).
  phase: { type: String, enum: ['admitted', 'paid_risk'], required: true, default: 'admitted' },
  reservationToken: { type: String, default: null, maxlength: 64 },
  // The concurrency slot held on the policy while this entry is between admission and finalization.
  slotToken: { type: String, default: null, maxlength: 64 },
  // Settlement and release are two-step (claim, then idempotent ledger updates); this marks the second step as unfinished.
  finalization: {
    pending: { type: Boolean, default: false },
    kind: { type: String, default: null, maxlength: 20 },
    at: { type: Date, default: null },
    ambiguous: { type: Boolean, default: false },
    returnTranscriptionSlot: { type: Boolean, default: false },
  },
  reservedUnits: { type: Number, required: true, min: 0 },
  confirmedUnits: { type: Number, default: 0, min: 0 },
  estimatedUnits: { type: Number, default: 0, min: 0 },
  unresolvedUnits: { type: Number, default: 0, min: 0 },
  overrunUnits: { type: Number, default: 0, min: 0 },
  transcription: {
    submitted: { type: Boolean, default: false },
    state: { type: String, default: null, maxlength: 40 },
    transcriptState: { type: String, default: null, maxlength: 40 },
  },
  classification: {
    submitted: { type: Boolean, default: false },
    state: { type: String, default: null, maxlength: 40 },
  },
  outcomeCode: { type: String, default: null, maxlength: 80 },
  leaseExpiresAt: { type: Date, default: null },
  // Sanitized cleanup telemetry only: a state and a count. Never a path or a URL.
  cleanup: {
    state: { type: String, default: null, maxlength: 30 },
    remainingEntries: { type: Number, default: null },
    recordedAt: { type: Date, default: null },
  },
  settledAt: { type: Date, default: null },
  releasedAt: { type: Date, default: null },
  audit: { type: [auditSchema], default: [] },
}, {
  collection: 'ugc_classification_spend_entries',
  timestamps: true,
});

// One admission per canonical content id across every policy, so replacing a policy cannot re-admit paid content.
ugcClassificationSpendEntrySchema.index(
  { platformContentId: 1 },
  { unique: true, name: 'ugc_classification_spend_entry_platform_content' }
);
ugcClassificationSpendEntrySchema.index({ 'finalization.pending': 1, 'finalization.at': 1 }, { name: 'ugc_classification_spend_entry_finalization', sparse: true });
ugcClassificationSpendEntrySchema.index({ slotToken: 1 }, { name: 'ugc_classification_spend_entry_slot', sparse: true });
ugcClassificationSpendEntrySchema.index({ reservationToken: 1 }, { name: 'ugc_classification_spend_entry_token', sparse: true });
ugcClassificationSpendEntrySchema.index({ state: 1, leaseExpiresAt: 1 }, { name: 'ugc_classification_spend_entry_lease' });
ugcClassificationSpendEntrySchema.index({ policyCode: 1, dayKey: 1 }, { name: 'ugc_classification_spend_entry_day' });

module.exports = bindUgcModel('UgcClassificationSpendEntry', ugcClassificationSpendEntrySchema);
module.exports.STATES = STATES;
