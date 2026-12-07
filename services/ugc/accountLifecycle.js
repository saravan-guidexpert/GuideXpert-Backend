'use strict';

const crypto = require('crypto');
const mongoose = require('mongoose');
const UgcCreator = require('../../models/UgcCreator');
const UgcCreatorAccount = require('../../models/UgcCreatorAccount');
const UgcContent = require('../../models/UgcContent');
const UgcContentAssociation = require('../../models/UgcContentAssociation');
const UgcContentMetricSnapshot = require('../../models/UgcContentMetricSnapshot');
const UgcAccountMetricSnapshot = require('../../models/UgcAccountMetricSnapshot');
const UgcContentClassification = require('../../models/UgcContentClassification');
const UgcClassificationAttempt = require('../../models/UgcClassificationAttempt');
const UgcHistoricalCollection = require('../../models/UgcHistoricalCollection');
const UgcProviderExecution = require('../../models/UgcProviderExecution');
const UgcIngestion = require('../../models/UgcIngestion');
const UgcSynchronization = require('../../models/UgcSynchronization');
const UgcOperationRequest = require('../../models/UgcOperationRequest');
const UgcSyncPolicy = require('../../models/UgcSyncPolicy');
const UgcOperationalAuthorization = require('../../models/UgcOperationalAuthorization');
const UgcRetryAuthorization = require('../../models/UgcRetryAuthorization');
const UgcSyncAuthorization = require('../../models/UgcSyncAuthorization');
const UgcMediaHandoff = require('../../models/UgcMediaHandoff');
const UgcMediaRecovery = require('../../models/UgcMediaRecovery');
const UgcClassificationSpendEntry = require('../../models/UgcClassificationSpendEntry');
const UgcDataDeletionRequest = require('../../models/UgcDataDeletionRequest');
const UgcAccountDeletionPreview = require('../../models/UgcAccountDeletionPreview');
const UgcAccountDeletion = require('../../models/UgcAccountDeletion');
const Admin = require('../../models/Admin');
const { UgcError } = require('./errors');

const QUERY_MS = 10000;
const PAGE_LIMIT = 100;
const PREVIEW_LIFETIME_MS = 15 * 60 * 1000;
const LEASE_MS = 45 * 1000;
const DELETION_RETRY_BASE_MS = 5 * 60 * 1000;
const DELETION_RETRY_MAX_MS = 60 * 60 * 1000;
const BATCH_SIZE = 100;
const ACTIVE_PROVIDER = ['queued', 'submitting', 'submitted', 'running', 'timed_out', 'ambiguous_submission'];
const ACTIVE_SYNC = ['pending', 'processing', 'awaiting_provider', 'awaiting_ingestion'];
const ACTIVE_HISTORICAL = ['requested', 'awaiting_verification', 'awaiting_cost_approval', 'authorized', 'queued', 'collecting', 'ingesting'];
const PENDING_DELETIONS = ['requested', 'preparing', 'processing', 'blocked'];

function fail(code, message, status = 400) {
  throw new UgcError(code, status, message);
}

function parseId(value, label) {
  if (typeof value !== 'string' || !mongoose.Types.ObjectId.isValid(value)) fail('invalid_id', `${label} is not valid.`);
  const parsed = new mongoose.Types.ObjectId(value);
  if (String(parsed) !== value) fail('invalid_id', `${label} is not valid.`);
  return parsed;
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function pageValue(value, fallback, max) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) fail('invalid_request', 'The account directory filter is not valid.');
  const parsed = Number(value);
  if (max && parsed > max) fail('invalid_request', 'The account directory filter is too large.');
  return parsed;
}

async function dashboardCounts() {
  const [activeCreators, archivedCreators] = await Promise.all([
    UgcCreator.distinct('_id', { status: 'active' }).maxTimeMS(QUERY_MS),
    UgcCreator.distinct('_id', { status: 'archived' }).maxTimeMS(QUERY_MS),
  ]);
  const [activeAccounts, archivedAccounts, pendingDeletions, permanentlyDeleted] = await Promise.all([
    activeCreators.length
      ? UgcCreatorAccount.countDocuments({ status: 'active', creatorId: { $in: activeCreators }, deletionStatus: null }).maxTimeMS(QUERY_MS)
      : 0,
    UgcCreatorAccount.countDocuments({
      deletionStatus: { $ne: 'completed' },
      $or: [{ status: 'archived' }, { creatorId: { $in: archivedCreators } }],
    }).maxTimeMS(QUERY_MS),
    UgcAccountDeletion.countDocuments({ status: { $in: PENDING_DELETIONS } }).maxTimeMS(QUERY_MS),
    UgcAccountDeletion.countDocuments({ status: 'completed' }).maxTimeMS(QUERY_MS),
  ]);
  return { activeAccounts, archivedAccounts, pendingDeletions, permanentlyDeleted };
}

