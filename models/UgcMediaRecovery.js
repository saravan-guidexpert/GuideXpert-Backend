'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');

const STATES = ['none', 'run_submitted', 'recovered', 'expired', 'failed'];
const TIERS = ['handoff', 'execution_dataset', 'apify_run'];

/**
 * One row per post whose media had to be recovered because the short-lived media references from its collection
 * expired. It makes recovery deduplicated and resumable: the provider run id is stored before the run is read, so a
 * crash never starts a second run, and a post gets at most one new provider run.
 */
const ugcMediaRecoverySchema = new mongoose.Schema({
  contentId: { type: mongoose.Schema.Types.ObjectId, required: true },
  platform: { type: String, default: 'instagram', maxlength: 20 },
  platformContentId: { type: String, required: true, maxlength: 128 },
  state: { type: String, enum: STATES, default: 'none', required: true },
  tier: { type: String, enum: [...TIERS, null], default: null },
  // The provider run started for this post, kept so the same run is read again instead of starting another.
  runId: { type: String, default: null, maxlength: 128 },
  datasetId: { type: String, default: null, maxlength: 128 },
  attempts: { type: Number, default: 0, min: 0 },
  datasetReads: { type: Number, default: 0, min: 0 },
  urlsExpireAt: { type: Date, default: null },
  lastCode: { type: String, default: null, maxlength: 80 },
  lastAt: { type: Date, default: null },
  // Recorded in the spend ledger. Informational.
  estimatedUsd: { type: Number, default: 0, min: 0 },
  confirmedUsd: { type: Number, default: null },
  chargeState: { type: String, default: null, maxlength: 20 },
}, {
  collection: 'ugc_media_recoveries',
  timestamps: true,
});

ugcMediaRecoverySchema.index({ contentId: 1 }, { unique: true, name: 'ugc_media_recovery_content' });
ugcMediaRecoverySchema.index({ state: 1, updatedAt: -1 }, { name: 'ugc_media_recovery_state' });

module.exports = bindUgcModel('UgcMediaRecovery', ugcMediaRecoverySchema);
module.exports.STATES = STATES;
module.exports.TIERS = TIERS;
