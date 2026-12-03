'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');

const ugcChargeRevisionSchema = new mongoose.Schema({
  revisionKey: { type: String, required: true, maxlength: 120 },
  executionId: { type: mongoose.Schema.Types.ObjectId, ref: 'UgcProviderExecution', required: true },
  provider: { type: String, required: true, maxlength: 160 },
  dayKey: { type: String, required: true, maxlength: 10 },
  previousActualUsd: { type: Number, required: true, min: 0 },
  revisedActualUsd: { type: Number, required: true, min: 0 },
  maxApprovedUsd: { type: Number, required: true, min: 0 },
  status: { type: String, enum: ['pending', 'execution_applied', 'completed'], default: 'pending', required: true },
}, {
  collection: 'ugc_charge_revisions',
  timestamps: true,
});

ugcChargeRevisionSchema.index({ revisionKey: 1 }, { unique: true, name: 'ugc_charge_revisions_key' });
ugcChargeRevisionSchema.index({ executionId: 1, status: 1 }, { name: 'ugc_charge_revisions_recovery' });

module.exports = bindUgcModel('UgcChargeRevision', ugcChargeRevisionSchema);