async function listAccounts(query = {}) {
  const allowed = new Set(['q', 'status', 'platform', 'verification', 'sync', 'page', 'limit']);
  if (!query || typeof query !== 'object' || Array.isArray(query) || Object.keys(query).some((key) => !allowed.has(key))) {
    fail('invalid_request', 'That account directory filter is not supported.');
  }
  const page = pageValue(query.page, 1, 10000);
  const limit = pageValue(query.limit, 20, PAGE_LIMIT);
  const status = query.status || 'active';
  if (!['active', 'archived'].includes(status)) fail('invalid_request', 'Account status filter is not supported.');
  if (query.platform && !['instagram', 'youtube'].includes(query.platform)) fail('invalid_request', 'Platform filter is not supported.');
  if (query.verification && !['verified', 'pending'].includes(query.verification)) fail('invalid_request', 'Verification filter is not supported.');
  if (query.sync && !['enabled', 'paused', 'disabled'].includes(query.sync)) fail('invalid_request', 'Synchronization filter is not supported.');
  const q = typeof query.q === 'string' ? query.q.trim() : '';
  if (query.q !== undefined && (typeof query.q !== 'string' || q.length > 80)) fail('invalid_request', 'Search must be 80 characters or fewer.');

  const [activeCreatorIds, archivedCreatorIds] = await Promise.all([
    UgcCreator.distinct('_id', { status: 'active' }).maxTimeMS(QUERY_MS),
    UgcCreator.distinct('_id', { status: 'archived' }).maxTimeMS(QUERY_MS),
  ]);
  const clauses = [{ deletionStatus: null }];
  if (status === 'active') {
    if (!activeCreatorIds.length) return { accounts: [], page, limit, total: 0, pages: 0 };
    clauses.push({ status: 'active', creatorId: { $in: activeCreatorIds } });
  } else {
    clauses.push({ $or: [
      { status: 'archived' },
      ...(archivedCreatorIds.length ? [{ creatorId: { $in: archivedCreatorIds } }] : []),
    ] });
  }
  if (query.platform) clauses.push({ platform: query.platform });
  if (query.verification === 'verified') clauses.push({ identityStatus: 'verified' });
  if (query.verification === 'pending') clauses.push({ identityStatus: { $ne: 'verified' } });

  if (q) {
    const needle = escapeRegex(q.replace(/^@+/, ''));
    const search = { $or: [
      { handle: { $regex: needle, $options: 'i' } },
      { 'verification.reportedUsername': { $regex: needle, $options: 'i' } },
      { 'verification.displayName': { $regex: escapeRegex(q), $options: 'i' } },
    ] };
    const creators = await UgcCreator.find({ $or: [
      { displayName: { $regex: escapeRegex(q), $options: 'i' } },
      { organizationName: { $regex: escapeRegex(q), $options: 'i' } },
    ] }).select('_id').limit(1000).maxTimeMS(QUERY_MS).lean();
    if (creators.length) search.$or.push({ creatorId: { $in: creators.map((row) => row._id) } });
    clauses.push(search);
  }
  if (query.sync) {
    const policyFilter = query.sync === 'enabled'
      ? { enabled: true, paused: { $ne: true } }
      : query.sync === 'paused'
        ? { enabled: true, paused: true }
        : null;
    if (policyFilter) {
      const policyIds = await UgcSyncPolicy.distinct('accountId', policyFilter).maxTimeMS(QUERY_MS);
      clauses.push({ _id: { $in: policyIds } });
    } else {
      const enabledIds = await UgcSyncPolicy.distinct('accountId', { enabled: true }).maxTimeMS(QUERY_MS);
      clauses.push({ _id: { $nin: enabledIds } });
    }
  }
  const filter = clauses.length === 1 ? clauses[0] : { $and: clauses };
  const [total, rows] = await Promise.all([
    UgcCreatorAccount.countDocuments(filter).maxTimeMS(QUERY_MS),
    UgcCreatorAccount.find(filter).sort({ updatedAt: -1, _id: 1 }).skip((page - 1) * limit).limit(limit).maxTimeMS(QUERY_MS).lean(),
  ]);
  const accountIds = rows.map((row) => row._id);
  const creatorIds = [...new Set(rows.map((row) => String(row.creatorId)))].map((id) => new mongoose.Types.ObjectId(id));
  const [creators, policies, contentStats] = await Promise.all([
    creatorIds.length ? UgcCreator.find({ _id: { $in: creatorIds } }).select('displayName organizationName status').lean() : [],
    accountIds.length ? UgcSyncPolicy.find({ accountId: { $in: accountIds } }).select('accountId enabled paused cadence').lean() : [],
    accountIds.length ? UgcContentAssociation.aggregate([
      { $match: { accountId: { $in: accountIds } } },
      { $lookup: {
        from: 'ugc_content_classifications',
        let: { content: '$contentId' },
        pipeline: [
          { $match: { $expr: { $and: [{ $eq: ['$contentId', '$$content'] }, { $eq: ['$active', true] }] } } },
          { $limit: 1 },
        ],
        as: 'classification',
      } },
      { $group: {
        _id: '$accountId',
        collectedPosts: { $sum: 1 },
        classifiedPosts: { $sum: { $cond: [{ $gt: [{ $size: '$classification' }, 0] }, 1, 0] } },
      } },
    ]).option({ maxTimeMS: QUERY_MS }) : [],
  ]);
  const creatorById = new Map(creators.map((creator) => [String(creator._id), creator]));
  const policyById = new Map(policies.map((policy) => [String(policy.accountId), policy]));
  const statsById = new Map(contentStats.map((row) => [String(row._id), row]));
  const accounts = rows.map((account) => {
    const creator = creatorById.get(String(account.creatorId)) || {};
    const policy = policyById.get(String(account._id));
    const syncStatus = policy
      ? (policy.enabled && !policy.paused ? 'enabled' : policy.enabled && policy.paused ? 'paused' : 'disabled')
      : (account.autoOnboarding?.autoSyncEnabled === false ? 'disabled' : 'not configured');
    return {
      id: String(account._id),
      creatorId: String(account.creatorId),
      creatorName: creator.displayName || account.verification?.displayName || 'Unknown creator',
      organizationName: creator.organizationName || '',
      username: account.handle || account.verification?.reportedUsername || account.platformAccountId || '',
      profileImage: account.verification?.profileImageRef || null,
      platform: account.platform,
      verificationStatus: account.identityStatus,
      collectedPosts: statsById.get(String(account._id))?.collectedPosts || 0,
      classifiedPosts: statsById.get(String(account._id))?.classifiedPosts || 0,
      synchronizationStatus: syncStatus,
      cadence: policy?.cadence || null,
      accountStatus: account.status,
      status: account.status === 'active' && creator.status === 'active' ? 'active' : 'archived',
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
    };
  });
  return { accounts, page, limit, total, pages: Math.ceil(total / limit) };
}

