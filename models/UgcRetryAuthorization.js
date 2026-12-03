'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');

const ugcRetryAuthorizationSchema = new mongoose.Schema({
  authorizationKey: { type: String, required: true, maxlength: 80 },
  accountId: { type: mongoose.Schema.Types.ObjectId, ref: 'UgcCreatorAccount', required: true },
  provider: { type: String, required: true, maxlength: 160 },
  supersedes: { type: [mongoose.Schema.Types.ObjectId], required: true },
  remaining: {
    instagram_profile: { type: Number, required: true, min: 0, max: 1 },
    instagram_content: { type: Number, required: true, min: 0, max: 1 },
  },
  status: { type: String, enum: ['active', 'closed'], default: 'active', required: true },
  ownerAcceptance: { type: String, required: true, maxlength: 80 },
  priorExposureUsd: { type: Number, required: true, min: 0 },
  newCapUsd: { type: Number, required: true, min: 0 },
  combinedCeilingUsd: { type: Number, required: true, min: 0 },
  closeReason: { type: String, default: null, maxlength: 80 },
  consumed: {
    type: [{
      operation: { type: String, required: true, maxlength: 40 },
      executionId: { type: mongoose.Schema.Types.ObjectId, default: null },
      at: { type: Date, required: true },
    }],
    default: [],
  },
}, {
  collection: 'ugc_retry_authorizations',
  timestamps: true,
});

ugcRetryAuthorizationSchema.index(
  { authorizationKey: 1 },
  { unique: true, name: 'ugc_retry_authorization_key' }
);

const UgcRetryAuthorization = bindUgcModel('UgcRetryAuthorization', ugcRetryAuthorizationSchema);
module.exports = UgcRetryAuthorization;
