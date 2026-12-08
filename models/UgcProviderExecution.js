'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');

const STATUSES = [
  'queued',
  'submitting',
  'submitted',
  'running',
  'succeeded',
  'failed',
  'timed_out',
  'ambiguous_submission',
  'cancelled',
];

const OPERATIONS = [
  'instagram_profile',
  'instagram_content',
  // One bounded batch of a separately authorized historical collection. It never shares the ordinary
  // five-item content operation, its authorization, or its budget ledger.
  'instagram_content_history',
  'youtube_channel',
  'youtube_uploads',
  'youtube_metadata',
];

function nullableRunId(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') throw new Error('Provider run id must be a string');
  return value;
}

const ugcProviderExecutionSchema = new mongoose.Schema({
  deletionFinancialRef: { type: mongoose.Schema.Types.ObjectId, default: null },
  creatorId: { type: mongoose.Schema.Types.ObjectId, ref: 'UgcCreator', required: true },
  accountId: { type: mongoose.Schema.Types.ObjectId, ref: 'UgcCreatorAccount', required: true },
  platform: { type: String, enum: ['instagram', 'youtube'], required: true },
  provider: { type: String, required: true, maxlength: 160 },
  operation: { type: String, enum: OPERATIONS, required: true },
  idempotencyKey: { type: String, required: true, maxlength: 200 },
  providerRunId: { type: String, default: null, maxlength: 128, set: nullableRunId },
  status: { type: String, enum: STATUSES, default: 'queued', required: true },
  attemptCount: { type: Number, default: 0, min: 0 },
  pollCount: { type: Number, default: 0, min: 0 },
  estimatedUsd: { type: Number, required: true, min: 0 },
  reservedUsd: { type: Number, default: 0, min: 0 },
  actualUsd: { type: Number, default: null },
  maxApprovedUsd: { type: Number, required: true, min: 0 },
  // False for permanent automation: maxApprovedUsd then only records the estimate and no per-run cap is sent to
  // the provider or enforced afterwards. Older documents have no value and keep the cap they were approved with.
  capEnforced: { type: Boolean, default: true },
  chargeState: { type: String, enum: ['unknown', 'known'], default: 'unknown' },
  estimatedQuotaUnits: { type: Number, required: true, min: 0 },
  reservedQuotaUnits: { type: Number, default: 0, min: 0 },
  consumedQuotaUnits: { type: Number, default: null },
  quotaAccounted: { type: Number, default: 0, min: 0 },
  quotaProject: { type: String, default: 'unverified' },
  budgetStatus: {
    type: String,
    enum: ['none', 'reserved', 'settled', 'unsettled', 'rejected', 'restricted'],
    default: 'none',
  },
  budgetDayKey: { type: String, default: null, maxlength: 10 },
  // When set, the daily ledger row is keyed by this value instead of `provider`, so a historical collection
  // never reserves against or settles into the scheduled-synchronization allowance.
  ledgerProvider: { type: String, default: null, maxlength: 160 },
  settlementPending: { type: Boolean, default: false },
  pendingStatus: { type: String, default: null, maxlength: 40 },
  leaseToken: { type: String, default: null, maxlength: 80 },
  leaseOwner: { type: String, default: null, maxlength: 80 },
  leaseExpiresAt: { type: Date, default: null },
  nextPollAt: { type: Date, default: null },
  startedAt: { type: Date, default: null },
  submittedAt: { type: Date, default: null },
  ambiguousAt: { type: Date, default: null },
  completedAt: { type: Date, default: null },
  request: {
    profileUrl: { type: String, required: true, maxlength: 500 },
    resultsLimit: { type: Number, default: null },
    maxResults: { type: Number, default: null },
    uploadsPlaylistId: { type: String, default: null, maxlength: 80 },
    pageToken: { type: String, default: null, maxlength: 200 },
    trackedAccountId: { type: String, default: null, maxlength: 128 },
    olderThanDate: { type: String, default: null, maxlength: 10 },
    historicalCollectionId: { type: mongoose.Schema.Types.ObjectId, default: null },
    historicalChunkIndex: { type: Number, default: null },
  },
  youtubePayloadRedactedAt: { type: Date, default: undefined },
  result: { type: mongoose.Schema.Types.Mixed, default: null },
  error: {
    code: { type: String, default: null, maxlength: 80 },
    message: { type: String, default: null, maxlength: 300 },
    httpStatus: { type: Number, default: null },
    providerErrorType: { type: String, default: null, maxlength: 80 },
    requestId: { type: String, default: null, maxlength: 80 },
    operation: { type: String, default: null, maxlength: 40 },
    retryable: { type: Boolean, default: false },
    submission: { type: String, default: null, maxlength: 20 },
  },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', required: true },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', required: true },
}, {
  collection: 'ugc_provider_executions',
  timestamps: true,
});

ugcProviderExecutionSchema.index(
  { idempotencyKey: 1 },
  { unique: true, name: 'ugc_executions_idempotency' }
);
ugcProviderExecutionSchema.index(
  { status: 1, nextPollAt: 1 },
  { name: 'ugc_executions_poll' }
);
ugcProviderExecutionSchema.index(
  { status: 1, leaseExpiresAt: 1 },
  { name: 'ugc_executions_lease' }
);
ugcProviderExecutionSchema.index(
  { provider: 1, providerRunId: 1 },
  {
    unique: true,
    name: 'ugc_executions_provider_run',
    partialFilterExpression: { providerRunId: { $type: 'string' } },
  }
);
ugcProviderExecutionSchema.index(
  { accountId: 1, createdAt: -1 },
  { name: 'ugc_executions_account' }
);
ugcProviderExecutionSchema.index(
  { accountId: 1, operation: 1 },
  {
    unique: true,
    name: 'ugc_executions_active_operation',
    partialFilterExpression: {
        status: { $in: ['queued', 'submitting', 'submitted', 'running', 'ambiguous_submission', 'timed_out'] },
    },
  }
);

const UgcProviderExecution = bindUgcModel('UgcProviderExecution', ugcProviderExecutionSchema);

module.exports = UgcProviderExecution;
module.exports.STATUSES = STATUSES;
module.exports.OPERATIONS = OPERATIONS;
