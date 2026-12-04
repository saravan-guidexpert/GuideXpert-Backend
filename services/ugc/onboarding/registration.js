'use strict';

const mongoose = require('mongoose');
const UgcCreator = require('../../../models/UgcCreator');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcAccountMetricSnapshot = require('../../../models/UgcAccountMetricSnapshot');
const UgcBudgetDay = require('../../../models/UgcBudgetDay');
const UgcContentAssociation = require('../../../models/UgcContentAssociation');
const UgcOperationalAuthorization = require('../../../models/UgcOperationalAuthorization');
const UgcSynchronization = require('../../../models/UgcSynchronization');
const UgcSyncPolicy = require('../../../models/UgcSyncPolicy');
const UgcHistoricalCollection = require('../../../models/UgcHistoricalCollection');
const { isMongoDuplicateKeyError } = require('../../../utils/mongoDuplicateKey');
const { describeCollectionAdmission } = require('./budget');
const { parseInstagramIdentity } = require('./identity');
const { failure, protectedTarget, refuseProtected, PROTECTED_AUTHORIZATION_ID, PROTECTED_POLICY_ID } = require('./protection');
const { PRIMARY_ACTOR } = require('../providers/instagram/adapter');

const PRIORITIES = new Set(['low', 'normal', 'high']);
const STAGES = new Set([
  'draft', 'pending_verification', 'verification_authorized', 'verifying', 'verified',
  'initial_collection_pending', 'active', 'paused', 'verification_failed', 'archived',
]);

function stageOf(account) {
  if (account.onboardingStage && STAGES.has(account.onboardingStage)) return account.onboardingStage;
  if (account.status === 'archived') return 'archived';
  if (account.identityStatus === 'verified' && account.platformAccountId) return 'active';
  return 'pending_verification';
}

function text(value, max) {
  if (value == null || value === '') return '';
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length > max || /[\r\n]/.test(trimmed)) return null;
  return trimmed;
}

function tagsOf(value) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > 8) return null;
  const tags = [];
  for (const item of value) {
    const tag = text(item, 24);
    if (tag == null || !tag || !/^[a-z0-9-]+$/.test(tag.toLowerCase())) return null;
    tags.push(tag.toLowerCase());
  }
  return [...new Set(tags)];
}

function metricValue(metric) {
  if (!metric || !Number.isFinite(metric.value)) return null;
  if (metric.availability === 'missing' || metric.availability === 'unsupported' || metric.availability === 'hidden') return null;
  return metric.value;
}

function present(account, creator, policy, facts = {}) {
  const storedFollowers = account.verification && Number.isFinite(account.verification.followerCount)
    ? account.verification.followerCount
    : null;
  const followers = facts.followers != null ? facts.followers : storedFollowers;
  const providerReportedPosts = facts.providerReportedPosts != null
    ? facts.providerReportedPosts
    : (account.verification && Number.isFinite(account.verification.mediaCount) ? account.verification.mediaCount : null);
  const pilotProtected = protectedTarget(account._id);
  return {
    id: String(account._id),
    creatorId: String(account.creatorId),
    displayName: (account.verification && account.verification.displayName) || (creator && creator.displayName) || '',
    username: account.handle || null,
    platform: account.platform,
    canonicalProfileUrl: account.canonicalProfileUrl,
    platformAccountId: account.platformAccountId || null,
    identityStatus: account.identityStatus,
    onboardingStage: stageOf(account),
    status: account.status,
    priority: account.priority || 'normal',
    tags: account.tags || [],
    managementNotes: account.managementNotes || '',
    profileImageRef: (account.verification && account.verification.profileImageRef) || '',
    followers,
    followersAvailable: followers != null,
    providerReportedPosts,
    providerReportedPostsAvailable: providerReportedPosts != null,
    collectedContent: Number.isInteger(facts.collectedContent) ? facts.collectedContent : 0,
    latestCollectionStatus: facts.latestCollectionStatus || (pilotProtected ? 'recurring_pilot' : 'not_started'),
    historicalCollection: facts.historicalCollection || null,
    automaticSynchronization: policy && policy.enabled === true ? (policy.paused ? 'paused' : 'enabled') : 'disabled',
    cadence: policy ? policy.cadence || null : null,
    lastSuccessfulSynchronization: facts.lastSuccessfulSynchronization || (policy ? policy.lastSucceededAt || null : null),
    nextEligibleSynchronization: facts.nextEligibleSynchronization || (policy ? policy.nextEligibleAt || null : null),
    eligibleForRecurring: account.identityStatus === 'verified' && Boolean(account.platformAccountId) && account.status === 'active',
    pilotProtected,
    providerRequests: 0,
  };
}

