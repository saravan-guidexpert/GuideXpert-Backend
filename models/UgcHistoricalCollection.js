'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');
const { STATUSES, ACTIVE_STATUSES } = require('../services/ugc/historical/constants');

const money = { type: Number, default: 0, min: 0 };
const count = { type: Number, default: 0, min: 0 };

const ugcHistoricalCollectionSchema = new mongoose.Schema({
  accountId: { type: mongoose.Schema.Types.ObjectId, ref: 'UgcCreatorAccount', required: true },
  creatorId: { type: mongoose.Schema.Types.ObjectId, ref: 'UgcCreator', required: true },
  platform: { type: String, enum: ['instagram'], default: 'instagram', required: true },
  status: { type: String, enum: STATUSES, default: 'requested', required: true },
  stageHistory: {
    type: [new mongoose.Schema({
      status: { type: String, enum: STATUSES, required: true },
      at: { type: Date, required: true },
      actorId: { type: mongoose.Schema.Types.ObjectId, default: null },
      note: { type: String, default: '', maxlength: 200 },
    }, { _id: false })],
    default: [],
  },
  requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', required: true },
  resumedFromId: { type: mongoose.Schema.Types.ObjectId, default: null },

  // Provider-reported figures at the time the estimate was shown. They are evidence, not a promise of coverage.
  providerReportedPosts: { type: Number, default: null, min: 0 },
  reportedAt: { type: Date, default: null },
  estimate: { type: mongoose.Schema.Types.Mixed, default: null },
  // Kept on documents written before the permanent automation mode. Nothing reads it any more.
  credit: { type: mongoose.Schema.Types.Mixed, default: undefined },

  // Written by the server when an operator confirms the collection. It holds a post ceiling and the operator's
  // choice about classification. It has no amount: the collection is not limited by money.
  authorization: {
    maxAuthorizedUsd: { type: Number, default: null, min: 0 },
    maxItems: { type: Number, default: null, min: 0 },
    estimateFingerprint: { type: String, default: null, maxlength: 64 },
    approvedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
    approvedAt: { type: Date, default: null },
    creditRemainingUsd: { type: Number, default: null },
    authorizationKey: { type: String, default: null, maxlength: 100 },
  },

  // Whether the posts this collection stores are queued for genre classification. Chosen by the admin.
  classifyAfterCollection: { type: Boolean, default: false },
  classificationQueuedAt: { type: Date, default: null },
  rateLimitRetries: count,

  // Informational ledger of what the batches cost. It never limits a batch.
  budget: {
    reservedUsd: money,
    spentUsd: money,
    // Charge of a batch whose outcome is not known yet. It is shown as unresolved exposure and does not block.
    unresolvedUsd: money,
  },

  progress: {
    batchesCompleted: count,
    batchesFailed: count,
    retrieved: count,
    retrievedUnique: count,
    newlyStored: count,
    previouslyExisting: count,
    duplicates: count,
    failed: count,
    collaboratorContent: count,
    oldestPublishedAt: { type: Date, default: null },
    newestPublishedAt: { type: Date, default: null },
  },

  checkpoint: {
    olderThanDate: { type: String, default: null, maxlength: 10 },
    oldestPublishedAt: { type: Date, default: null },
    batchIndex: { type: Number, default: 0, min: 0 },
    lastExecutionId: { type: mongoose.Schema.Types.ObjectId, default: null },
    savedAt: { type: Date, default: null },
  },

  // The single batch in flight. Cleared in one atomic update that also moves its money, so a replay cannot apply it twice.
  currentChunk: {
    type: new mongoose.Schema({
      index: { type: Number, required: true },
      limit: { type: Number, required: true },
      capUsd: { type: Number, default: 0 },
      olderThanDate: { type: String, default: null },
      executionId: { type: mongoose.Schema.Types.ObjectId, default: null },
      reservedAt: { type: Date, default: null },
    }, { _id: false }),
    default: null,
  },
  seenContentIds: { type: [mongoose.Schema.Types.ObjectId], default: undefined },
  executionIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },

  ingestAttempts: count,
  exhausted: { type: Boolean, default: false },
  exhaustionEvidence: { type: mongoose.Schema.Types.Mixed, default: null },
  stopReason: { type: String, default: null, maxlength: 60 },
  error: {
    code: { type: String, default: null, maxlength: 80 },
    message: { type: String, default: null, maxlength: 300 },
  },
  cancelRequestedAt: { type: Date, default: null },
  cancelRequestedBy: { type: mongoose.Schema.Types.ObjectId, default: null },

  leaseToken: { type: String, default: null, maxlength: 80 },
  leaseExpiresAt: { type: Date, default: null },
  nextRunAt: { type: Date, default: null },
  startedAt: { type: Date, default: null },
  completedAt: { type: Date, default: null },
}, {
  collection: 'ugc_historical_collections',
  timestamps: true,
});

// One unfinished historical collection per account.
ugcHistoricalCollectionSchema.index(
  { accountId: 1 },
  {
    unique: true,
    name: 'ugc_historical_active_account',
    partialFilterExpression: { status: { $in: ACTIVE_STATUSES } },
  }
);
ugcHistoricalCollectionSchema.index({ accountId: 1, createdAt: -1 }, { name: 'ugc_historical_account' });
ugcHistoricalCollectionSchema.index({ status: 1, nextRunAt: 1 }, { name: 'ugc_historical_runnable' });

module.exports = bindUgcModel('UgcHistoricalCollection', ugcHistoricalCollectionSchema);