async function contentImpact(accountId) {
  const rows = await UgcContentAssociation.aggregate([
    { $match: { accountId } },
    { $group: { _id: '$contentId' } },
    { $lookup: {
      from: 'ugc_content_associations',
      let: { content: '$_id' },
      pipeline: [{ $match: { $expr: { $and: [{ $eq: ['$contentId', '$$content'] }, { $ne: ['$accountId', accountId] }] } } }, { $limit: 1 }],
      as: 'otherAssociations',
    } },
    { $lookup: {
      from: 'ugc_content_metric_snapshots',
      let: { content: '$_id' },
      pipeline: [{ $match: { $expr: { $and: [{ $eq: ['$contentId', '$$content'] }, { $ne: ['$accountId', accountId] }] } } }, { $limit: 1 }],
      as: 'otherSnapshots',
    } },
    { $lookup: {
      from: 'ugc_content_classifications',
      let: { content: '$_id' },
      pipeline: [{ $match: { $expr: { $eq: ['$contentId', '$$content'] } } }, { $count: 'count' }],
      as: 'classifications',
    } },
    { $lookup: {
      from: 'ugc_classification_attempts',
      let: { content: '$_id' },
      pipeline: [
        { $match: { $expr: { $eq: ['$contentId', '$$content'] } } },
        { $count: 'count' },
      ],
      as: 'attempts',
    } },
    { $lookup: {
      from: 'ugc_classification_attempts',
      let: { content: '$_id' },
      pipeline: [
        { $match: { $expr: { $eq: ['$contentId', '$$content'] }, status: { $in: ['processing', 'submission_unknown'] } } },
        { $count: 'count' },
      ],
      as: 'activeAttempts',
    } },
    { $lookup: {
      from: 'ugc_media_handoffs',
      let: { content: '$_id' },
      pipeline: [{ $match: { $expr: { $eq: ['$contentId', '$$content'] } } }, { $count: 'count' }],
      as: 'mediaHandoffs',
    } },
    { $lookup: {
      from: 'ugc_media_recoveries',
      let: { content: '$_id' },
      pipeline: [{ $match: { $expr: { $eq: ['$contentId', '$$content'] } } }, { $count: 'count' }],
      as: 'mediaRecoveries',
    } },
    { $addFields: {
      retained: { $or: [{ $gt: [{ $size: '$otherAssociations' }, 0] }, { $gt: [{ $size: '$otherSnapshots' }, 0] }] },
      classificationCount: { $ifNull: [{ $arrayElemAt: ['$classifications.count', 0] }, 0] },
      attemptCount: { $ifNull: [{ $arrayElemAt: ['$attempts.count', 0] }, 0] },
      activeAttemptCount: { $ifNull: [{ $arrayElemAt: ['$activeAttempts.count', 0] }, 0] },
      mediaHandoffCount: { $ifNull: [{ $arrayElemAt: ['$mediaHandoffs.count', 0] }, 0] },
      mediaRecoveryCount: { $ifNull: [{ $arrayElemAt: ['$mediaRecoveries.count', 0] }, 0] },
    } },
    { $group: {
      _id: null,
      contentCount: { $sum: 1 },
      sharedContent: { $sum: { $cond: ['$retained', 1, 0] } },
      orphanContent: { $sum: { $cond: ['$retained', 0, 1] } },
      sharedClassifications: { $sum: { $cond: ['$retained', '$classificationCount', 0] } },
      orphanClassifications: { $sum: { $cond: ['$retained', 0, '$classificationCount'] } },
      sharedClassificationAttempts: { $sum: { $cond: ['$retained', '$attemptCount', 0] } },
      orphanClassificationAttempts: { $sum: { $cond: ['$retained', 0, '$attemptCount'] } },
      pendingSharedClassificationJobs: { $sum: { $cond: ['$retained', '$activeAttemptCount', 0] } },
      pendingOrphanClassificationJobs: { $sum: { $cond: ['$retained', 0, '$activeAttemptCount'] } },
      sharedMediaHandoffs: { $sum: { $cond: ['$retained', '$mediaHandoffCount', 0] } },
      orphanMediaHandoffs: { $sum: { $cond: ['$retained', 0, '$mediaHandoffCount'] } },
      mediaRecoveryRecords: { $sum: '$mediaRecoveryCount' },
    } },
  ]).option({ maxTimeMS: QUERY_MS });
  return rows[0] || {
    contentCount: 0, sharedContent: 0, orphanContent: 0,
    sharedClassifications: 0, orphanClassifications: 0, sharedClassificationAttempts: 0,
    orphanClassificationAttempts: 0, pendingSharedClassificationJobs: 0,
    pendingOrphanClassificationJobs: 0, sharedMediaHandoffs: 0,
    orphanMediaHandoffs: 0, mediaRecoveryRecords: 0,
  };
}

