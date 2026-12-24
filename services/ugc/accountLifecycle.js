'use strict';

const crypto = require('crypto');
const mongoose = require('mongoose');
const UgcCreator = require('../../models/UgcCreator');
const UgcCreatorAccount = require('../../models/UgcCreatorAccount');
const UgcContent = require('../../models/UgcContent');
const UgcContentAssociation = require('../../models/UgcContentAssociation');
const UgcContentThumbnail = require('../../models/UgcContentThumbnail');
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
const UgcHistoricalUpgradeGrant = require('../../models/UgcHistoricalUpgradeGrant');
const UgcClassificationSpendEntry = require('../../models/UgcClassificationSpendEntry');
const UgcDataDeletionRequest = require('../../models/UgcDataDeletionRequest');
const UgcAccountDeletionPreview = require('../../models/UgcAccountDeletionPreview');
const UgcAccountDeletion = require('../../models/UgcAccountDeletion');
const Admin = require('../../models/Admin');
const { UgcError } = require('./errors');
const { closeUnsubmittedReservation } = require('./execution/budget');
const { youtubeSchedule } = require('./creatorService');

const QUERY_MS = 10000;
const PAGE_LIMIT = 100;
const PREVIEW_LIFETIME_MS = 15 * 60 * 1000;
const LEASE_MS = 45 * 1000;
const DELETION_RETRY_BASE_MS = 5 * 60 * 1000;
const DELETION_RETRY_MAX_MS = 60 * 60 * 1000;
const BATCH_SIZE = 50;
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
      deletionStatus: null,
      $or: [{ status: 'archived' }, { creatorId: { $in: archivedCreators } }],
    }).maxTimeMS(QUERY_MS),
    UgcAccountDeletion.countDocuments({ status: { $in: PENDING_DELETIONS } }).maxTimeMS(QUERY_MS),
    UgcAccountDeletion.countDocuments({ status: 'completed' }).maxTimeMS(QUERY_MS),
  ]);
  return { activeAccounts, archivedAccounts, pendingDeletions, permanentlyDeleted };
}

/** The same automatic-sync state the Creators and Tracking screens show. */
function synchronizationState(account, policy) {
  if (account.platform === 'youtube') return youtubeSchedule(account, policy);
  if (policy) return policy.enabled && !policy.paused ? 'enabled' : policy.enabled && policy.paused ? 'paused' : 'disabled';
  return account.autoOnboarding?.autoSyncEnabled === false ? 'disabled' : 'not configured';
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
    // The filter applies the same rule as the column, which for YouTube is not just the stored policy.
    const [all, allPolicies] = await Promise.all([
      UgcCreatorAccount.find({ deletionStatus: null })
        .select('platform onboardingStage youtubeCollection.autoSyncEnabled autoOnboarding.autoSyncEnabled').maxTimeMS(QUERY_MS).lean(),
      UgcSyncPolicy.find({}).select('accountId enabled paused cadence preferenceSource').maxTimeMS(QUERY_MS).lean(),
    ]);
    const policyFor = new Map(allPolicies.map((policy) => [String(policy.accountId), policy]));
    const wanted = query.sync === 'enabled' || query.sync === 'paused' ? query.sync : 'off';
    clauses.push({ _id: { $in: all.filter((account) => {
      const state = synchronizationState(account, policyFor.get(String(account._id)));
      return wanted === 'off' ? state !== 'enabled' && state !== 'paused' : state === wanted;
    }).map((account) => account._id) } });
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
    accountIds.length ? UgcSyncPolicy.find({ accountId: { $in: accountIds } }).select('accountId enabled paused cadence preferenceSource').lean() : [],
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
    const syncStatus = synchronizationState(account, policy);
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
    { $project: { contentId: 1 } },
    { $unionWith: { coll: 'ugc_content_metric_snapshots', pipeline: [{ $match: { accountId } }, { $project: { contentId: 1 } }] } },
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
    blockers: job.blockers || {},
    manualReviewRequired: job.manualReviewRequired === true,
  };
}

