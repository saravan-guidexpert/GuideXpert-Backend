'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');

/**
 * Append-only, single-use grant allowing exactly one named content item to receive exactly one
 * further classification version. It never permits unrestricted reclassification: it is bound to a
 * content id, the prior authoritative classification, a target version, and one financial authorization.
 * `events` is only ever appended to; status transitions are guarded compare-and-set updates.
 */
const ugcHistoricalUpgradeGrantSchema = new mongoose.Schema({
  code: { type: String, required: true, maxlength: 120 },
  status: {
    type: String,
    enum: ['prepared_inactive', 'authorized', 'queued', 'running', 'succeeded', 'failed', 'revoked'],
    required: true,
    default: 'prepared_inactive',
  },
  contentId: { type: mongoose.Schema.Types.ObjectId, required: true },
  platform: { type: String, enum: ['instagram'], required: true, default: 'instagram' },
  platformContentId: { type: String, required: true, maxlength: 120 },
  targetVersion: { type: Number, required: true, min: 2, max: 99 },
  expectedPriorVersion: { type: Number, required: true, min: 1, max: 98 },
  priorClassificationId: { type: mongoose.Schema.Types.ObjectId, required: true },
  priorAttemptId: { type: mongoose.Schema.Types.ObjectId, default: null },
  multimediaAuthorizationCode: { type: String, required: true, maxlength: 80 },
  maxAttempts: { type: Number, required: true, min: 1, max: 1, default: 1 },
  attemptsStarted: { type: Number, required: true, min: 0, max: 1, default: 0 },
  neverOverrideHumanReview: { type: Boolean, required: true, default: true },
  // Queue and idempotency.
  requestKey: { type: String, default: null, maxlength: 80 },
  queuedAt: { type: Date, default: null },
  queuedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
  handoffReady: { type: Boolean, default: false },
  handoffExpiresAt: { type: Date, default: null },
  // Execution lease held by the dispatcher.
  claimToken: { type: String, default: null, maxlength: 64 },
  claimExpiresAt: { type: Date, default: null },
  startedAt: { type: Date, default: null },
  finishedAt: { type: Date, default: null },
  // Sanitised outcome only: no media reference, transcript text or provider payload.
  result: { type: mongoose.Schema.Types.Mixed, default: null },
  events: {
    type: [{
      action: { type: String, required: true, maxlength: 60 },
      at: { type: Date, required: true },
      actorId: { type: mongoose.Schema.Types.ObjectId, default: null },
      actor: { type: String, default: null, maxlength: 60 },
      note: { type: String, default: '', maxlength: 240 },
      detail: { type: mongoose.Schema.Types.Mixed, default: null },
    }],
    default: [],
  },
}, {
  collection: 'ugc_historical_upgrade_grants',
  timestamps: true,
});

ugcHistoricalUpgradeGrantSchema.index({ code: 1 }, { unique: true, name: 'ugc_historical_upgrade_grant_code' });
ugcHistoricalUpgradeGrantSchema.index({ status: 1, queuedAt: 1 }, { name: 'ugc_historical_upgrade_grant_queue' });

module.exports = bindUgcModel('UgcHistoricalUpgradeGrant', ugcHistoricalUpgradeGrantSchema);