async function deletionImpact(accountId) {
  const [account, creator] = await Promise.all([
    UgcCreatorAccount.findById(accountId).lean(),
    (async () => {
      const accountRow = await UgcCreatorAccount.findById(accountId).select('creatorId').lean();
      return accountRow ? UgcCreator.findById(accountRow.creatorId).lean() : null;
    })(),
  ]);
  if (!account || !creator || String(account.creatorId) !== String(creator._id)) fail('not_found', 'The selected account is unavailable.', 404);
  if (account.deletionStatus) fail('deletion_in_progress', 'This account already has a deletion in progress.', 409);
  const [content, accountContentAssociations, accountContentMetricSnapshots, accountMetricSnapshots,
    historicalCollections, providerExecutions, ingestions, synchronizations, operationRequests, syncPolicies,
    operationalAuthorizations, retryAuthorizations, syncAuthorizations, privacyRequests, spendEntries] = await Promise.all([
    contentImpact(account._id),
    UgcContentAssociation.countDocuments({ accountId: account._id }),
    UgcContentMetricSnapshot.countDocuments({ accountId: account._id }),
    UgcAccountMetricSnapshot.countDocuments({ accountId: account._id }),
    UgcHistoricalCollection.countDocuments({ accountId: account._id }),
    UgcProviderExecution.countDocuments({ accountId: account._id }),
    UgcIngestion.countDocuments({ accountId: account._id }),
    UgcSynchronization.countDocuments({ accountId: account._id }),
    UgcOperationRequest.countDocuments({ accountId: account._id }),
    UgcSyncPolicy.countDocuments({ accountId: account._id }),
    UgcOperationalAuthorization.countDocuments({ accountId: account._id }),
    UgcRetryAuthorization.countDocuments({ accountId: account._id }),
    UgcSyncAuthorization.countDocuments({ accountId: account._id }),
    UgcDataDeletionRequest.countDocuments({ accountId: account._id }),
    UgcContentAssociation.aggregate([
      { $match: { accountId: account._id } },
      { $lookup: { from: 'ugc_classification_spend_entries', localField: 'contentId', foreignField: 'contentId', as: 'entries' } },
      { $group: { _id: null, count: { $sum: { $size: '$entries' } } } },
    ]).then((rows) => rows[0]?.count || 0),
  ]);
  const pendingCollectionJobs = await Promise.all([
    UgcHistoricalCollection.countDocuments({ accountId: account._id, status: { $in: ACTIVE_HISTORICAL } }),
    UgcProviderExecution.countDocuments({ accountId: account._id, status: { $in: ACTIVE_PROVIDER } }),
    UgcIngestion.countDocuments({ accountId: account._id, status: { $in: ['pending', 'processing'] } }),
    UgcSynchronization.countDocuments({ accountId: account._id, status: { $in: ACTIVE_SYNC } }),
  ]).then((counts) => counts.reduce((sum, value) => sum + value, 0));
  const identity = {
    platform: account.platform,
    username: account.handle || account.verification?.reportedUsername || null,
    creatorName: creator.displayName,
    organizationName: creator.organizationName || '',
    profileImage: account.verification?.profileImageRef || null,
  };
  const counts = {
    willDelete: {
      contentAssociations: accountContentAssociations,
      accountContentMetricSnapshots,
      accountMetricSnapshots,
      orphanContent: content.orphanContent,
      orphanClassifications: content.orphanClassifications,
      orphanClassificationAttempts: content.orphanClassificationAttempts,
      mediaHandoffs: content.orphanMediaHandoffs,
      historicalCollections,
      providerExecutions,
      ingestions,
      synchronizations,
      operationRequests,
      syncPolicies,
      operationalAuthorizations,
      retryAuthorizations,
      syncAuthorizations,
    },
    retained: {
      sharedContent: content.sharedContent,
      sharedClassifications: content.sharedClassifications,
      sharedClassificationAttempts: content.sharedClassificationAttempts,
      sharedMediaHandoffs: content.sharedMediaHandoffs,
      mediaRecoveryRecords: content.mediaRecoveryRecords,
      classificationFinancialLedgerEntries: spendEntries,
      privacyRequests: privacyRequests,
    },
    pending: {
      collectionJobs: pendingCollectionJobs,
      classificationJobs: {
        orphanContent: content.pendingOrphanClassificationJobs,
        sharedContent: content.pendingSharedClassificationJobs,
      },
    },
  };
  const previewHash = crypto.createHash('sha256').update(JSON.stringify({
    accountId: String(account._id),
    creatorId: String(creator._id),
    platform: account.platform,
    accountStatus: account.status,
    accountUpdatedAt: account.updatedAt || null,
    accountIdentity: identity,
    counts,
  })).digest('hex');
  return { account, creator, identity, counts, previewHash };
}

async function createDeletionPreview(accountIdText, actorId) {
  const accountId = parseId(accountIdText, 'Account id');
  const impact = await deletionImpact(accountId);
  const confirmationKey = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + PREVIEW_LIFETIME_MS);
  await UgcAccountDeletionPreview.create({
    tokenDigest: crypto.createHash('sha256').update(confirmationKey).digest('hex'),
    accountId,
    creatorId: impact.creator._id,
    platform: impact.account.platform,
    previewHash: impact.previewHash,
    counts: impact.counts,
    previewedBy: actorId,
    expiresAt,
  });
  return { accountId: String(impact.account._id), identity: impact.identity, counts: impact.counts, confirmationKey, expiresAt };
}

function publicDeletion(job, requestedBy = null) {
  return {
    id: String(job._id),
    reference: `AD-${String(job._id).slice(-8).toUpperCase()}`,
    platform: job.platform,
    scope: 'Account',
    requestedBy: requestedBy || (job.requestedBy ? String(job.requestedBy) : null),
    requestedAt: job.requestedAt,
    completedAt: job.completedAt || null,
    status: job.status,
    counts: job.counts || {},
    removedCounts: job.removedCounts || {},
    failureCode: job.failureCode || null,
    phase: job.phase || null,
    nextAttemptAt: job.nextAttemptAt || null,
  };
}

