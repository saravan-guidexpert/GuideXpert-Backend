'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');

const stateSchema = new mongoose.Schema({
  active: { type: Boolean, default: false },
  reason: { type: String, default: null, maxlength: 200 },
  at: { type: Date, default: null },
  by: { type: String, default: null, maxlength: 40 },
}, { _id: false });

// One document. It holds the permanent operating switches for UGC automation. It never holds money, caps or
// authorization: automation is not gated by any of them.
const ugcAutomationSettingsSchema = new mongoose.Schema({
  key: { type: String, required: true, maxlength: 20 },
  // Owner-recorded YouTube approval. The automation dashboard never accepts or returns this field.
  youtubeRetentionRevision: { type: Number, default: 0 },
  youtubeApproval: { type: mongoose.Schema.Types.Mixed, select: false },
  automaticSyncEnabled: { type: Boolean, default: true },
  automaticClassificationEnabled: { type: Boolean, default: true },
  paused: { type: stateSchema, default: () => ({}) },
  emergencyStop: { type: stateSchema, default: () => ({}) },
  version: { type: Number, default: 0, min: 0 },
  migration: {
    version: { type: Number, default: 0, min: 0 },
    migratedAt: { type: Date, default: null },
  },
  audit: {
    type: [{
      action: { type: String, required: true, maxlength: 40 },
      before: { type: mongoose.Schema.Types.Mixed, default: null },
      after: { type: mongoose.Schema.Types.Mixed, default: null },
      actorId: { type: String, default: null, maxlength: 40 },
      at: { type: Date, required: true },
      note: { type: String, default: '', maxlength: 200 },
    }],
    default: [],
  },
}, {
  collection: 'ugc_automation_settings',
  timestamps: true,
});

ugcAutomationSettingsSchema.index({ key: 1 }, { unique: true, name: 'ugc_automation_settings_key' });

module.exports = bindUgcModel('UgcAutomationSettings', ugcAutomationSettingsSchema);
