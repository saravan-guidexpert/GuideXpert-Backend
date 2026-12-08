'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');
const { AVAILABILITY, PLATFORMS, SCHEMA_VERSION } = require('../services/ugc/persistence/schema');
const { PERMALINK_SOURCES } = require('../services/ugc/permalink');

const metricSchema = new mongoose.Schema({
  value: { type: mongoose.Schema.Types.Mixed, default: null },
  availability: { type: String, enum: AVAILABILITY, required: true },
}, { _id: false });

const ugcContentSchema = new mongoose.Schema({
  schemaVersion: { type: Number, required: true, default: SCHEMA_VERSION, min: 1 },
  platform: { type: String, enum: PLATFORMS, required: true },
  platformContentId: { type: String, required: true, maxlength: 128 },
  ownerPlatformAccountId: { type: String, default: null, maxlength: 128 },
  contentType: { type: String, default: null, maxlength: 20 },
  contentTypeAvailability: { type: String, enum: AVAILABILITY, required: true },
  shortsClassification: { type: metricSchema, required: true },
  officialCategory: {
    type: new mongoose.Schema({
      id: { type: String, default: null, maxlength: 10 },
      label: { type: String, default: null, maxlength: 120 },
      source: { type: String, enum: ['youtube'], required: true },
      status: { type: String, enum: ['available', 'unavailable'], required: true },
      retrievedAt: { type: Date, required: true },
    }, { _id: false }),
    default: undefined,
  },
  nativeMetadata: {
    type: new mongoose.Schema({
      tags: { type: [String], default: [] },
      topics: { type: [String], default: [] },
      retrievedAt: { type: Date, required: true },
    }, { _id: false }),
    default: undefined,
  },
  title: { type: metricSchema, required: true },
  caption: { type: metricSchema, required: true },
  description: { type: metricSchema, required: true },
  permalink: { type: metricSchema, required: true },
  // How the permanent public link was obtained. This is metadata about the
  // link only; the temporary media download reference lives in
  // ugc_media_handoffs and is never copied here.
  permalinkSource: { type: String, enum: [...PERMALINK_SOURCES, null], default: null },
  permalinkReconciledAt: { type: Date, default: null },
  publishedAt: { type: Date, default: null },
  publishedAtAvailability: { type: String, enum: AVAILABILITY, required: true },
  durationSeconds: { type: metricSchema, required: true },
  firstDiscoveredAt: { type: Date, required: true },
  lastObservedAt: { type: Date, required: true },
  provider: { type: String, required: true, maxlength: 160 },
  // How the item was first discovered. Only `historical_backfill` is written explicitly; every earlier or
  // ordinary record keeps null. A historical import is queued for video classification and is not caption-classified.
  collectionSource: { type: String, enum: ['historical_backfill', null], default: null },
  // A deletion worker sets this under a transaction before removing an orphaned item. Association writers
  // must touch this document before linking it so a concurrently collected shared post cannot be lost.
  youtubeMetadataRedactedAt: { type: Date, default: undefined },
  deletionLockRef: { type: mongoose.Schema.Types.ObjectId, default: null },
  associationRevision: { type: Number, default: 0 },
  firstSourceExecutionId: { type: mongoose.Schema.Types.ObjectId, ref: 'UgcProviderExecution', required: true },
  lastSourceExecutionId: { type: mongoose.Schema.Types.ObjectId, ref: 'UgcProviderExecution', required: true },
  fieldAvailability: { type: mongoose.Schema.Types.Mixed, required: true },
}, {
  collection: 'ugc_content',
  timestamps: true,
});

ugcContentSchema.index(
  { platform: 1, platformContentId: 1 },
  { unique: true, name: 'ugc_content_platform_id' }
);
ugcContentSchema.index(
  { platform: 1, ownerPlatformAccountId: 1, publishedAt: -1 },
  { name: 'ugc_content_owner' }
);
ugcContentSchema.index(
  { platform: 1, contentType: 1, publishedAt: -1 },
  { name: 'ugc_content_published' }
);

module.exports = bindUgcModel('UgcContent', ugcContentSchema);