async function confirmDeletion(input = {}) {
  const accountId = parseId(input.accountId, 'Account id');
  if (typeof input.confirmationKey !== 'string' || input.confirmationKey.length < 32 || input.confirmationKey.length > 128) {
    fail('invalid_confirmation', 'The deletion confirmation is invalid.');
  }
  const confirmationDigest = crypto.createHash('sha256').update(input.confirmationKey).digest('hex');
  const replay = (job) => {
    if (String(job.accountId) !== String(accountId) || String(job.requestedBy) !== String(input.actorId)) {
      fail('invalid_confirmation', 'This confirmation belongs to a different account or administrator.', 409);
    }
    return { deletion: publicDeletion(job), idempotent: true };
  };
  const protectedAccount = require('./onboarding/protection').refuseProtected(accountId);
  if (protectedAccount) fail(protectedAccount.code, protectedAccount.message, 409);
  const previous = await UgcAccountDeletion.findOne({ confirmationDigest }).lean();
  if (previous) return replay(previous);
  const preview = await UgcAccountDeletionPreview.findOne({
    tokenDigest: confirmationDigest, accountId, previewedBy: input.actorId,
  }).lean();
  if (!preview || preview.expiresAt <= new Date()) fail('stale_confirmation', 'This deletion preview expired or belongs to another administrator. Review the impact again.', 409);
  let impact;
  try {
    impact = await deletionImpact(accountId);
  } catch (error) {
    const concurrent = await UgcAccountDeletion.findOne({ confirmationDigest }).lean();
    if (concurrent) return replay(concurrent);
    throw error;
  }
  if (String(impact.creator._id) !== String(preview.creatorId)
    || impact.account.platform !== preview.platform || impact.previewHash !== preview.previewHash) {
    fail('stale_confirmation', 'The account or its data changed after this preview. Review the impact again.', 409);
  }
  return inTransaction(Date.now() + 5000, async (session) => {
    const existing = await UgcAccountDeletion.findOne({ confirmationDigest }).session(session).lean();
    if (existing) return replay(existing);
    const now = new Date();
    const consumed = await UgcAccountDeletionPreview.deleteOne({
      _id: preview._id, previewedBy: input.actorId, expiresAt: { $gt: now },
    }, { session });
    if (!consumed.deletedCount) fail('stale_confirmation', 'This deletion preview expired. Review the impact again.', 409);
    const jobId = new mongoose.Types.ObjectId();
    const locked = await UgcCreatorAccount.updateOne(
      { _id: accountId, deletionStatus: null, updatedAt: impact.account.updatedAt || null },
      {
        $set: {
          status: 'archived',
          archivedAt: impact.account.archivedAt || now,
          archivedBy: impact.account.archivedBy || input.actorId,
          onboardingStage: 'archived',
          deletionStatus: 'requested',
          deletionRef: jobId,
          'autoOnboarding.enabled': false,
          updatedBy: input.actorId,
        },
      },
      { session },
    );
    if (!locked.matchedCount) fail('stale_confirmation', 'The account changed before deletion could be queued. Review the impact again.', 409);
    const [job] = await UgcAccountDeletion.create([{
      _id: jobId,
      previewId: preview._id,
      confirmationDigest,
      accountId,
      creatorId: impact.creator._id,
      platform: impact.account.platform,
      scope: 'account',
      status: 'requested',
      requestedBy: input.actorId,
      requestedAt: now,
      counts: impact.counts,
      phase: 'prepare',
    }], { session });
    return { deletion: publicDeletion(job), idempotent: false };
  });
}

async function orphanWorkCounts(accountId, deadline) {
  const rows = await UgcContentAssociation.aggregate([
    { $match: { accountId } },
    { $project: { contentId: 1 } },
    { $unionWith: { coll: 'ugc_content_metric_snapshots', pipeline: [{ $match: { accountId } }, { $project: { contentId: 1 } }] } },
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
      pipeline: [{ $match: {
        $expr: { $eq: ['$contentId', '$$content'] },
        $or: [
          { status: 'submission_unknown' },
          { status: 'processing', $or: [{ submissionStarted: true }, { ambiguous: true }, { leaseExpiresAt: null }, { leaseExpiresAt: { $gt: new Date() } }] },
        ],
      } }, { $group: { _id: null, count: { $sum: 1 }, ambiguous: { $sum: { $cond: [{ $eq: ['$status', 'submission_unknown'] }, 1, 0] } } } }],
      as: 'activeAttempts',
    } },
    { $lookup: {
      from: 'ugc_media_recoveries',
      let: { content: '$_id' },
      pipeline: [{ $match: { $expr: { $eq: ['$contentId', '$$content'] }, state: 'run_submitted' } }, { $group: { _id: null, count: { $sum: 1 }, ambiguous: { $sum: { $cond: [{ $and: [{ $eq: [{ $ifNull: ['$runId', null] }, null] }, { $lte: ['$lastAt', new Date(Date.now() - 15 * 60 * 1000)] }] }, 1, 0] } } } }],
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
      ambiguousClassifications: { $sum: { $ifNull: [{ $arrayElemAt: ['$activeAttempts.ambiguous', 0] }, 0] } },
      ambiguousMediaRecoveries: { $sum: { $ifNull: [{ $arrayElemAt: ['$activeRecoveries.ambiguous', 0] }, 0] } },
      activeRecoveries: { $sum: { $ifNull: [{ $arrayElemAt: ['$activeRecoveries.count', 0] }, 0] } },
      activeHandoffs: { $sum: { $ifNull: [{ $arrayElemAt: ['$activeHandoffs.count', 0] }, 0] } },
    } },
  ]).option({ timeoutMS: transactionTimeout(deadline) });
  return rows[0] || { orphanCount: 0, activeAttempts: 0, activeRecoveries: 0, activeHandoffs: 0, ambiguousClassifications: 0, ambiguousMediaRecoveries: 0 };
}

