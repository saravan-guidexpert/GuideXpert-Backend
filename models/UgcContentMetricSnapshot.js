'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');
const { AVAILABILITY, SCHEMA_VERSION } = require('../services/ugc/persistence/schema');

const metricSchema = new mongoose.Schema({
  value: { type: mongoose.Schema.Types.Mixed, default: null },
  availability: { type: String, enum: AVAILABILITY, required: true },
}, { _id: false });

const ugcContentMetricSnapshotSchema = new mongoose.Schema({
  schemaVersion: { type: Number, required: true, default: SCHEMA_VERSION, min: 1 },
  contentId: { type: mongoose.Schema.Types.ObjectId, ref: 'UgcContent', required: true },
  accountId: { type: mongoose.Schema.Types.ObjectId, ref: 'UgcCreatorAccount', required: true },
  creatorId: { type: mongoose.Schema.Types.ObjectId, ref: 'UgcCreator', required: true },
  observedAt: { type: Date, required: true },
  sourceExecutionId: { type: mongoose.Schema.Types.ObjectId, ref: 'UgcProviderExecution', required: true },
  likeCount: { type: metricSchema, required: true },
  commentCount: { type: metricSchema, required: true },
  viewCount: { type: metricSchema, required: true },
  playCount: { type: metricSchema, required: true },
  saveCount: { type: metricSchema, required: true },
  shareCount: { type: metricSchema, required: true },
  repostCount: { type: metricSchema, required: true },
}, {
  collection: 'ugc_content_metric_snapshots',
  timestamps: true,
});

ugcContentMetricSnapshotSchema.index(
  { sourceExecutionId: 1, contentId: 1 },
  { unique: true, name: 'ugc_content_snapshots_execution' }
);
ugcContentMetricSnapshotSchema.index(
  { contentId: 1, observedAt: -1 },
  { name: 'ugc_content_snapshots_history' }
);

module.exports = bindUgcModel('UgcContentMetricSnapshot', ugcContentMetricSnapshotSchema);