async function loadCreator(creatorId) {
  if (!mongoose.Types.ObjectId.isValid(String(creatorId))) return null;
  return UgcCreator.findById(creatorId).lean();
}

async function registerInfluencer(actorId, input = {}) {
  if (!actorId) return failure('unauthorized', 'An administrator is required.');
  const parsed = parseInstagramIdentity(input.identity);
  if (!parsed.ok) return parsed;
  const notes = text(input.notes, 2000);
  const displayName = text(input.displayName, 120);
  const tags = tagsOf(input.tags);
  if (notes == null || displayName == null || tags == null) return failure('invalid_request', 'The registration fields are not valid.');
  if (input.priority != null && !PRIORITIES.has(input.priority)) return failure('invalid_request', 'Priority is not valid.');
  const blocked = refuseProtected(parsed.identity.handle);
  if (blocked) return blocked;
  const maxInfluencers = Number(process.env.UGC_MAX_INFLUENCERS);
  if (Number.isFinite(maxInfluencers) && maxInfluencers > 0) {
    const activeCount = await UgcCreatorAccount.countDocuments({ platform: 'instagram', status: 'active' });
    if (activeCount >= maxInfluencers) {
      return failure('influencer_cap', `Controlled testing allows at most ${maxInfluencers} active Instagram influencers.`);
    }
  }

  let creator;
  if (input.creatorId) {
    creator = await loadCreator(input.creatorId);
    if (!creator || creator.status !== 'active') return failure('creator_archived', 'The selected creator is not available.');
  } else {
    creator = await UgcCreator.create({
      displayName: displayName || parsed.identity.handle,
      notes,
      status: 'active',
      createdBy: actorId,
      updatedBy: actorId,
    });
  }

  const existing = await UgcCreatorAccount.findOne({
    platform: 'instagram',
    normalizedAccountKey: parsed.identity.normalizedAccountKey,
  }).select('_id').lean();
  if (existing) return failure('duplicate_account', 'This Instagram account is already registered.');

  try {
    const account = await UgcCreatorAccount.create({
      creatorId: creator._id,
      platform: 'instagram',
      handle: parsed.identity.handle,
      canonicalProfileUrl: parsed.identity.canonicalProfileUrl,
      normalizedAccountKey: parsed.identity.normalizedAccountKey,
      identityStatus: 'pending_verification',
      status: 'active',
      priority: input.priority || 'normal',
      tags,
      managementNotes: notes,
      onboardingStage: 'pending_verification',
      createdBy: actorId,
      updatedBy: actorId,
      audit: [{ action: 'registered', actorId, at: new Date(), note: 'Registration did not contact the provider.' }],
    });
    return { ok: true, account: present(account.toObject(), creator, null), providerRequests: 0, persisted: true };
  } catch (err) {
    if (isMongoDuplicateKeyError(err)) return failure('duplicate_account', 'This Instagram account is already registered.');
    throw err;
  }
}