function transactionTimeout(deadline) {
  const timeoutMS = Math.floor(deadline - Date.now());
  if (timeoutMS < 40) throw Object.assign(new Error('Deletion invocation budget exhausted.'), { code: 'deletion_deadline' });
  return timeoutMS;
}

async function inTransaction(deadline, work) {
  const session = await UgcAccountDeletion.db.startSession();
  try {
    return await session.withTransaction(() => work(session), {
      timeoutMS: transactionTimeout(deadline),
      readPreference: 'primary',
      writeConcern: { w: 'majority' },
    });
  } finally {
    await session.endSession();
  }
}

const ACCOUNT_RECORDS = [
  ['accountMetricSnapshots', UgcAccountMetricSnapshot],
  ['historicalCollections', UgcHistoricalCollection],
  ['ingestions', UgcIngestion],
  ['synchronizations', UgcSynchronization],
  ['operationRequests', UgcOperationRequest],
  ['syncPolicies', UgcSyncPolicy],
  ['operationalAuthorizations', UgcOperationalAuthorization],
  ['retryAuthorizations', UgcRetryAuthorization],
  ['syncAuthorizations', UgcSyncAuthorization],
  ['previews', UgcAccountDeletionPreview],
];

const PERMANENT_FAILURES = new Set([
  'transactions_required',
  'integrity_check_failed',
  'tombstone_integrity_failed',
  'account_tombstone_missing',
  'account_lock_conflict',
  'invalid_deletion_phase',
]);

function eligibleJob(now) {
  return {
    scope: 'account',
    confirmationDigest: /^[a-f0-9]{64}$/,
    previewId: { $type: 'objectId' },
    requestedBy: { $type: 'objectId' },
    status: { $in: PENDING_DELETIONS },
    $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $lte: new Date() } }],
    manualReviewRequired: { $ne: true },
    $and: [{ $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: now } }] }],
  };
}

async function checkpoint(job, changes, session) {
  const { increment, ...fields } = changes;
  const result = await UgcAccountDeletion.updateOne(
    { _id: job._id, leaseToken: job.leaseToken, leaseExpiresAt: { $gt: new Date() } },
    { $set: fields, ...(increment ? { $inc: increment } : {}) },
    { session, timeoutMS: session ? undefined : 300 },
  );
  if (!result.matchedCount) throw Object.assign(new Error('Deletion lease lost.'), { code: 'deletion_lease_lost' });
  Object.assign(job, fields);
}

async function block(job, code, now, blockers = null) {
  const failure = PERMANENT_FAILURES.has(code);
  const needsReview = code === 'provider_reconciliation_required' || code === 'classification_reconciliation_required' || code === 'media_reconciliation_required';
  const retryCount = Math.max(0, job.retryCount || 0);
  const delay = Math.min(DELETION_RETRY_BASE_MS * (2 ** Math.min(retryCount, 4)), DELETION_RETRY_MAX_MS);
  await checkpoint(job, {
    status: failure ? 'failed' : 'blocked',
    failureCode: code,
    blockers,
    manualReviewRequired: needsReview,
    nextAttemptAt: failure || needsReview ? null : new Date(now.getTime() + delay),
    ...(failure || needsReview ? {} : { increment: { retryCount: 1 } }),
  });
}