async function confirmDeletion(input = {}) {
  if (input.typeToConfirm !== 'DELETE') fail('confirmation_required', 'Type DELETE to confirm account deletion.');
  const accountId = parseId(input.accountId, 'Account id');
  if (typeof input.confirmationKey !== 'string' || input.confirmationKey.length < 32 || input.confirmationKey.length > 128) {
    fail('invalid_confirmation', 'The deletion confirmation is invalid.');
  }
  const confirmationDigest = crypto.createHash('sha256').update(input.confirmationKey).digest('hex');
  const existing = await UgcAccountDeletion.findOne({ confirmationDigest }).lean();
  if (existing) {
    if (String(existing.accountId) !== String(accountId)) fail('invalid_confirmation', 'This confirmation belongs to a different account.', 409);
    return { deletion: publicDeletion(existing), idempotent: true };
  }
  const preview = await UgcAccountDeletionPreview.findOne({ tokenDigest: confirmationDigest, accountId }).lean();
  if (!preview || new Date(preview.expiresAt).getTime() <= Date.now()) fail('stale_confirmation', 'This deletion preview expired. Review the impact again.', 409);
  const impact = await deletionImpact(accountId);
  if (String(impact.creator._id) !== String(preview.creatorId)
    || impact.account.platform !== preview.platform
    || impact.previewHash !== preview.previewHash) {
    fail('stale_confirmation', 'The account or its data changed after this preview. Review the impact again.', 409);
  }
  let job;
  try {
    job = await UgcAccountDeletion.findOneAndUpdate(
      { previewId: preview._id },
      { $setOnInsert: {
        previewId: preview._id,
        confirmationDigest,
        accountId,
        creatorId: impact.creator._id,
        platform: impact.account.platform,
        scope: 'account',
        status: 'requested',
        requestedBy: input.actorId,
        requestedAt: new Date(),
        counts: impact.counts,
        removedCounts: {},
        phase: 'prepare',
      } },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    ).lean();
  } catch (err) {
    if (err && err.code === 11000) job = await UgcAccountDeletion.findOne({ confirmationDigest }).lean();
    else throw err;
  }
  if (!job) fail('deletion_unavailable', 'The deletion request could not be created.', 500);
  const now = new Date();
  const locked = await UgcCreatorAccount.findOneAndUpdate(
    { _id: accountId, deletionStatus: null },
    {
      $set: {
        status: 'archived',
        archivedAt: impact.account.archivedAt || now,
        archivedBy: impact.account.archivedBy || input.actorId,
        onboardingStage: 'archived',
        deletionStatus: 'requested',
        deletionRef: job._id,
        'autoOnboarding.enabled': false,
        updatedBy: input.actorId,
      },
      $push: { audit: { $each: [{ action: 'account_deletion_requested', actorId: input.actorId, at: now, note: 'Internal GuideXpert account deletion requested.' }], $slice: -50 } },
    },
    { new: true },
  ).lean();
  const currentAccount = locked || await UgcCreatorAccount.findById(accountId).lean();
  if (!currentAccount || String(currentAccount.deletionRef || '') !== String(job._id)) {
    await UgcAccountDeletion.updateOne({ _id: job._id, status: 'requested' }, { $set: { status: 'failed', failureCode: 'account_lock_failed' } });
    fail('account_changed', 'This account changed before deletion could be queued. Review the account again.', 409);
  }
  await UgcAccountDeletionPreview.deleteOne({ _id: preview._id });
  job = await UgcAccountDeletion.findById(job._id).lean();
  return { deletion: publicDeletion(job), idempotent: !locked };
}

async function accountSpecificCollectionBatch(Model, accountId, job, field) {
  const session = await mongoose.startSession();
  let removed = 0;
  try {
    await session.withTransaction(async () => {
      const rows = await Model.find({ accountId }).select('_id').sort({ _id: 1 }).limit(BATCH_SIZE).session(session).lean();
      if (!rows.length) return;
      const result = await Model.deleteMany({ _id: { $in: rows.map((row) => row._id) }, accountId }, { session });
      removed = Number(result.deletedCount) || 0;
      if (removed) {
        const updated = await UgcAccountDeletion.updateOne(
          { _id: job._id, leaseToken: job.leaseToken },
          { $inc: { [`removedCounts.${field}`]: removed } },
          { session },
        );
        if (updated.matchedCount !== 1) throw Object.assign(new Error('The deletion worker lease changed.'), { code: 'deletion_lease_lost' });
      }
    });
    return removed;
  } finally {
    await session.endSession();
  }
}

async function orphanWorkCounts(accountId) {
  const rows = await UgcContentAssociation.aggregate([
    { $match: { accountId } },
    { $group: { _id: '$contentId' } },
    { $lookup: {
      from: 'ugc_content_associations',
      let: { content: '$_id' },
      pipeline: [{ $match: { $expr: { $and: [{ $eq: ['$contentId', '$$content'] }, { $ne: ['$accountId', accountId] }] } } }, { $limit: 1 }],
      as: 'otherAssociations',
    } },
    { $lookup: {
      from: 'ugc_content_metric_snapshots',
      let: { content: '$_id' },
      pipeline: [{ $match: { $expr: { $and: [{ $eq: ['$contentId', '$$content'] }, { $ne: ['$accountId', accountId] }] } } }, { $limit: 1 }],
      as: 'otherSnapshots',
    } },
    { $match: { $expr: { $and: [{ $eq: [{ $size: '$otherAssociations' }, 0] }, { $eq: [{ $size: '$otherSnapshots' }, 0] }] } } },
    { $lookup: {
      from: 'ugc_classification_attempts',
      let: { content: '$_id' },
      pipeline: [{ $match: { $expr: { $eq: ['$contentId', '$$content'] }, status: { $in: ['processing', 'submission_unknown'] } } }, { $count: 'count' }],
      as: 'activeAttempts',
    } },
    { $lookup: {
      from: 'ugc_media_recoveries',
      let: { content: '$_id' },
      pipeline: [{ $match: { $expr: { $eq: ['$contentId', '$$content'] }, state: 'run_submitted' } }, { $count: 'count' }],
      as: 'activeRecoveries',
    } },
    { $lookup: {
      from: 'ugc_media_handoffs',
      let: { content: '$_id' },
      pipeline: [{ $match: { $expr: { $eq: ['$contentId', '$$content'] }, status: 'claimed', claimExpiresAt: { $gt: new Date() } } }, { $count: 'count' }],
      as: 'activeHandoffs',
    } },
    { $group: {
      _id: null,
      orphanCount: { $sum: 1 },
      activeAttempts: { $sum: { $ifNull: [{ $arrayElemAt: ['$activeAttempts.count', 0] }, 0] } },
      activeRecoveries: { $sum: { $ifNull: [{ $arrayElemAt: ['$activeRecoveries.count', 0] }, 0] } },
      activeHandoffs: { $sum: { $ifNull: [{ $arrayElemAt: ['$activeHandoffs.count', 0] }, 0] } },
    } },
  ]).option({ maxTimeMS: QUERY_MS });
  return rows[0] || { orphanCount: 0, activeAttempts: 0, activeRecoveries: 0, activeHandoffs: 0 };
}