async function updateInfluencer(actorId, accountId, input = {}) {
  const blocked = refuseProtected(accountId);
  if (blocked) return blocked;
  if (!actorId || !mongoose.Types.ObjectId.isValid(String(accountId))) return failure('invalid_id', 'The influencer was not found.');
  const notes = input.notes === undefined ? undefined : text(input.notes, 2000);
  const displayName = input.displayName === undefined ? undefined : text(input.displayName, 120);
  const tags = input.tags === undefined ? undefined : tagsOf(input.tags);
  if (notes === null || displayName === null || tags === null) return failure('invalid_request', 'The management fields are not valid.');
  if (input.priority != null && !PRIORITIES.has(input.priority)) return failure('invalid_request', 'Priority is not valid.');
  const set = { updatedBy: actorId };
  if (notes !== undefined) set.managementNotes = notes;
  if (tags !== undefined) set.tags = tags;
  if (input.priority) set.priority = input.priority;
  const account = await UgcCreatorAccount.findOneAndUpdate(
    { _id: accountId, platform: 'instagram' },
    { $set: set, $push: { audit: { action: 'metadata_updated', actorId, at: new Date(), note: 'Internal metadata only.' } } },
    { new: true }
  ).lean();
  if (!account) return failure('not_found', 'The influencer was not found.');
  if (displayName && account.creatorId) {
    await UgcCreator.updateOne({ _id: account.creatorId, status: 'active' }, { $set: { displayName, updatedBy: actorId } });
  }
  const creator = await loadCreator(account.creatorId);
  const policy = await UgcSyncPolicy.findOne({ accountId: account._id }).lean();
  return { ok: true, account: present(account, creator, policy), providerRequests: 0 };
}

async function archiveInfluencer(actorId, accountId) {
  const blocked = refuseProtected(accountId);
  if (blocked) return blocked;
  if (!actorId || !mongoose.Types.ObjectId.isValid(String(accountId))) return failure('invalid_id', 'The influencer was not found.');
  const now = new Date();
  const account = await UgcCreatorAccount.findOneAndUpdate(
    { _id: accountId, platform: 'instagram' },
    {
      $set: {
        status: 'archived',
        onboardingStage: 'archived',
        archivedAt: now,
        archivedBy: actorId,
        updatedBy: actorId,
      },
      $push: { audit: { action: 'archived', actorId, at: now, note: 'Historical observations were retained.' } },
    },
    { new: true }
  ).lean();
  if (!account) return failure('not_found', 'The influencer was not found.');
  await UgcSyncPolicy.updateOne(
    { accountId: account._id },
    { $set: { enabled: false, paused: true, pauseReason: 'account_archived' } }
  );
  return { ok: true, account: present(account, await loadCreator(account.creatorId), null), providerRequests: 0 };
}

function sortValue(account, sort) {
  if (sort === 'priority') return { high: '0', normal: '1', low: '2' }[account.priority || 'normal'];
  if (sort === 'username') return account.username || account.handle || '';
  return '';
}

function collectionStatus(account, sync, collected) {
  if (protectedTarget(account._id)) return 'recurring_pilot';
  if (account.status === 'archived' || stageOf(account) === 'archived') return 'archived';
  if (account.identityStatus !== 'verified') return 'awaiting_verification';
  if (collected === 0 && stageOf(account) !== 'active') return 'pending_initial_collection';
  return sync && sync.status ? sync.status : 'not_started';
}

function matchesQuery(row, creator, query) {
  if (query.status && query.status !== 'all') {
    if (query.status === 'active' || query.status === 'archived') {
      if (row.status !== query.status) return false;
    } else if (stageOf(row) !== query.status) return false;
  }
  if (query.priority && row.priority !== query.priority && !(query.priority === 'normal' && !row.priority)) return false;
  if (query.verification === 'verified' && row.identityStatus !== 'verified') return false;
  if (query.verification === 'pending_verification' && row.identityStatus !== 'pending_verification') return false;
  if (query.verification === 'failed' && row.identityStatus !== 'verification_failed' && stageOf(row) !== 'verification_failed') return false;
  if (query.tag && !(row.tags || []).includes(String(query.tag).trim().toLowerCase())) return false;
  if (query.q) {
    const needle = String(query.q).trim().toLowerCase();
    const haystack = [row.handle, row.managementNotes, creator && creator.displayName, row.verification && row.verification.displayName]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    if (!haystack.includes(needle)) return false;
  }
  return true;
}