async function cancelAndMeasureWork(job, now, deadline) {
  const filter = { accountId: job.accountId };
  const expiredClaim = { $or: [{ claimExpiresAt: null }, { claimExpiresAt: { $lte: now } }] };
  const expiredLease = { $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $lte: now } }] };
  const query = () => ({ timeoutMS: transactionTimeout(deadline) });
  const stop = { completedAt: now, 'error.code': 'account_deletion_requested' };
  const queued = {
    ...filter, ...expiredLease, status: 'queued', providerRunId: null, submittedAt: null,
    ambiguousAt: null, startedAt: null, attemptCount: 0, settlementPending: { $ne: true },
  };
  // Submission claims compare against queued state, so this update and the intent transition cannot both win.
  await inTransaction(deadline, async (session) => {
    const executions = await UgcProviderExecution.find(queued).limit(10).session(session).lean();
    for (const execution of executions) {
      const changed = await UgcProviderExecution.updateOne(
        { ...queued, _id: execution._id },
        { $set: { ...stop, status: 'cancelled', actualUsd: 0, chargeState: 'known', budgetStatus: 'settled' } },
        { session },
      );
      if (changed.matchedCount) await closeUnsubmittedReservation(execution, session);
    }
    if (executions.length) await checkpoint(job, { phase: job.phase }, session);
  });
  await UgcSynchronization.updateMany(
    { ...filter, ...expiredClaim, status: 'pending', executionIds: { $size: 0 } },
    { $set: { ...stop, status: 'cancelled', claimToken: null } }, query(),
  );
  await UgcHistoricalCollection.updateMany(
    { ...filter, ...expiredLease, status: { $in: ACTIVE_HISTORICAL }, currentChunk: null },
    { $set: { status: 'cancelled', completedAt: now, stopReason: 'account_deletion_requested', nextRunAt: null, leaseToken: null } },
    query(),
  );
  await UgcHistoricalCollection.updateMany(
    { ...filter, status: { $in: ACTIVE_HISTORICAL }, currentChunk: { $ne: null }, cancelRequestedAt: null },
    { $set: { cancelRequestedAt: now, cancelRequestedBy: job.requestedBy } }, query(),
  );
  await UgcIngestion.updateMany(
    { ...filter, ...expiredClaim, status: { $in: ['pending', 'processing'] } },
    { $set: { ...stop, status: 'skipped', claimToken: null } }, query(),
  );
  const providers = await UgcProviderExecution.countDocuments({
    ...filter,
    $or: [{ status: { $in: ACTIVE_PROVIDER } }, { settlementPending: true }],
  }, query());
  if (!providers) {
    // The provider ledger is independent of synchronization and ingestion status. Once all provider
    // operations have settled, do not wait for an abandoned local claim to fetch data that will be removed.
    await UgcSynchronization.updateMany(
      { ...filter, ...expiredClaim, status: { $in: ACTIVE_SYNC } },
      { $set: { ...stop, status: 'failed', claimToken: null } }, query(),
    );
    await UgcHistoricalCollection.updateMany(
      { ...filter, ...expiredLease, status: { $in: ACTIVE_HISTORICAL } },
      { $set: { status: 'cancelled', completedAt: now, stopReason: 'account_deletion_requested', nextRunAt: null, leaseToken: null } },
      query(),
    );
  }
  const [collections, ingestions, synchronizations, orphanWork, providerReconciliation] = await Promise.all([
    UgcHistoricalCollection.countDocuments({ ...filter, status: { $in: ACTIVE_HISTORICAL } }, query()),
    UgcIngestion.countDocuments({ ...filter, status: { $in: ['pending', 'processing'] } }, query()),
    UgcSynchronization.countDocuments({ ...filter, status: { $in: ACTIVE_SYNC } }, query()),
    orphanWorkCounts(job.accountId, deadline),
    UgcProviderExecution.countDocuments({ ...filter, status: { $in: ['ambiguous_submission', 'timed_out'] }, settlementPending: { $ne: true } }, query()),
  ]);
  return {
    providers: providers - providerReconciliation, providerReconciliation, collections, ingestions, synchronizations,
    classifications: orphanWork.activeAttempts - orphanWork.ambiguousClassifications,
    classificationReconciliation: orphanWork.ambiguousClassifications,
    mediaRecovery: orphanWork.activeRecoveries - orphanWork.ambiguousMediaRecoveries,
    mediaReconciliation: orphanWork.ambiguousMediaRecoveries,
    mediaHandoffs: orphanWork.activeHandoffs,
  };
}

