'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');

const ugcMultimediaAuthorizationSchema = new mongoose.Schema({
  code: { type: String, required: true, maxlength: 80 },
  status: {
    type: String,
    enum: [
      'prepared_inactive',
      'active',
      'reserved',
      'consumed',
      'revoked',
      'retired_superseded',
    ],
    required: true,
    default: 'prepared_inactive',
  },
  reservationUsd: { type: Number, required: true, min: 0, max: 1 },
  remainingQuota: { type: Number, required: true, min: 0, max: 1 },
  maxQuota: { type: Number, required: true, min: 1, max: 1 },
  reservationToken: { type: String, default: null, maxlength: 64 },
  reservedAt: { type: Date, default: null },
  reservedContentId: { type: mongoose.Schema.Types.ObjectId, default: null },
  reservedPlatformContentId: { type: String, default: null, maxlength: 120 },
  platform: { type: String, enum: ['instagram'], required: true, default: 'instagram' },
  contentType: { type: String, required: true, default: 'reel', maxlength: 40 },
  maxDurationSeconds: { type: Number, required: true, min: 1, max: 180 },
  maxFrames: { type: Number, required: true, min: 1, max: 12 },
  maxOutputTokens: { type: Number, required: true, min: 1, max: 4096 },
  promptVersion: { type: String, required: true, maxlength: 80 },
  taxonomyVersion: { type: String, required: true, maxlength: 80 },
  classificationModel: { type: String, required: true, maxlength: 80 },
  transcriptionModel: { type: String, required: true, maxlength: 80 },
  retries: { type: Number, required: true, min: 0, max: 0, default: 0 },
  providerFallback: { type: Boolean, required: true, default: false },
  storeProviderPayload: { type: Boolean, required: true, default: false },
  supersedesLocalCode: { type: String, default: null, maxlength: 80 },
  localAuthorizationRetired: { type: Boolean, default: false },
  activatedAt: { type: Date, default: null },
  activatedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
  consumedAt: { type: Date, default: null },
  consumedContentId: { type: mongoose.Schema.Types.ObjectId, default: null },
  consumedPlatformContentId: { type: String, default: null, maxlength: 120 },
  spentUsd: { type: Number, default: 0, min: 0, max: 1 },
  // Itemized ledger: confirmed (usage-derived), estimated (fixed ceiling), unresolved exposure. Never invoice data.
  settlement: { type: mongoose.Schema.Types.Mixed, default: null },
  // Optional single-content bind for an owner-approved historical multimedia upgrade.
  // When set, reservation/consume may only target this content id (quota stays 1).
  boundContentId: { type: mongoose.Schema.Types.ObjectId, default: null },
  boundPlatformContentId: { type: String, default: null, maxlength: 120 },
  historicalUpgrade: { type: Boolean, default: false },
  // A speech-test grant cannot be activated, or selected as the general authorization, until it is bound to one reel.
  requiresContentBinding: { type: Boolean, default: false },
  upgradeReason: { type: String, default: null, maxlength: 300 },
  // The append-only historical upgrade grant this financial authorization is paired with.
  upgradeGrantCode: { type: String, default: null, maxlength: 120 },
  upgradeBoundAt: { type: Date, default: null },
  notes: { type: String, default: '', maxlength: 500 },
  audit: {
    type: [{
      action: { type: String, required: true, maxlength: 60 },
      at: { type: Date, required: true },
      actorId: { type: mongoose.Schema.Types.ObjectId, default: null },
      note: { type: String, default: '', maxlength: 200 },
    }],
    default: [],
  },
}, {
  collection: 'ugc_multimedia_authorizations',
  timestamps: true,
});

ugcMultimediaAuthorizationSchema.index(
  { code: 1 },
  { unique: true, name: 'ugc_multimedia_authorization_code' }
);

module.exports = bindUgcModel('UgcMultimediaAuthorization', ugcMultimediaAuthorizationSchema);