function summaryFor(rows) {
  return {
    registered: rows.length,
    verified: rows.filter((row) => row.identityStatus === 'verified' && row.status !== 'archived').length,
    monitored: rows.filter((row) => row.automaticSynchronization === 'enabled').length,
    pendingVerification: rows.filter((row) => row.identityStatus === 'pending_verification' && row.status !== 'archived').length,
    pendingInitialCollection: rows.filter((row) => row.latestCollectionStatus === 'pending_initial_collection').length,
  };
}

async function collectionAdmission(now) {
  const dayKey = now.toISOString().slice(0, 10);
  const [day, policy, authorization] = await Promise.all([
    UgcBudgetDay.findOne({ dayKey, provider: PRIMARY_ACTOR }).select('limitUsd reservedUsd settledUsd').lean(),
    UgcSyncPolicy.findById(PROTECTED_POLICY_ID).select('enabled paused nextEligibleAt').lean(),
    UgcOperationalAuthorization.findById(PROTECTED_AUTHORIZATION_ID).select('status remainingProfile remainingContent').lean(),
  ]);
  const pilotScheduled = Boolean(policy && policy.enabled === true && policy.paused !== true && policy.nextEligibleAt
    && authorization && authorization.status === 'active'
    && Number(authorization.remainingProfile) > 0 && Number(authorization.remainingContent) > 0);
  return describeCollectionAdmission({
    now,
    limitUsd: day && Number.isFinite(day.limitUsd) ? day.limitUsd : undefined,
    settledUsd: day ? day.settledUsd : 0,
    reservedUsd: day ? day.reservedUsd : 0,
    pilotScheduled,
    pilotNextEligibleAt: policy ? policy.nextEligibleAt : null,
  });
}

function historicalSummary(row) {
  if (!row || typeof row.status !== 'string') return null;
  const stored = Number.isInteger(row.stored) ? row.stored : 0;
  const reported = Number.isInteger(row.reported) ? row.reported : null;
  const message = typeof row.message === 'string' ? row.message.slice(0, 160) : '';
  return {
    status: row.status,
    stored,
    reported,
    message,
    updatedAt: row.updatedAt || null,
  };
}

