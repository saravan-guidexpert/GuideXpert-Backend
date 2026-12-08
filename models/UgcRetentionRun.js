'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');

const ugcRetentionRunSchema = new mongoose.Schema({
  runKey: { type: String, required: true, maxlength: 80 },
  status: { type: String, enum: ['running', 'completed', 'partial', 'failed'], required: true },
  startedAt: { type: Date, required: true },
  leaseUntil: { type: Date, default: null },
  checkpoint: { type: mongoose.Schema.Types.Mixed, default: null },
  events: { type: [mongoose.Schema.Types.Mixed], default: [] },
  finishedAt: { type: Date, default: null },
  summary: { type: mongoose.Schema.Types.Mixed, default: null },
  errorCode: { type: String, default: null, maxlength: 80 },
}, {
  collection: 'ugc_retention_runs',
  timestamps: true,
});

ugcRetentionRunSchema.index({ runKey: 1 }, { unique: true, name: 'ugc_retention_run_key' });
ugcRetentionRunSchema.index(
  { status: 1 },
  { unique: true, partialFilterExpression: { status: 'running' }, name: 'ugc_retention_one_running' }
);

module.exports = bindUgcModel('UgcRetentionRun', ugcRetentionRunSchema);