async function removeProviderRecords(job, session) {
  const filter = { accountId: job.accountId, deletionFinancialRef: null };
  const rows = await UgcProviderExecution.find(filter).sort({ _id: 1 }).limit(BATCH_SIZE).session(session).lean();
  const increment = {};
  for (const execution of rows) {
    const unsettled = execution.budgetStatus === 'unsettled' || execution.budgetStatus === 'reserved';
    if (unsettled) {
      const changed = await UgcProviderExecution.updateOne(
        { _id: execution._id, ...filter },
        {
          $set: { deletionFinancialRef: job._id, idempotencyKey: `deleted:${execution._id}` },
          $unset: { request: 1, result: 1, error: 1 },
        },
        { session },
      );
      increment['removedCounts.providerExecutionPayloads'] = (increment['removedCounts.providerExecutionPayloads'] || 0) + changed.modifiedCount;
    } else {
      const removed = await UgcProviderExecution.deleteOne({ _id: execution._id, ...filter }, { session });
      increment['removedCounts.providerExecutions'] = (increment['removedCounts.providerExecutions'] || 0) + removed.deletedCount;
    }
  }
  return { count: rows.length, increment };
}

async function removeAccountRecords(job, deadline) {
  return inTransaction(deadline, async (session) => {
    const { count, increment } = await removeProviderRecords(job, session);
    for (const [field, Model] of count ? [] : ACCOUNT_RECORDS) {
      transactionTimeout(deadline);
      const filter = { accountId: job.accountId };
      const rows = await Model.find(filter).sort({ _id: 1 }).select('_id').limit(BATCH_SIZE).session(session).lean();
      if (!rows.length) continue;
      const result = await Model.deleteMany({ ...filter, _id: { $in: rows.map((row) => row._id) } }, { session });
      if (result.deletedCount) increment[`removedCounts.${field}`] = result.deletedCount;
      if (rows.length === BATCH_SIZE) break;
    }
    await checkpoint(job, Object.keys(increment).length ? { increment } : { phase: 'content_associations' }, session);
  });
}

function contentRemovalError(code) {
  return Object.assign(new Error('Content deletion is waiting for safe removal.'), { code });
}