async function listInfluencers(query = {}) {
  const page = query.page == null ? 1 : Number(query.page);
  const limit = query.limit == null ? 20 : Number(query.limit);
  if (!Number.isInteger(page) || page < 1 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    return failure('invalid_request', 'The page is not valid.');
  }
  if (query.status && query.status !== 'all' && !STAGES.has(query.status) && !['active', 'archived'].includes(query.status)) {
    return failure('invalid_request', 'That status filter is not supported.');
  }
  if (query.priority && !PRIORITIES.has(query.priority)) return failure('invalid_request', 'That priority filter is not supported.');
  if (query.verification && !['verified', 'pending_verification', 'failed'].includes(query.verification)) {
    return failure('invalid_request', 'That verification filter is not supported.');
  }
  if (query.synchronization && !['enabled', 'paused', 'disabled', 'pending_initial_collection'].includes(query.synchronization)) {
    return failure('invalid_request', 'That synchronization filter is not supported.');
  }
  if (query.platform && !['instagram', 'youtube'].includes(query.platform)) return failure('invalid_request', 'That platform filter is not supported.');
  if (query.tag && text(query.tag, 24) == null) return failure('invalid_request', 'That tag filter is not supported.');
  if (query.q && text(query.q, 80) == null) return failure('invalid_request', 'Search is not valid.');
  const now = new Date();
  const accounts = await UgcCreatorAccount.find({ platform: 'instagram' }).limit(500).lean();
  const ids = accounts.map((row) => row._id);
  const [creators, policies, snapshots, collectedRows, syncs, historicalRows, admission] = await Promise.all([
    UgcCreator.find({ _id: { $in: accounts.map((row) => row.creatorId) } }).lean(),
    UgcSyncPolicy.find({ accountId: { $in: ids } }).lean(),
    ids.length ? UgcAccountMetricSnapshot.aggregate([
      { $match: { accountId: { $in: ids } } },
      { $sort: { observedAt: -1 } },
      { $group: { _id: '$accountId', followerCount: { $first: '$followerCount' }, contentCount: { $first: '$contentCount' }, observedAt: { $first: '$observedAt' } } },
    ]) : [],
    ids.length ? UgcContentAssociation.aggregate([
      { $match: { accountId: { $in: ids } } },
      { $group: { _id: '$accountId', count: { $sum: 1 } } },
    ]) : [],
    ids.length ? UgcSynchronization.aggregate([
      { $match: { accountId: { $in: ids } } },
      { $sort: { updatedAt: -1 } },
      { $group: { _id: '$accountId', status: { $first: '$status' }, completedAt: { $first: '$completedAt' } } },
    ]) : [],
    ids.length ? UgcHistoricalCollection.aggregate([
      { $match: { accountId: { $in: ids } } },
      { $sort: { updatedAt: -1 } },
      { $group: {
        _id: '$accountId',
        status: { $first: '$status' },
        reported: { $first: '$providerReportedPosts' },
        stored: { $first: '$progress.retrievedUnique' },
        message: { $first: '$error.message' },
        updatedAt: { $first: '$updatedAt' },
      } },
    ]) : [],
    collectionAdmission(now),
  ]);
  const creatorById = new Map(creators.map((row) => [String(row._id), row]));
  const policyByAccount = new Map(policies.map((row) => [String(row.accountId), row]));
  const snapshotByAccount = new Map(snapshots.map((row) => [String(row._id), row]));
  const collectedByAccount = new Map(collectedRows.map((row) => [String(row._id), row.count]));
  const syncByAccount = new Map(syncs.map((row) => [String(row._id), row]));
  const historicalByAccount = new Map(historicalRows.map((row) => [String(row._id), row]));
  const presented = accounts.map((row) => {
    const snapshot = snapshotByAccount.get(String(row._id));
    const sync = syncByAccount.get(String(row._id));
    const collected = collectedByAccount.get(String(row._id)) || 0;
    const policy = policyByAccount.get(String(row._id));
    const succeeded = [policy && policy.lastSucceededAt, sync && sync.status === 'completed' ? sync.completedAt : null]
      .filter(Boolean)
      .sort((left, right) => new Date(right) - new Date(left))[0] || null;
    return present(row, creatorById.get(String(row.creatorId)), policy, {
      followers: snapshot ? metricValue(snapshot.followerCount) : null,
      providerReportedPosts: snapshot ? metricValue(snapshot.contentCount) : null,
      collectedContent: collected,
      latestCollectionStatus: collectionStatus(row, sync, collected),
      historicalCollection: historicalSummary(historicalByAccount.get(String(row._id))),
      lastSuccessfulSynchronization: succeeded,
      nextEligibleSynchronization: policy && policy.nextEligibleAt
        ? policy.nextEligibleAt
        : (!protectedTarget(row._id) && collected === 0 && row.identityStatus === 'verified' ? admission.nextEligibleAt : null),
    });
  });
  const summary = summaryFor(presented);
  const platformRestriction = query.platform === 'youtube'
    ? 'YouTube onboarding stays restricted until the operational compliance requirements are satisfied.'
    : null;
  const filtered = platformRestriction ? [] : presented.filter((row) => {
    const account = accounts.find((item) => String(item._id) === row.id);
    const creator = creatorById.get(row.creatorId);
    if (!matchesQuery(account, creator, query)) return false;
    if (query.synchronization && row.automaticSynchronization !== query.synchronization && row.latestCollectionStatus !== query.synchronization) return false;
    return true;
  });
  const updatedAt = new Map(accounts.map((row) => [String(row._id), row.updatedAt || 0]));
  const sort = ['priority', 'username', 'updated'].includes(query.sort) ? query.sort : 'updated';
  filtered.sort((left, right) => {
    if (sort === 'updated') return new Date(updatedAt.get(right.id) || 0) - new Date(updatedAt.get(left.id) || 0);
    return sortValue(left, sort).localeCompare(sortValue(right, sort)) || String(left.id).localeCompare(String(right.id));
  });
  return {
    ok: true,
    influencers: filtered.slice((page - 1) * limit, page * limit),
    page,
    limit,
    total: filtered.length,
    summary,
    collectionAdmission: admission,
    platformRestriction,
    providerRequests: 0,
  };
}

