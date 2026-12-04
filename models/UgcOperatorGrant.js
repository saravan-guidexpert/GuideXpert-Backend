'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');

const PERMISSIONS = [
  'view_analytics',
  'manage_creators',
  'verify_accounts',
  'request_synchronization',
  'manage_schedules',
  'view_financials',
  'approve_provider_execution',
  'manage_privacy',
  'request_ai_comparison',
  'approve_multimedia_upgrade',
  'manage_classification_policy',
];

const ugcOperatorGrantSchema = new mongoose.Schema({
  adminId: { type: mongoose.Schema.Types.ObjectId, required: true },
  permissions: { type: [String], default: [] },
  issuedBy: { type: mongoose.Schema.Types.ObjectId, required: true },
  audit: {
    type: [{
      action: { type: String, required: true, maxlength: 40 },
      actorId: { type: mongoose.Schema.Types.ObjectId, default: null },
      at: { type: Date, required: true },
      note: { type: String, default: '', maxlength: 200 },
    }],
    default: undefined,
  },
}, {
  collection: 'ugc_operator_grants',
  timestamps: true,
});

ugcOperatorGrantSchema.index({ adminId: 1 }, { unique: true, name: 'ugc_operator_grants_admin' });

const UgcOperatorGrant = bindUgcModel('UgcOperatorGrant', ugcOperatorGrantSchema);
module.exports = UgcOperatorGrant;
module.exports.PERMISSIONS = PERMISSIONS;