async function removeContent(job, contentId, deadline, now) {
  return inTransaction(deadline, async (session) => {
    const item = await UgcContent.findOneAndUpdate(
      { _id: contentId, $or: [{ deletionLockRef: null }, { deletionLockRef: job._id }] },
      { $set: { deletionLockRef: job._id }, $inc: { associationRevision: 1 } },
      { session, new: true },
    ).select('_id platform platformContentId').lean();
    if (!item && await UgcContent.exists({ _id: contentId }).session(session)) throw contentRemovalError('content_deletion_lock_busy');
    const other = { contentId, accountId: { $ne: job.accountId } };
    const shared = await UgcContentAssociation.exists(other).session(session)
      || await UgcContentMetricSnapshot.exists(other).session(session);
    const scoped = { contentId, accountId: job.accountId };
    const metricRows = await UgcContentMetricSnapshot.find(scoped).limit(BATCH_SIZE).select('_id').session(session).lean();
    const metrics = await UgcContentMetricSnapshot.deleteMany({ ...scoped, _id: { $in: metricRows.map((row) => row._id) } }, { session });
    const increment = { 'removedCounts.contentMetricSnapshots': metrics.deletedCount };
    const moreMetrics = metricRows.length === BATCH_SIZE;
    if (!moreMetrics) {
      const associations = await UgcContentAssociation.deleteMany(scoped, { session });
      increment['removedCounts.contentAssociations'] = associations.deletedCount;
      if (!shared) {
        const activeAttempt = await UgcClassificationAttempt.exists({
          contentId, $or: [
            { status: 'submission_unknown' },
            { status: 'processing', $or: [{ submissionStarted: true }, { ambiguous: true }, { leaseExpiresAt: null }, { leaseExpiresAt: { $gt: now } }] },
          ],
        }).session(session);
        const activeRecovery = await UgcMediaRecovery.exists({ contentId, state: 'run_submitted' }).session(session);
        const mediaFilter = item ? { $or: [{ contentId }, {
          contentId: null, platform: item.platform, platformContentId: item.platformContentId,
        }] } : { contentId };
        const activeHandoff = await UgcMediaHandoff.exists({ ...mediaFilter, status: 'claimed', claimExpiresAt: { $gt: now } }).session(session);
        const activeUpgrade = await UgcHistoricalUpgradeGrant.exists({
          contentId, status: 'running', claimExpiresAt: { $gt: now },
        }).session(session);
        if (activeAttempt || activeRecovery || activeHandoff || activeUpgrade) {
          throw Object.assign(contentRemovalError('work_in_flight'), { blockers: {
            classifications: Number(Boolean(activeAttempt)), mediaRecovery: Number(Boolean(activeRecovery)),
            mediaHandoffs: Number(Boolean(activeHandoff)), multimediaUpgrades: Number(Boolean(activeUpgrade)),
          } });
        }
        for (const [field, Model] of [
          ['orphanClassifications', UgcContentClassification],
          ['orphanClassificationAttempts', UgcClassificationAttempt],
          ['mediaHandoffs', UgcMediaHandoff],
          ['historicalUpgradeGrants', UgcHistoricalUpgradeGrant],
        ]) {
          const removed = await Model.deleteMany(Model === UgcMediaHandoff ? mediaFilter : { contentId }, { session });
          increment[`removedCounts.${field}`] = removed.deletedCount;
        }
        await UgcContentThumbnail.deleteOne({ _id: contentId }, { session });
        const redactedPostId = `deleted:${contentId}`;
        await UgcMediaRecovery.updateOne(
          { contentId }, { $set: { platformContentId: redactedPostId }, $unset: { datasetId: 1, urlsExpireAt: 1 } },
          { session },
        );
        await UgcClassificationSpendEntry.updateMany(
          { contentId }, { $set: { platformContentId: redactedPostId } }, { session },
        );
        if (item) {
          const removed = await UgcContent.deleteOne({ _id: contentId, deletionLockRef: job._id }, { session });
          increment['removedCounts.orphanContent'] = removed.deletedCount;
        }
      }
    }
    if (item && (shared || moreMetrics)) {
      await UgcContent.updateOne({ _id: contentId, deletionLockRef: job._id }, { $unset: { deletionLockRef: 1 } }, { session });
    }
    await checkpoint(job, { increment }, session);
  });
}

async function finishDeletion(job, now, deadline) {
  return inTransaction(deadline, async (session) => {
    for (const Model of [UgcContentAssociation, UgcContentMetricSnapshot, ...ACCOUNT_RECORDS.map(([, model]) => model)]) {
      if (await Model.exists({ accountId: job.accountId }).session(session)) throw contentRemovalError('integrity_check_failed');
    }
    const tombstoneKey = `deleted:${job.accountId}`;
    if (await UgcProviderExecution.exists({ accountId: job.accountId, deletionFinancialRef: null }).session(session)) {
      throw contentRemovalError('integrity_check_failed');
    }
    const result = await UgcCreatorAccount.updateOne(
      { _id: job.accountId, deletionRef: job._id, creatorId: job.creatorId, platform: job.platform },
      {
        $set: {
          status: 'archived',
          deletionStatus: 'completed',
          archivedAt: now,
          onboardingStage: 'archived',
          platformAccountId: null,
          handle: null,
          normalizedAccountKey: tombstoneKey,
          canonicalProfileUrl: `https://deleted.invalid/${job.accountId}`,
          identityStatus: 'pending_verification',
          syncStatus: 'never_synced',
        },
        $unset: {
          archiveLifecycle: 1, autoOnboarding: 1, youtubeCollection: 1, verification: 1, managementNotes: 1,
          youtubeProfileObservedAt: 1, youtubeMetadataRedactedAt: 1, youtubeChannelFingerprint: 1,
          tags: 1, lastSyncedAt: 1, initialCollectionMode: 1, priority: 1, audit: 1, workRevision: 1,
        },
      },
      { session },
    );
    if (!result.matchedCount) throw contentRemovalError('tombstone_integrity_failed');
    await checkpoint(job, { status: 'completed', completedAt: now, phase: 'completed', blockers: null }, session);
  });
}

