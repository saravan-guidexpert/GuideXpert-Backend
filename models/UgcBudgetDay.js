'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');

const ugcBudgetDaySchema = new mongoose.Schema({
  dayKey: { type: String, required: true, maxlength: 10 },
  provider: { type: String, required: true, maxlength: 160 },
  // Historical rows carry the old daily limits. New rows are record-only and leave these empty.
  limitUsd: { type: Number, default: null, min: 0 },
  limitQuota: { type: Number, default: null, min: 0 },
  reservedUsd: { type: Number, default: 0 },
  settledUsd: { type: Number, default: 0 },
  reservedQuota: { type: Number, default: 0 },
  consumedQuota: { type: Number, default: 0 },
  executionIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },
  settledExecutionIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },
  unsettledExecutionIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },
  appliedRevisionIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },
  quotaAccounted: { type: Map, of: Number, default: () => new Map() },
  spendingRestricted: { type: Boolean, default: false },
}, {
  collection: 'ugc_budget_days',
  timestamps: true,
});

ugcBudgetDaySchema.index(
  { dayKey: 1, provider: 1 },
  { unique: true, name: 'ugc_budget_days_provider' }
);

const UgcBudgetDay = bindUgcModel('UgcBudgetDay', ugcBudgetDaySchema);
module.exports = UgcBudgetDay;
