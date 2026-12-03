'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');

const ugcSyncAuthorizationSchema = new mongoose.Schema({
  authorizationKey: { type: String, required: true, maxlength: 80 },
  kind: { type: String, enum: ['new_synchronization'], required: true },
  accountId: { type: mongoose.Schema.Types.ObjectId, ref: 'UgcCreatorAccount', required: true },
  provider: { type: String, required: true, maxlength: 160 },
  platformAccountId: { type: String, required: true, maxlength: 128 },
  profileUrl: { type: String, required: true, maxlength: 500 },
  exposureExecutionIds: { type: [mongoose.Schema.Types.ObjectId], required: true },
  priorExposureUsd: { type: Number, required: true, min: 0 },
  profileCapUsd: { type: Number, required: true, min: 0 },
  contentCapUsd: { type: Number, required: true, min: 0 },
  newCapUsd: { type: Number, required: true, min: 0 },
  combinedCeilingUsd: { type: Number, required: true, min: 0 },
  remaining: {
    instagram_profile: { type: Number, required: true, min: 0, max: 1 },
    instagram_content: { type: Number, required: true, min: 0, max: 1 },
  },
  status: { type: String, enum: ['active', 'closed'], default: 'active', required: true },
  ownerAcceptance: { type: String, required: true, maxlength: 80 },
  closeReason: { type: String, default: null, maxlength: 80 },
  consumed: {
    type: [{
      operation: { type: String, required: true, maxlength: 40 },
      idempotencyKey: { type: String, required: true, maxlength: 200 },
      executionId: { type: mongoose.Schema.Types.ObjectId, default: null },
      at: { type: Date, required: true },
    }],
    default: [],
  },
}, {
  collection: 'ugc_sync_authorizations',
  timestamps: true,
});

ugcSyncAuthorizationSchema.index(
  { authorizationKey: 1 },
  { unique: true, name: 'ugc_sync_authorization_key' }
);

module.exports = bindUgcModel('UgcSyncAuthorization', ugcSyncAuthorizationSchema);