async function advanceDeletion(idText, options = {}) {
  const id = parseId(idText, 'Deletion reference');
  const now = options.now ? new Date(options.now) : new Date();
  const deadline = options.deadline ?? Date.now() + 3000;
  const leaseToken = crypto.randomUUID();
  const job = await UgcAccountDeletion.findOneAndUpdate(
    { _id: id, ...eligibleJob(now) },
    {
      $set: {
        status: 'processing', leaseToken, lastDispatchedAt: now,
        leaseExpiresAt: new Date(Date.now() + LEASE_MS), failureCode: null, nextAttemptAt: null, manualReviewRequired: false,
      },
    },
    { new: true, timeoutMS: transactionTimeout(deadline) },
  ).lean();
  if (!job) return refreshJob(id);

  try {
    const account = await UgcCreatorAccount.findById(job.accountId)
      .select('deletionRef deletionStatus creatorId platform')
      .setOptions({ timeoutMS: transactionTimeout(deadline) }).lean();
    if (!account) throw contentRemovalError('account_tombstone_missing');
    if (String(account.deletionRef) !== String(job._id) || String(account.creatorId) !== String(job.creatorId)
      || account.platform !== job.platform || !account.deletionStatus) {
      throw contentRemovalError('account_lock_conflict');
    }

    if (['prepare', 'cancel_work', 'settle_work'].includes(job.phase)) {
      await UgcSyncPolicy.updateOne(
        { accountId: job.accountId }, { $set: { enabled: false, paused: true, nextEligibleAt: null } },
        { timeoutMS: transactionTimeout(deadline) },
      );
      const blockers = await cancelAndMeasureWork(job, now, deadline);
      if (Object.values(blockers).some(Boolean)) {
        await checkpoint(job, { phase: 'settle_work' });
        // Local envelopes depend on the provider operation. An ambiguous provider outcome should
        // request reconciliation rather than retrying those envelopes indefinitely.
        const reconciling = blockers.providers || blockers.classifications || blockers.mediaRecovery || blockers.mediaHandoffs;
        let reason = 'work_in_flight';
        if (!reconciling) {
          if (blockers.providerReconciliation) reason = 'provider_reconciliation_required';
          else if (blockers.classificationReconciliation) reason = 'classification_reconciliation_required';
          else if (blockers.mediaReconciliation) reason = 'media_reconciliation_required';
        }
        await block(job, reason, now, blockers);
      } else {
        await checkpoint(job, { phase: 'account_records', blockers: null, retryCount: 0 });
      }
    } else if (job.phase === 'account_records') {
      await removeAccountRecords(job, deadline);
    } else if (job.phase === 'content_associations') {
      const filter = { accountId: job.accountId };
      const query = () => ({ timeoutMS: transactionTimeout(deadline) });
      const [associations, observations] = await Promise.all([
        UgcContentAssociation.find(filter, 'contentId', query()).limit(10).lean(),
        UgcContentMetricSnapshot.find(filter, 'contentId', query()).limit(10).lean(),
      ]);
      const candidates = new Map([...associations, ...observations].map(({ contentId }) => [String(contentId), contentId]));
      if (!candidates.size) await checkpoint(job, { phase: 'final_checks' });
      for (const contentId of candidates.values()) {
        if (deadline - Date.now() < 150) break;
        await removeContent(job, contentId, deadline, now);
      }
    } else if (job.phase === 'final_checks') {
      await finishDeletion(job, now, deadline);
    } else {
      throw contentRemovalError('invalid_deletion_phase');
    }
  } catch (err) {
    const timedOut = err.code === 'deletion_deadline' || err.code === 50 || err.name === 'MongoOperationTimeoutError';
    if (!timedOut && err.code !== 'deletion_lease_lost') {
      const transactionsRequired = err.codeName === 'IllegalOperation' || err.code === 20 || /transaction numbers are only allowed/i.test(err.message || '');
      const code = transactionsRequired ? 'transactions_required'
        : (PERMANENT_FAILURES.has(err.code) || ['content_deletion_lock_busy', 'work_in_flight'].includes(err.code) ? err.code : 'processing_failed');
      await block(job, code, now, err.blockers);
    }
  } finally {
    await UgcAccountDeletion.updateOne(
      { _id: job._id, leaseToken },
      { $set: { leaseToken: null, leaseExpiresAt: null } },
      { timeoutMS: 300 },
    );
  }
  return refreshJob(id);
}

