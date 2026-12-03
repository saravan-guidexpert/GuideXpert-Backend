'use strict';

const mongoose = require('mongoose');

const PERMISSIONS = [
  'view_analytics',
  'manage_creators',
  'verify_accounts',
  'request_synchronization',
  'manage_schedules',
  'view_financials',
  'approve_provider_execution',
  'manage_privacy',
];

const ugcOperatorGrantSchema = new mongoose.Schema({
  adminId: { type: mongoose.Schema.Types.ObjectId, required: true },
  permissions: { type: [String], default: [] },
  issuedBy: { type: mongoose.Schema.Types.ObjectId, required: true },
}, {
  collection: 'ugc_operator_grants',
  timestamps: true,
});

ugcOperatorGrantSchema.index({ adminId: 1 }, { unique: true, name: 'ugc_operator_grants_admin' });

const UgcOperatorGrant = mongoose.model('UgcOperatorGrant', ugcOperatorGrantSchema);
module.exports = UgcOperatorGrant;
module.exports.PERMISSIONS = PERMISSIONS;
