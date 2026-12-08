'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');

function stringIdentifier(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') {
    throw new Error('Platform account id must be a string');
  }
  return value;
}

const ugcCreatorAccountSchema = new mongoose.Schema({
  creatorId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'UgcCreator',
    required: true,
  },
  platform: {
    type: String,
    enum: ['instagram', 'youtube'],
    required: true,
  },
  platformAccountId: {
    type: String,
    default: null,
    maxlength: 128,
    set: stringIdentifier,
  },
  handle: {
    type: String,
    default: null,
    maxlength: 80,
  },
  canonicalProfileUrl: {
    type: String,
    required: true,
    maxlength: 500,
  },
  normalizedAccountKey: {
    type: String,
    required: true,
    maxlength: 220,
  },
  status: {
    type: String,
    enum: ['active', 'archived'],
    default: 'active',
    required: true,
  },
  deletionStatus: {
    type: String,
    enum: ['requested', 'preparing', 'processing', 'blocked', 'completed', 'failed', null],
    default: null,
  },
  workRevision: { type: Number, default: 0 },
  deletionRef: { type: mongoose.Schema.Types.ObjectId, default: null },
  archiveLifecycle: {
    type: new mongoose.Schema({
      onboardingStage: { type: String, default: null, maxlength: 40 },
      syncEnabled: { type: Boolean, default: null },
      syncPaused: { type: Boolean, default: null },
      syncNextEligibleAt: { type: Date, default: null },
      capturedAt: { type: Date, required: true },
    }, { _id: false }),
    default: undefined,
  },
  identityStatus: {
    type: String,
    enum: ['pending_verification', 'verified'],
    default: 'pending_verification',
    required: true,
  },
  syncStatus: {
    type: String,
    enum: ['never_synced', 'synced', 'partially_synced', 'sync_failed'],
    default: 'never_synced',
    required: true,
  },
  lastSyncedAt: {
    type: Date,
    default: null,
  },
  archivedAt: {
    type: Date,
    default: null,
  },
  archivedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Admin',
    default: null,
  },
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Admin',
    required: true,
  },
  updatedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Admin',
    required: true,
  },
  tags: { type: [String], default: undefined },
  priority: { type: String, enum: ['low', 'normal', 'high'], default: 'normal' },
  managementNotes: { type: String, default: '', maxlength: 2000 },
  // The operator's choice for the first collection. It is a preference only; it never starts or authorizes one.
  initialCollectionMode: { type: String, enum: ['latest_five', 'historical', 'register_only'], default: 'latest_five' },
  autoOnboarding: {
    type: new mongoose.Schema({
      enabled: { type: Boolean, default: false },
      initialCollectionMode: { type: String, enum: ['historical', 'latest_five', 'register_only'], default: 'historical' },
      classifyAfterCollection: { type: Boolean, default: true },
      autoSyncEnabled: { type: Boolean, default: true },
      confirmedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
      confirmedAt: { type: Date, default: null },
      finalizationStatus: { type: String, enum: ['pending', 'completed', 'blocked', 'failed'], default: 'pending' },
      finalizationCode: { type: String, default: null, maxlength: 80 },
      finalizationMessage: { type: String, default: null, maxlength: 300 },
      finalizedAt: { type: Date, default: null },
      historicalCollectionId: { type: mongoose.Schema.Types.ObjectId, ref: 'UgcHistoricalCollection', default: null },
    }, { _id: false }),
    default: undefined,
  },
  onboardingStage: {
    type: String,
    enum: [
      'draft',
      'pending_verification',
      'verification_authorized',
      'verifying',
      'verified',
      'initial_collection_pending',
      'active',
      'paused',
      'verification_failed',
      'archived',
    ],
  },
  youtubeProfileObservedAt: { type: Date, default: undefined },
  youtubeMetadataRedactedAt: { type: Date, default: undefined },
  youtubeChannelFingerprint: { type: String, default: undefined, select: false },
  youtubeCollection: { type: mongoose.Schema.Types.Mixed, default: undefined },
  verification: {
    displayName: { type: String, default: '', maxlength: 120 },
    biography: { type: String, default: '', maxlength: 500 },
    profileImageRef: { type: String, default: '', maxlength: 500 },
    reportedUsername: { type: String, default: '', maxlength: 80 },
    followerCount: { type: Number, default: null },
    followingCount: { type: Number, default: null },
    mediaCount: { type: Number, default: null },
    publicAccessibility: { type: String, enum: ['unknown', 'public', 'restricted'], default: 'unknown' },
  },
  audit: {
    type: [{
      action: { type: String, required: true, maxlength: 40 },
      actorId: { type: mongoose.Schema.Types.ObjectId, default: null },
      at: { type: Date, required: true },
      note: { type: String, default: '', maxlength: 200 },
    }],
    default: undefined,
  },
}, {
  collection: 'ugc_creator_accounts',
  timestamps: true,
});

ugcCreatorAccountSchema.index(
  { creatorId: 1, status: 1, platform: 1 },
  { name: 'ugc_accounts_creator' }
);

ugcCreatorAccountSchema.index(
  { platform: 1, normalizedAccountKey: 1 },
  { unique: true, name: 'ugc_accounts_platform_normalized_key' }
);

ugcCreatorAccountSchema.index(
  { platform: 1, platformAccountId: 1 },
  {
    unique: true,
    name: 'ugc_accounts_platform_verified_id',
    partialFilterExpression: {
      identityStatus: 'verified',
      platformAccountId: { $type: 'string' },
    },
  }
);

const UgcCreatorAccount = bindUgcModel('UgcCreatorAccount', ugcCreatorAccountSchema);
module.exports = UgcCreatorAccount;