async function ensureTransactionCollections() {
  const models = [
    UgcContent,
    UgcContentAssociation,
    UgcContentMetricSnapshot,
    UgcContentClassification,
    UgcClassificationAttempt,
    UgcMediaHandoff,
    UgcAccountDeletion,
  ];
  await Promise.all(models.map((Model) => Model.createCollection().catch((err) => {
    if (err && (err.code === 48 || err.codeName === 'NamespaceExists')) return;
    throw err;
  })));
}

async function setJobStatus(job, status, failureCode = null, options = {}) {
  const update = { $set: { status, failureCode, leaseToken: null, leaseExpiresAt: null } };
  if (options.nextAttemptAt) {
    update.$set.nextAttemptAt = options.nextAttemptAt;
    update.$inc = { retryCount: 1 };
  }
  const changed = await UgcAccountDeletion.updateOne({ _id: job._id, leaseToken: job.leaseToken }, update);
  if (changed.matchedCount !== 1) return false;
  await UgcCreatorAccount.updateOne({ _id: job.accountId, deletionRef: job._id }, { $set: { deletionStatus: status } });
  return true;
}

async function advanceDeletion(idText, actorId, options = {}) {
  const id = parseId(idText, 'Deletion reference');
  const now = options.now ? new Date(options.now) : new Date();
  const leaseToken = crypto.randomUUID();
  const claim = {
    _id: id,
    scope: 'account',
    confirmationDigest: /^[a-f0-9]{64}$/,
    previewId: { $type: 'objectId' },
    requestedBy: { $type: 'objectId' },
    status: { $in: options.automatic
      ? ['requested', 'preparing', 'processing', 'blocked']
      : ['requested', 'preparing', 'processing', 'blocked', 'failed'] },
    $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $lte: now } }],
  };
  if (options.automatic) {
    claim.$and = [{ $or: [
      { status: { $ne: 'blocked' } },
      { nextAttemptAt: null },
      { nextAttemptAt: { $lte: now } },
    ] }];
  }
  const job = await UgcAccountDeletion.findOneAndUpdate(claim, {
    $set: { status: 'processing', leaseToken, leaseExpiresAt: new Date(now.getTime() + LEASE_MS), failureCode: null },
    $unset: { nextAttemptAt: 1 },
  }, { new: true }).lean();
  if (!job) {
    const current = await UgcAccountDeletion.findById(id).lean();
    if (!current) fail('not_found', 'Deletion request not found.', 404);
    return publicDeletion(current);
  }
  try {
    const account = await UgcCreatorAccount.findById(job.accountId).lean();
    if (!account) return await finalize(job, now);
    if (account.deletionStatus !== 'completed' && String(account.deletionRef || '') !== String(job._id)) {
      const locked = await UgcCreatorAccount.findOneAndUpdate(
        { _id: job.accountId, deletionStatus: null },
        { $set: { status: 'archived', archivedAt: now, archivedBy: actorId || job.requestedBy, onboardingStage: 'archived', deletionStatus: 'processing', deletionRef: job._id, updatedBy: actorId || job.requestedBy } },
        { new: true },
      ).lean();
      if (!locked) return await block(job, 'account_lock_conflict', null, now);
    }

    if (job.phase === 'prepare' || job.phase === 'cancel_work') {
      await UgcSyncPolicy.updateOne({ accountId: job.accountId }, { $set: { enabled: false, paused: true, nextEligibleAt: null } });
      const { cancelHistoricalCollection } = require('./historical/service');
      await cancelHistoricalCollection(actorId || job.requestedBy, job.accountId);
      await UgcProviderExecution.updateMany(
        { accountId: job.accountId, status: 'queued', providerRunId: null },
        { $set: { status: 'cancelled', completedAt: now, updatedBy: actorId || job.requestedBy, 'error.code': 'account_deletion_requested', 'error.message': 'The account deletion workflow stopped this unsubmitted operation.' } },
      );
      const [providers, collections, ingestions, syncs] = await Promise.all([
        UgcProviderExecution.countDocuments({ accountId: job.accountId, status: { $in: ACTIVE_PROVIDER } }),
        UgcHistoricalCollection.countDocuments({ accountId: job.accountId, status: { $in: ACTIVE_HISTORICAL } }),
        UgcIngestion.countDocuments({ accountId: job.accountId, status: { $in: ['pending', 'processing'] } }),
        UgcSynchronization.countDocuments({ accountId: job.accountId, status: { $in: ACTIVE_SYNC } }),
      ]);
      const orphanWork = await orphanWorkCounts(job.accountId);
      if (providers + collections + ingestions + syncs + orphanWork.activeAttempts + orphanWork.activeRecoveries + orphanWork.activeHandoffs > 0) {
        return await block(job, 'work_in_flight', { pending: { providers, collections, ingestions, synchronizations: syncs, classifications: orphanWork.activeAttempts, mediaRecovery: orphanWork.activeRecoveries, mediaHandoffs: orphanWork.activeHandoffs } }, now);
      }
      await UgcSynchronization.updateMany({ accountId: job.accountId, status: 'pending' }, { $set: { status: 'cancelled', completedAt: now, 'error.code': 'account_deletion_requested' } });
      await UgcHistoricalCollection.updateMany({ accountId: job.accountId, status: { $in: ACTIVE_HISTORICAL }, currentChunk: null }, { $set: { status: 'cancelled', completedAt: now, stopReason: 'account_deletion_requested' } });
      await UgcAccountDeletion.updateOne({ _id: job._id, leaseToken }, { $set: { status: 'processing', phase: 'account_records' } });
      job.phase = 'account_records';
    }

    if (job.phase === 'account_records') {
      const accountCollections = [
        ['contentMetricSnapshots', UgcContentMetricSnapshot],
        ['accountMetricSnapshots', UgcAccountMetricSnapshot],
        ['historicalCollections', UgcHistoricalCollection],
        ['providerExecutions', UgcProviderExecution],
        ['ingestions', UgcIngestion],
        ['synchronizations', UgcSynchronization],
        ['operationRequests', UgcOperationRequest],
        ['syncPolicies', UgcSyncPolicy],
        ['operationalAuthorizations', UgcOperationalAuthorization],
        ['retryAuthorizations', UgcRetryAuthorization],
        ['syncAuthorizations', UgcSyncAuthorization],
      ];
      let removed = 0;
      for (const [field, Model] of accountCollections) {
        const count = await accountSpecificCollectionBatch(Model, job.accountId, job, field);
        removed += count;
      }
      if (removed) return await refreshJob(job._id);
      await UgcAccountDeletion.updateOne({ _id: job._id, leaseToken }, { $set: { phase: 'content_associations' } });
      job.phase = 'content_associations';
    }

    if (job.phase === 'content_associations') {
      await ensureTransactionCollections();
      const associations = await UgcContentAssociation.find({ accountId: job.accountId }).sort({ _id: 1 }).limit(25).select('_id contentId').lean();
      if (associations.length) {
        for (const association of associations) {
          const session = await mongoose.startSession();
          try {
            await session.withTransaction(async () => {
              const contentBeforeLock = await UgcContent.findById(association.contentId).select('_id deletionLockRef').session(session).lean();
              if (contentBeforeLock?.deletionLockRef && String(contentBeforeLock.deletionLockRef) !== String(job._id)) {
                throw Object.assign(new Error('Another deletion currently holds the content lock.'), { code: 'content_deletion_lock_busy' });
              }
              const lock = await UgcContent.findOneAndUpdate({
                _id: association.contentId,
                $or: [{ deletionLockRef: null }, { deletionLockRef: job._id }],
              }, { $set: { deletionLockRef: job._id }, $inc: { associationRevision: 1 } }, { new: true, session }).lean();
              await UgcContentAssociation.deleteOne({ _id: association._id, accountId: job.accountId }, { session });
              const remainingAssociations = await UgcContentAssociation.countDocuments({ contentId: association.contentId }).session(session);
              const remainingSnapshots = await UgcContentMetricSnapshot.countDocuments({ contentId: association.contentId, accountId: { $ne: job.accountId } }).session(session);
              const result = { associations: 1, orphanContent: 0, orphanClassifications: 0, orphanClassificationAttempts: 0, contentMetricSnapshots: 0, mediaHandoffs: 0 };
              if (remainingAssociations > 0 || remainingSnapshots > 0) {
                if (lock) await UgcContent.updateOne({ _id: lock._id, deletionLockRef: job._id }, { $unset: { deletionLockRef: 1 } }, { session });
              } else {
                result.orphanClassifications = (await UgcContentClassification.countDocuments({ contentId: association.contentId }).session(session));
                result.orphanClassificationAttempts = (await UgcClassificationAttempt.countDocuments({ contentId: association.contentId }).session(session));
                result.contentMetricSnapshots = (await UgcContentMetricSnapshot.countDocuments({ contentId: association.contentId }).session(session));
                result.mediaHandoffs = (await UgcMediaHandoff.countDocuments({ contentId: association.contentId }).session(session));
                await UgcContentClassification.deleteMany({ contentId: association.contentId }, { session });
                await UgcClassificationAttempt.deleteMany({ contentId: association.contentId }, { session });
                await UgcContentMetricSnapshot.deleteMany({ contentId: association.contentId }, { session });
                await UgcMediaHandoff.deleteMany({ contentId: association.contentId }, { session });
                if (lock) await UgcContent.deleteOne({ _id: association.contentId, deletionLockRef: job._id }, { session });
                result.orphanContent = 1;
              }
              const increment = { 'removedCounts.contentAssociations': result.associations };
              for (const [key, value] of Object.entries(result)) {
                if (key !== 'associations' && value) increment[`removedCounts.${key}`] = value;
              }
              const updated = await UgcAccountDeletion.updateOne(
                { _id: job._id, leaseToken },
                { $inc: increment },
                { session },
              );
              if (updated.matchedCount !== 1) throw Object.assign(new Error('The deletion worker lease changed.'), { code: 'deletion_lease_lost' });
            });
          } finally {
            await session.endSession();
          }
        }
        return await refreshJob(job._id);
      }
      await UgcAccountDeletion.updateOne({ _id: job._id, leaseToken }, { $set: { phase: 'final_checks' } });
      job.phase = 'final_checks';
    }

    if (job.phase === 'final_checks') {
      const remaining = await Promise.all([
        UgcContentAssociation.countDocuments({ accountId: job.accountId }),
        UgcContentMetricSnapshot.countDocuments({ accountId: job.accountId }),
        UgcAccountMetricSnapshot.countDocuments({ accountId: job.accountId }),
        UgcProviderExecution.countDocuments({ accountId: job.accountId }),
        UgcIngestion.countDocuments({ accountId: job.accountId }),
        UgcHistoricalCollection.countDocuments({ accountId: job.accountId }),
        UgcSynchronization.countDocuments({ accountId: job.accountId }),
        UgcOperationRequest.countDocuments({ accountId: job.accountId }),
        UgcSyncPolicy.countDocuments({ accountId: job.accountId }),
        UgcOperationalAuthorization.countDocuments({ accountId: job.accountId }),
        UgcRetryAuthorization.countDocuments({ accountId: job.accountId }),
        UgcSyncAuthorization.countDocuments({ accountId: job.accountId }),
      ]);
      if (remaining.some((count) => count > 0)) return await block(job, 'integrity_check_failed', null, now);
      const tombstoneKey = `deleted:${String(job.accountId)}`;
      const result = await UgcCreatorAccount.updateOne({ _id: job.accountId, deletionRef: job._id }, {
        $set: {
          status: 'archived',
          deletionStatus: 'completed',
          archivedAt: now,
          onboardingStage: 'archived',
          platformAccountId: null,
          handle: null,
          normalizedAccountKey: tombstoneKey,
          canonicalProfileUrl: `https://deleted.invalid/${String(job.accountId)}`,
          verification: { displayName: '', biography: '', profileImageRef: '', reportedUsername: '', followerCount: null, followingCount: null, mediaCount: null, publicAccessibility: 'unknown' },
          managementNotes: '',
          tags: [],
          audit: [{ action: 'account_deletion_completed', actorId: actorId || job.requestedBy, at: now, note: 'GuideXpert account data removed.' }],
          updatedBy: actorId || job.requestedBy,
        },
        $unset: { archiveLifecycle: 1, autoOnboarding: 1 },
      });
      if (!result.matchedCount) return await block(job, 'tombstone_integrity_failed', null, now);
      const completed = await UgcAccountDeletion.findOneAndUpdate({ _id: job._id, leaseToken }, {
        $set: { status: 'completed', completedAt: now, phase: 'completed', failureCode: null, leaseToken: null, leaseExpiresAt: null, nextAttemptAt: null },
      }, { new: true }).lean();
      return publicDeletion(completed || await UgcAccountDeletion.findById(job._id).lean());
    }
    return await refreshJob(job._id);
  } catch (err) {
    const code = err && (err.codeName === 'IllegalOperation' || err.code === 20 || /transaction numbers are only allowed/i.test(err.message || ''))
      ? 'transactions_required'
      : 'processing_failed';
    return await block(job, code, null, now);
  }
}

