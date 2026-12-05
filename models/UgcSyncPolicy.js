'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');

const ugcSyncPolicySchema = new mongoose.Schema({
  accountId: { type: mongoose.Schema.Types.ObjectId, ref: 'UgcCreatorAccount', required: true },
  creatorId: { type: mongoose.Schema.Types.ObjectId, ref: 'UgcCreator', required: true },
  platform: { type: String, enum: ['instagram', 'youtube'], required: true },
  enabled: { type: Boolean, default: false, required: true },
  profileIntervalMs: { type: Number, default: 86400000, min: 0 },
  contentIntervalMs: { type: Number, default: 86400000, min: 0 },
  cooldownMs: { type: Number, default: 3600000, min: 0 },
  maxContentItems: { type: Number, default: 5, min: 1, max: 5 },
  lastSucceededAt: { type: Date, default: null },
  lastAttemptedAt: { type: Date, default: null },
  nextEligibleAt: { type: Date, default: null },
  consecutiveFailures: { type: Number, default: 0, min: 0 },
  uploadsPlaylistId: { type: String, default: null, maxlength: 80 },
  claimToken: { type: String, default: null, maxlength: 80 },
  claimExpiresAt: { type: Date, default: null },
  paused: { type: Boolean, default: false },
  pauseReason: { type: String, default: null, maxlength: 120 },
  cadence: { type: String, default: null, maxlength: 40 },
  // Who set the on/off preference: an administrator's explicit choice, or a default. Only an administrator's
  // choice is kept when a verified influencer is switched on by default.
  preferenceSource: { type: String, enum: ['administrator', 'default', null], default: null },
}, {
  collection: 'ugc_sync_policies',
  timestamps: true,
});

ugcSyncPolicySchema.index({ accountId: 1 }, { unique: true, name: 'ugc_sync_policies_account' });
ugcSyncPolicySchema.index({ enabled: 1, nextEligibleAt: 1 }, { name: 'ugc_sync_policies_due' });

module.exports = bindUgcModel('UgcSyncPolicy', ugcSyncPolicySchema);