async function resumeDeletion(idText) {
  const id = parseId(idText, 'Deletion reference');
  const scheduled = await UgcAccountDeletion.findOneAndUpdate(
    {
      _id: id,
      scope: 'account',
      status: { $in: ['blocked', 'failed'] },
      confirmationDigest: /^[a-f0-9]{64}$/,
      previewId: { $type: 'objectId' },
      requestedBy: { $type: 'objectId' },
      $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $lte: new Date() } }],
    },
    { $set: {
      status: 'processing', failureCode: null, blockers: null, manualReviewRequired: false,
      nextAttemptAt: null, leaseToken: null, leaseExpiresAt: null, retryCount: 0,
    } },
    { new: true, timeoutMS: 1000 },
  ).lean();
  if (scheduled) return publicDeletion(scheduled);
  const current = await refreshJob(id);
  if (['requested', 'processing', 'preparing', 'completed'].includes(current.status)) return current;
  fail('resume_unavailable', 'This job cannot be resumed while it is being evaluated.', 409);
}

async function refreshJob(id) {
  const current = await UgcAccountDeletion.findById(id).setOptions({ timeoutMS: 300 }).lean();
  if (!current) fail('not_found', 'Deletion request not found.', 404);
  return publicDeletion(current);
}

async function dispatchPendingDeletions(input = {}) {
  const now = input.now ? new Date(input.now) : new Date();
  const deadline = input.deadline ?? Date.now() + 3000;
  const results = [];
  if (deadline - Date.now() < 100) return { ok: true, processed: 0, code: 'invocation_budget', results };
  const limit = Math.max(1, Math.min(Number.isInteger(input.limit) ? input.limit : 1, 3));
  const eligible = await UgcAccountDeletion.find(eligibleJob(now))
    .sort({ lastDispatchedAt: 1, requestedAt: 1, _id: 1 })
    .limit(limit).select('_id').setOptions({ timeoutMS: transactionTimeout(deadline) }).lean();
  for (const row of eligible) {
    if (deadline - Date.now() < 100) break;
    try {
      const deletion = await advanceDeletion(String(row._id), { now, deadline });
      results.push({ id: deletion.id, status: deletion.status, phase: deletion.phase, failureCode: deletion.failureCode });
    } catch (error) {
      results.push({ id: String(row._id), status: 'error', code: typeof error.code === 'string' ? error.code : 'deletion_dispatch_failed' });
    }
  }
  return { ok: results.every((result) => result.status !== 'error'), processed: results.length, results };
}

// Existing provider runs can outlive a synchronization or verification row. Poll only work belonging
// to an authorized deletion that was just examined, without starting new runs or fetching a dataset.
async function reconcileDeletionProviders(id, engine, options = {}) {
  const job = await UgcAccountDeletion.findOne({ _id: id, scope: 'account', status: 'blocked' })
    .select('accountId blockers').setOptions({ timeoutMS: 250 }).lean();
  if (!job) return;
  if (job.blockers?.providers > 0 && typeof engine?.pollDue === 'function' && typeof engine?.recoverInterrupted === 'function') {
    await engine.recoverInterrupted({ accountId: job.accountId, limit: 1 });
    await engine.pollDue({ accountId: job.accountId, limit: 1, workerId: 'ugc-deletion-reconcile' });
    return;
  }
  if (!job.blockers?.mediaRecovery || (!options.allowLiveProvider && !options.adapter)) return;
  const candidates = await UgcContentAssociation.aggregate([
    { $match: { accountId: job.accountId } },
    { $project: { contentId: 1 } },
    { $unionWith: { coll: 'ugc_content_metric_snapshots', pipeline: [
      { $match: { accountId: job.accountId } }, { $project: { contentId: 1 } },
    ] } },
    { $lookup: { from: 'ugc_media_recoveries', localField: 'contentId', foreignField: 'contentId', as: 'recovery' } },
    { $unwind: '$recovery' },
    { $match: { 'recovery.state': 'run_submitted', 'recovery.runId': { $type: 'string' } } },
    { $limit: 4 },
  ]).option({ timeoutMS: 250 });
  for (const row of candidates) {
    const { contentHasEligibleAccount } = require('./contentWorkGate');
    if (await contentHasEligibleAccount(row.contentId)) continue;
    const { reconcileDeletedContentRecovery } = require('./media/recovery');
    await reconcileDeletedContentRecovery(row.recovery, options);
    break;
  }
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
  resumeDeletion,
  dispatchPendingDeletions,
  reconcileDeletionProviders,
  listDeletionHistory,
  listPendingDeletions,
  deletionImpact,
};
