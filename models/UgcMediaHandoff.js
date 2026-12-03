'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');

const ugcMediaHandoffSchema = new mongoose.Schema({
  handoffKey: { type: String, required: true, maxlength: 200 },
  handoffId: { type: String, required: true, maxlength: 64 },
  platform: { type: String, enum: ['instagram'], required: true },
  platformContentId: { type: String, required: true, maxlength: 120 },
  contentType: { type: String, default: null, maxlength: 40 },
  contentId: { type: mongoose.Schema.Types.ObjectId, default: null },
  status: {
    type: String,
    enum: ['ready', 'claimed', 'consumed', 'discarded', 'expired'],
    required: true,
    default: 'ready',
  },
  claimToken: { type: String, default: null, maxlength: 64 },
  claimExpiresAt: { type: Date, default: null },
  claimedAt: { type: Date, default: null },
  consumedAt: { type: Date, default: null },
  expiresAt: { type: Date, required: true },
  earliestItemExpiry: { type: Date, default: null },
  itemCount: { type: Number, required: true, min: 0, max: 20 },
  roles: { type: [String], default: [] },
  // Encrypted URL references only — never store video/image/audio bytes.
  ciphertext: { type: String, required: true, maxlength: 20000 },
  iv: { type: String, required: true, maxlength: 64 },
  authTag: { type: String, required: true, maxlength: 64 },
  keyVersion: { type: Number, required: true, min: 1, max: 16 },
  redactedRoles: { type: [String], default: [] },
}, {
  collection: 'ugc_media_handoffs',
  timestamps: true,
});

ugcMediaHandoffSchema.index(
  { handoffKey: 1 },
  { unique: true, name: 'ugc_media_handoffs_key' }
);
ugcMediaHandoffSchema.index(
  { expiresAt: 1 },
  { expireAfterSeconds: 0, name: 'ugc_media_handoffs_ttl' }
);
ugcMediaHandoffSchema.index(
  { status: 1, claimExpiresAt: 1 },
  { name: 'ugc_media_handoffs_claim_recovery' }
);

module.exports = bindUgcModel('UgcMediaHandoff', ugcMediaHandoffSchema);