async function readOnboardingStatus(accountId) {
  const blocked = refuseProtected(accountId);
  if (blocked) return blocked;
  if (!mongoose.Types.ObjectId.isValid(String(accountId))) return failure('invalid_id', 'The influencer was not found.');
  const account = await UgcCreatorAccount.findById(accountId).lean();
  if (!account || account.platform !== 'instagram') return failure('not_found', 'The influencer was not found.');
  const [creator, policy, authorizations, synchronization, snapshots, historicalJob] = await Promise.all([
    loadCreator(account.creatorId),
    UgcSyncPolicy.findOne({ accountId: account._id }).lean(),
    UgcOperationalAuthorization.find({ accountId: account._id }).sort({ createdAt: -1 }).lean(),
    UgcSynchronization.findOne({ accountId: account._id }).sort({ updatedAt: -1 }).select('status scope intent startedAt completedAt error').lean(),
    UgcAccountMetricSnapshot.countDocuments({ accountId: account._id }),
    require('../../../models/UgcHistoricalCollection').findOne({ accountId: account._id }).sort({ createdAt: -1 }).lean(),
  ]);
  const verification = authorizations.find((row) => String(row.authorizationKey || '').startsWith('verify-')) || null;
  const collection = authorizations.find((row) => String(row.authorizationKey || '').startsWith('collect-')) || null;
  const recurring = authorizations.find((row) => row.scope === 'recurring' && row.status === 'active') || null;
  const blockers = [];
  if (stageOf(account) === 'pending_verification' || stageOf(account) === 'verification_authorized') blockers.push('Identity is not verified.');
  if (stageOf(account) === 'verification_failed') blockers.push('Verification failed. No automatic retry was started.');
  if (!collection && account.identityStatus === 'verified') blockers.push('Initial collection has no authorization.');
  if (snapshots === 0) blockers.push('No baseline observation is stored.');
  if (!recurring) blockers.push('Recurring collection is not authorized.');
  if (account.status === 'archived' || policy && policy.paused) blockers.push('New scheduled collections are stopped.');
  return {
    ok: true,
    providerRequests: 0,
    account: present(account, creator, policy),
    verificationAuthorization: verification ? { status: verification.status, persisted: true, expiresAt: verification.expiresAt } : { status: 'missing', persisted: false },
    collectionAuthorization: collection ? { status: collection.status, persisted: true, expiresAt: collection.expiresAt } : { status: 'missing', persisted: false },
    operation: synchronization ? { status: synchronization.status, scope: synchronization.scope, completedAt: synchronization.completedAt, error: synchronization.error || null } : { status: 'not_started' },
    identity: {
      verified: account.identityStatus === 'verified' && Boolean(account.platformAccountId),
      platformAccountId: account.platformAccountId || null,
      username: account.handle || null,
    },
    baselineAvailable: account.onboardingStage === 'active' && snapshots > 0,
    initialCollectionMode: account.initialCollectionMode || 'latest_five',
    historical: historicalJob ? require('../historical/present').present(historicalJob) : null,
    recurringAuthorization: recurring ? { status: recurring.status, expiresAt: recurring.expiresAt } : { status: 'missing' },
    blockers,
  };
}

module.exports = {
  stageOf,
  present,
  registerInfluencer,
  updateInfluencer,
  archiveInfluencer,
  listInfluencers,
  readOnboardingStatus,
};