async function block(job, code, progress = null, now = new Date()) {
  const retryCount = Math.max(0, Number(job.retryCount) || 0);
  const delay = Math.min(DELETION_RETRY_BASE_MS * (2 ** Math.min(retryCount, 5)), DELETION_RETRY_MAX_MS);
  const nextAttemptAt = new Date(new Date(now).getTime() + delay);
  await setJobStatus(job, 'blocked', code, { nextAttemptAt });
  const current = await UgcAccountDeletion.findById(job._id).lean();
  return { ...publicDeletion(current), ...(progress ? { progress } : {}) };
}

async function refreshJob(id) {
  const current = await UgcAccountDeletion.findById(id).lean();
  return publicDeletion(current);
}

async function finalize(job, now = new Date()) {
  const current = await UgcAccountDeletion.findById(job._id).lean();
  if (current && current.status === 'completed') return publicDeletion(current);
  return block(job, 'account_tombstone_missing', null, now);
}

async function dispatchPendingDeletions(input = {}) {
  const now = input.now ? new Date(input.now) : new Date();
  const limit = Math.max(1, Math.min(Number.isInteger(input.limit) ? input.limit : 1, 3));
  const eligible = await UgcAccountDeletion.find({
    scope: 'account',
    confirmationDigest: /^[a-f0-9]{64}$/,
    previewId: { $type: 'objectId' },
    requestedBy: { $type: 'objectId' },
    status: { $in: ['requested', 'preparing', 'processing', 'blocked'] },
    $and: [
      { $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $lte: now } }] },
      { $or: [
        { status: { $ne: 'blocked' } },
        { nextAttemptAt: null },
        { nextAttemptAt: { $lte: now } },
      ] },
    ],
  }).sort({ requestedAt: 1, _id: 1 }).limit(limit).select('_id').lean();
  const results = [];
  for (const row of eligible) {
    try {
      const deletion = await advanceDeletion(String(row._id), null, { automatic: true, now });
      results.push({
        id: deletion.id,
        status: deletion.status,
        phase: deletion.phase,
        failureCode: deletion.failureCode,
      });
    } catch (error) {
      results.push({ id: String(row._id), status: 'error', code: error && error.code ? String(error.code) : 'deletion_dispatch_failed' });
    }
  }
  return {
    ok: results.every((result) => result.status !== 'error'),
    processed: results.length,
    results,
  };
}

