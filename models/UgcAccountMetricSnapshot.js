'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');
const { AVAILABILITY, PLATFORMS, SCHEMA_VERSION } = require('../services/ugc/persistence/schema');

const metricSchema = new mongoose.Schema({
  value: { type: mongoose.Schema.Types.Mixed, default: null },
  availability: { type: String, enum: AVAILABILITY, required: true },
}, { _id: false });

const ugcAccountMetricSnapshotSchema = new mongoose.Schema({
  schemaVersion: { type: Number, required: true, default: SCHEMA_VERSION, min: 1 },
  accountId: { type: mongoose.Schema.Types.ObjectId, ref: 'UgcCreatorAccount', required: true },
  creatorId: { type: mongoose.Schema.Types.ObjectId, ref: 'UgcCreator', required: true },
  platform: { type: String, enum: PLATFORMS, required: true },
  platformAccountId: { type: String, required: true, maxlength: 128 },
  provider: { type: String, required: true, maxlength: 160 },
  observedAt: { type: Date, required: true },
  sourceExecutionId: { type: mongoose.Schema.Types.ObjectId, ref: 'UgcProviderExecution', required: true },
  followerCount: { type: metricSchema, required: true },
  followingCount: { type: metricSchema, required: true },
  subscriberCount: { type: metricSchema, required: true },
  contentCount: { type: metricSchema, required: true },
  totalViews: { type: metricSchema, required: true },
  youtubeMetadataRedactedAt: { type: Date, default: undefined },
  displayName: { type: metricSchema, required: true },
  handle: { type: metricSchema, required: true },
  biography: { type: metricSchema, required: true },
  description: { type: metricSchema, required: true },
  accountVisibility: { type: metricSchema, required: true },
  badgeVerified: { type: metricSchema, required: true },
}, {
  collection: 'ugc_account_metric_snapshots',
  timestamps: true,
});

ugcAccountMetricSnapshotSchema.index(
  { sourceExecutionId: 1, accountId: 1 },
  { unique: true, name: 'ugc_account_snapshots_execution' }
);
ugcAccountMetricSnapshotSchema.index(
  { accountId: 1, observedAt: -1 },
  { name: 'ugc_account_snapshots_history' }
);

module.exports = bindUgcModel('UgcAccountMetricSnapshot', ugcAccountMetricSnapshotSchema);
