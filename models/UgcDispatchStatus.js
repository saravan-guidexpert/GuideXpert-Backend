'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');

// One small document per dispatcher kind. It stores only result codes so the admin console can show why
// queued posts are not moving. It holds no secrets, no provider payloads and no spend.
const ugcDispatchStatusSchema = new mongoose.Schema({
  key: { type: String, required: true, maxlength: 40 },
  lastRunAt: { type: Date, default: null },
  lastCode: { type: String, default: null, maxlength: 80 },
  lastSuccess: { type: Boolean, default: null },
  queueCode: { type: String, default: null, maxlength: 80 },
  queueProcessed: { type: Number, default: 0, min: 0 },
  queueQueued: { type: Number, default: 0, min: 0 },
  lastProcessedAt: { type: Date, default: null },
}, {
  collection: 'ugc_dispatch_status',
  timestamps: true,
});

ugcDispatchStatusSchema.index({ key: 1 }, { unique: true, name: 'ugc_dispatch_status_key' });

module.exports = bindUgcModel('UgcDispatchStatus', ugcDispatchStatusSchema);
