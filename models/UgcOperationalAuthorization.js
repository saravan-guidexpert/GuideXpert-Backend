'use strict';

const mongoose = require('mongoose');

const ugcOperationalAuthorizationSchema = new mongoose.Schema({
  authorizationKey: { type: String, required: true, maxlength: 80 },
  accountId: { type: mongoose.Schema.Types.ObjectId, ref: 'UgcCreatorAccount', required: true },
  provider: { type: String, required: true, maxlength: 160 },
  platform: { type: String, enum: ['instagram', 'youtube'], required: true },
  operations: { type: [String], required: true },
  maxContentItems: { type: Number, required: true, min: 1, max: 5 },
  maxProfileExecutions: { type: Number, required: true, min: 0, max: 20 },
  maxContentExecutions: { type: Number, required: true, min: 0, max: 20 },
  remainingProfile: { type: Number, required: true, min: 0 },
  remainingContent: { type: Number, required: true, min: 0 },
  maxExposureUsd: { type: Number, required: true, min: 0 },
  expiresAt: { type: Date, required: true },
  issuedBy: { type: mongoose.Schema.Types.ObjectId, required: true },
  scope: { type: String, enum: ['single_use', 'recurring'], required: true },
  intervalMs: { type: Number, default: null, min: 0 },
  status: { type: String, enum: ['active', 'consumed', 'revoked', 'expired'], default: 'active', required: true },
  closeReason: { type: String, default: null, maxlength: 80 },
  audit: {
    type: [{
      action: { type: String, required: true, maxlength: 40 },
      actorId: { type: mongoose.Schema.Types.ObjectId, default: null },
      at: { type: Date, required: true },
      note: { type: String, default: '', maxlength: 200 },
    }],
    default: [],
  },
  consumed: {
    type: [{
      operation: { type: String, required: true, maxlength: 40 },
      idempotencyKey: { type: String, required: true, maxlength: 200 },
      at: { type: Date, required: true },
    }],
    default: [],
  },
}, {
  collection: 'ugc_operational_authorizations',
  timestamps: true,
});

ugcOperationalAuthorizationSchema.index(
  { authorizationKey: 1 },
  { unique: true, name: 'ugc_operational_authorization_key' }
);

module.exports = mongoose.model('UgcOperationalAuthorization', ugcOperationalAuthorizationSchema);