async function listDeletionHistory({ page = '1', limit = '20' } = {}) {
  const currentPage = pageValue(page, 1, 10000);
  const pageSize = pageValue(limit, 20, 100);
  const [total, rows] = await Promise.all([
    UgcAccountDeletion.countDocuments({}).maxTimeMS(QUERY_MS),
    UgcAccountDeletion.find({}).sort({ requestedAt: -1, _id: -1 }).skip((currentPage - 1) * pageSize).limit(pageSize).maxTimeMS(QUERY_MS).lean(),
  ]);
  const adminIds = [...new Set(rows.map((row) => String(row.requestedBy)))].map((id) => new mongoose.Types.ObjectId(id));
  const admins = adminIds.length ? await Admin.find({ _id: { $in: adminIds } }).select('username name').lean() : [];
  const names = new Map(admins.map((row) => [String(row._id), row.name || row.username || 'Administrator']));
  return {
    deletions: rows.map((row) => publicDeletion(row, names.get(String(row.requestedBy)) || 'Administrator')),
    page: currentPage,
    limit: pageSize,
    total,
    pages: Math.ceil(total / pageSize),
  };
}

async function listPendingDeletions() {
  const rows = await UgcAccountDeletion.find({ status: { $in: PENDING_DELETIONS } }).sort({ requestedAt: 1 }).limit(10).lean();
  return rows.map((row) => publicDeletion(row));
}

module.exports = {
  dashboardCounts,
  listAccounts,
  createDeletionPreview,
  confirmDeletion,
  advanceDeletion,
  dispatchPendingDeletions,
  listDeletionHistory,
  listPendingDeletions,
  deletionImpact,
};
