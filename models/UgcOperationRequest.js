'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');

const ugcOperationRequestSchema = new mongoose.Schema({
  requestKey: { type: String, required: true, maxlength: 200 },
  accountId: { type: mongoose.Schema.Types.ObjectId, ref: 'UgcCreatorAccount', required: true },
  operation: { type: String, required: true, maxlength: 40 },
  actorId: { type: mongoose.Schema.Types.ObjectId, default: null },
  synchronizationId: { type: mongoose.Schema.Types.ObjectId, default: null },
  status: { type: String, enum: ['accepted', 'completed', 'failed', 'cancelled'], default: 'accepted', required: true },
}, {
  collection: 'ugc_operation_requests',
  timestamps: true,
});

ugcOperationRequestSchema.index({ requestKey: 1 }, { unique: true, name: 'ugc_operation_requests_key' });

module.exports = bindUgcModel('UgcOperationRequest', ugcOperationRequestSchema);
