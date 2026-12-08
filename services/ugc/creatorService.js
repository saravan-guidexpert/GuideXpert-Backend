'use strict';

const mongoose = require('mongoose');
const UgcCreator = require('../../models/UgcCreator');
const UgcCreatorAccount = require('../../models/UgcCreatorAccount');
const UgcAccountMetricSnapshot = require('../../models/UgcAccountMetricSnapshot');
const UgcSyncPolicy = require('../../models/UgcSyncPolicy');
const { isMongoDuplicateKeyError } = require('../../utils/mongoDuplicateKey');
const { UgcError } = require('./errors');
const { parseProfileUrl } = require('./profileUrl');
const { resolveCapabilities } = require('./policy/capabilities');
const { isExpired } = require('./policy/retention');

const CREATOR_FIELDS = ['displayName', 'organizationName', 'notes'];
const ACCOUNT_FIELDS = ['profileUrl'];
const LIST_QUERY = new Set(['q', 'status', 'platform', 'page', 'limit', 'directory']);
const ACCOUNT_LIST_QUERY = new Set(['page', 'limit']);
const QUERY_MS = 5000;
const ACCOUNT_EMBED_LIMIT = 20;

function assertObject(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new UgcError('invalid_request', 400, 'Request body must be an object.');
  }
}

function assertAllowlist(body, allowed) {
  assertObject(body);
  const unknown = Object.keys(body).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new UgcError('unknown_field', 400, 'The request contains a field that cannot be written.');
  }
}

function readText(value, { required, max, label, allowBlank }) {
  if (value === undefined) {
    if (required) throw new UgcError('invalid_request', 400, `${label} is required.`);
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new UgcError('invalid_request', 400, `${label} must be text.`);
  }
  const trimmed = value.trim();
  if (!trimmed && required) throw new UgcError('invalid_request', 400, `${label} is required.`);
  if (!trimmed && !allowBlank && value !== undefined) return '';
  if (trimmed.length > max) throw new UgcError('invalid_request', 400, `${label} is too long.`);
  if (/[\r\n]/.test(trimmed)) throw new UgcError('invalid_request', 400, `${label} must be a single line.`);
  return trimmed;
}

function readNotes(value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new UgcError('invalid_request', 400, 'Notes must be text.');
  const trimmed = value.trim();
  if (trimmed.length > 2000) throw new UgcError('invalid_request', 400, 'Notes are too long.');
  return trimmed;
}

function parseObjectId(value, label) {
  if (typeof value !== 'string' || !mongoose.Types.ObjectId.isValid(value)) {
    throw new UgcError('invalid_id', 400, `${label} is not valid.`);
  }
  const id = new mongoose.Types.ObjectId(value);
  if (String(id) !== value) throw new UgcError('invalid_id', 400, `${label} is not valid.`);
  return id;
}

function readPage(value) {
  if (value === undefined) return 1;
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) {
    throw new UgcError('invalid_request', 400, 'Page is not valid.');
  }
  return Number(value);
}

function readLimit(value) {
  if (value === undefined) return 20;
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) {
    throw new UgcError('invalid_request', 400, 'Page size is not valid.');
  }
  const limit = Number(value);
  if (limit > 100) throw new UgcError('invalid_request', 400, 'Page size cannot exceed 100.');
  return limit;
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function accountReadContext(accounts) {
  const ids = accounts.map((account) => account._id).filter(Boolean);
  if (!ids.length) return { retrieval: new Map(), policies: new Map() };
  const rows = await UgcAccountMetricSnapshot.aggregate([
    { $match: { accountId: { $in: ids }, platform: 'youtube' } },
    { $sort: { observedAt: -1 } },
    { $group: { _id: '$accountId', observedAt: { $first: '$observedAt' } } },
  ]).option({ maxTimeMS: QUERY_MS });
  const youtubeIds = accounts.filter((account) => account.platform === 'youtube').map((account) => account._id);
  const policies = youtubeIds.length ? await UgcSyncPolicy.find({ accountId: { $in: youtubeIds } })
    .select('accountId preferenceSource enabled paused cadence').maxTimeMS(QUERY_MS).lean() : [];
  return {
    retrieval: new Map(rows.map((row) => [String(row._id), row.observedAt])),
    policies: new Map(policies.map((row) => [String(row.accountId), row])),
  };
}

function youtubeSchedule(account, policy) {
  const explicit = policy?.preferenceSource === 'administrator';
  if (policy?.paused || (!explicit && account.onboardingStage === 'paused')) return 'paused';
  const enabled = explicit ? policy.enabled
    : policy?.cadence !== 'manual_only' && account.youtubeCollection?.autoSyncEnabled !== false
      && account.autoOnboarding?.autoSyncEnabled !== false;
  return enabled ? 'enabled' : 'disabled';
}

function presentAccount(account, creatorStatus, context = {}) {
  const view = {
    id: String(account._id),
    creatorId: String(account.creatorId),
    platform: account.platform,
    platformAccountId: account.platformAccountId || null,
    handle: account.handle || null,
    canonicalProfileUrl: account.canonicalProfileUrl,
    status: account.status,
    identityStatus: account.identityStatus,
    syncStatus: account.syncStatus,
    lastSyncedAt: account.lastSyncedAt || null,
    availableForSync: false,
    ...(account.platform === 'youtube' ? {
      automaticSynchronization: youtubeSchedule(account, context.policies?.get(String(account._id))),
    } : {}),
    ...(account.platform === 'youtube' && account.youtubeCollection ? {
      youtubeCollection: {
        status: account.youtubeCollection.status || null,
        code: account.youtubeCollection.code || null,
        completedAt: account.youtubeCollection.completedAt || null,
        nextAt: account.youtubeCollection.nextAt || null,
      },
    } : {}),
    effectivelyActive: creatorStatus === 'active' && account.status === 'active',
    archivedAt: account.archivedAt || null,
    createdAt: account.createdAt,
    updatedAt: account.updatedAt,
    providerIdentity: 'current',
  };
  if (account.platform !== 'youtube' || account.identityStatus !== 'verified') return view;
  const retrievedAt = context.retrieval && context.retrieval.get(String(account._id));
  if (!isExpired(retrievedAt, new Date(), 'metadata', resolveCapabilities({}))) return view;
  return {
    ...view,
    platformAccountId: null,
    handle: null,
    canonicalProfileUrl: null,
    providerIdentity: retrievedAt ? 'expired' : 'withheld_undated',
  };
}

function presentCreator(creator, accounts, accountCount, retrievalByAccount) {
  const visible = accounts.slice(0, ACCOUNT_EMBED_LIMIT).map((account) => presentAccount(account, creator.status, retrievalByAccount));
  return {
    id: String(creator._id),
    displayName: creator.displayName,
    organizationName: creator.organizationName || '',
    notes: creator.notes || '',
    status: creator.status,
    archivedAt: creator.archivedAt || null,
    archivedBy: creator.archivedBy ? String(creator.archivedBy) : null,
    createdBy: String(creator.createdBy),
    updatedBy: String(creator.updatedBy),
    createdAt: creator.createdAt,
    updatedAt: creator.updatedAt,
    accountCount: accountCount == null ? visible.length : accountCount,
    accounts: visible,
  };
}

async function accountsFor(creatorIds) {
  if (creatorIds.length === 0) return new Map();
  const rows = await UgcCreatorAccount.find({ creatorId: { $in: creatorIds }, deletionStatus: null })
    .sort({ platform: 1, _id: 1 })
    .maxTimeMS(QUERY_MS)
    .lean();
  const grouped = new Map();
  for (const row of rows) {
    const key = String(row.creatorId);
    const list = grouped.get(key) || [];
    list.push(row);
    grouped.set(key, list);
  }
  return grouped;
}

async function requireCreator(creatorId) {
  const creator = await UgcCreator.findById(creatorId).maxTimeMS(QUERY_MS).lean();
  if (!creator) throw new UgcError('not_found', 404, 'Creator not found.');
  return creator;
}

async function requireOwnedAccount(creatorId, accountId) {
  const account = await UgcCreatorAccount.findOne({ _id: accountId, creatorId }).maxTimeMS(QUERY_MS).lean();
  if (!account) throw new UgcError('account_not_found', 404, 'Account not found for this creator.');
  return account;
}

function duplicateAccountError() {
  return new UgcError('duplicate_account', 409, 'This platform account is already linked to a creator.');
}

function creatorFields(body, { creating }) {
  assertAllowlist(body, CREATOR_FIELDS);
  const displayName = readText(body.displayName, {
    required: creating || Object.prototype.hasOwnProperty.call(body, 'displayName'),
    max: 120,
    label: 'Display name',
  });
  const organizationName = readText(body.organizationName, {
    required: false,
    max: 160,
    label: 'Organization',
    allowBlank: true,
  });
  const notes = readNotes(body.notes);
  const update = {};
  if (displayName !== undefined) update.displayName = displayName;
  if (organizationName !== undefined) update.organizationName = organizationName;
  if (notes !== undefined) update.notes = notes;
  if (creating && !update.displayName) {
    throw new UgcError('invalid_request', 400, 'Display name is required.');
  }
  return update;
}

async function createCreator(adminId, body) {
  const fields = creatorFields(body || {}, { creating: true });
  const creator = await UgcCreator.create({
    ...fields,
    organizationName: fields.organizationName || '',
    notes: fields.notes || '',
    status: 'active',
    createdBy: adminId,
    updatedBy: adminId,
  });
  return presentCreator(creator.toObject(), [], 0);
}

function listQuery(query) {
  assertObject(query);
  const unknown = Object.keys(query).filter((key) => !LIST_QUERY.has(key));
  if (unknown.length > 0) throw new UgcError('invalid_request', 400, 'That filter is not supported.');
  const page = readPage(query.page);
  const limit = readLimit(query.limit);
  if ((page - 1) * limit > 10000) throw new UgcError('invalid_request', 400, 'Page is too far into the results.');
  let status = 'active';
  if (query.status !== undefined) {
    if (!['active', 'archived', 'all'].includes(query.status)) {
      throw new UgcError('invalid_request', 400, 'Status filter is not supported.');
    }
    status = query.status;
  }
  let platform;
  if (query.platform !== undefined) {
    if (!['instagram', 'youtube'].includes(query.platform)) {
      throw new UgcError('invalid_request', 400, 'Platform filter is not supported.');
    }
    platform = query.platform;
  }
  let q;
  if (query.q !== undefined) {
    if (typeof query.q !== 'string') throw new UgcError('invalid_request', 400, 'Search must be text.');
    q = query.q.trim();
    if (q.length > 80) throw new UgcError('invalid_request', 400, 'Search is too long.');
  }
  return { page, limit, status, platform, q, directory: query.directory === 'true' };
}

async function listCreators(query) {
  const parsed = listQuery(query || {});
  const filter = { $and: [] };
  const accountFilter = { deletionStatus: null, ...(parsed.platform ? { platform: parsed.platform } : {}) };
  const [operational, deleted, scoped] = await Promise.all([
    UgcCreatorAccount.distinct('creatorId', { deletionStatus: null }).maxTimeMS(QUERY_MS),
    UgcCreatorAccount.distinct('creatorId', { deletionStatus: { $ne: null } }).maxTimeMS(QUERY_MS),
    parsed.directory || parsed.platform ? UgcCreatorAccount.distinct('creatorId', {
      ...accountFilter,
      ...(parsed.directory && parsed.status !== 'all' ? { status: parsed.status } : {}),
    }).maxTimeMS(QUERY_MS) : [],
  ]);
  const hasOperational = new Set(operational.map(String));
  const deletedOnly = deleted.filter((id) => !hasOperational.has(String(id)));
  filter.$and.push({ _id: { $nin: deletedOnly } });
  if (parsed.directory) {
    const accountless = parsed.platform ? [] : [{ _id: { $nin: [...operational, ...deleted] } }];
    const matches = [{ _id: { $in: scoped } }, ...accountless];
    if (parsed.status === 'active') filter.status = 'active';
    if (parsed.status === 'archived') {
      const archivedParents = parsed.platform
        ? await UgcCreatorAccount.distinct('creatorId', accountFilter).maxTimeMS(QUERY_MS)
        : operational;
      matches.splice(1, matches.length - 1, { status: 'archived', _id: { $in: archivedParents } },
        ...accountless.map((clause) => ({ ...clause, status: 'archived' })));
    }
    filter.$and.push({ $or: matches });
  } else {
    if (parsed.status !== 'all') filter.status = parsed.status;
    if (parsed.platform) filter.$and.push({ _id: { $in: scoped } });
  }
  if (parsed.q) {
    const pattern = escapeRegex(parsed.q);
    const handleNeedle = parsed.q.replace(/^@+/, '').trim();
    const handleFilter = { ...accountFilter, handle: { $regex: escapeRegex(handleNeedle), $options: 'i' } };
    const handleCreatorIds = handleNeedle
      ? await UgcCreatorAccount.distinct('creatorId', handleFilter).maxTimeMS(QUERY_MS)
      : [];
    filter.$or = [
      { displayName: { $regex: pattern, $options: 'i' } },
      { organizationName: { $regex: pattern, $options: 'i' } },
      ...(handleCreatorIds.length ? [{ _id: { $in: handleCreatorIds } }] : []),
    ];
  }
  const skip = (parsed.page - 1) * parsed.limit;
  const [total, creators] = await Promise.all([
    UgcCreator.countDocuments(filter).maxTimeMS(QUERY_MS),
    UgcCreator.find(filter)
      .sort({ displayName: 1, _id: 1 })
      .skip(skip)
      .limit(parsed.limit)
      .maxTimeMS(QUERY_MS)
      .lean(),
  ]);
  const grouped = await accountsFor(creators.map((creator) => creator._id));
  const retrieval = await accountReadContext([...grouped.values()].flat());
  return {
    creators: creators.map((creator) => {
      const allAccounts = grouped.get(String(creator._id)) || [];
      const accounts = parsed.directory ? allAccounts.filter((account) =>
        (!parsed.platform || account.platform === parsed.platform)
        && (parsed.status === 'all' || (creator.status === 'archived' ? 'archived' : account.status) === parsed.status)) : allAccounts;
      return presentCreator(creator, accounts, accounts.length, retrieval);
    }),
    page: parsed.page,
    limit: parsed.limit,
    total,
  };
}

async function getCreator(creatorId) {
  const id = parseObjectId(creatorId, 'Creator id');
  const creator = await requireCreator(id);
  const grouped = await accountsFor([creator._id]);
  const accounts = grouped.get(String(creator._id)) || [];
  return presentCreator(creator, accounts, accounts.length, await accountReadContext(accounts));
}

async function updateCreator(adminId, creatorId, body) {
  const id = parseObjectId(creatorId, 'Creator id');
  const fields = creatorFields(body || {}, { creating: false });
  if (Object.keys(fields).length === 0) {
    throw new UgcError('invalid_request', 400, 'No editable fields were provided.');
  }
  const creator = await UgcCreator.findOneAndUpdate(
    { _id: id },
    { $set: { ...fields, updatedBy: adminId } },
    { new: true, runValidators: true }
  ).maxTimeMS(QUERY_MS).lean();
  if (!creator) throw new UgcError('not_found', 404, 'Creator not found.');
  const grouped = await accountsFor([creator._id]);
  const accounts = grouped.get(String(creator._id)) || [];
  return presentCreator(creator, accounts, accounts.length, await accountReadContext(accounts));
}

async function setCreatorStatus(adminId, creatorId, status) {
  const id = parseObjectId(creatorId, 'Creator id');
  const existing = await requireCreator(id);
  if (existing.status === status) {
    const grouped = await accountsFor([existing._id]);
    const accounts = grouped.get(String(existing._id)) || [];
    return { creator: presentCreator(existing, accounts, accounts.length, await accountReadContext(accounts)), unchanged: true };
  }
  const update = status === 'archived'
    ? { status, archivedAt: new Date(), archivedBy: adminId, updatedBy: adminId }
    : { status, archivedAt: null, archivedBy: null, updatedBy: adminId };
  const creator = await UgcCreator.findOneAndUpdate(
    { _id: id, status: existing.status },
    { $set: update },
    { new: true }
  ).maxTimeMS(QUERY_MS).lean();
  const current = creator || existing;
  const grouped = await accountsFor([current._id]);
  const accounts = grouped.get(String(current._id)) || [];
  return { creator: presentCreator(current, accounts, accounts.length, await accountReadContext(accounts)), unchanged: !creator };
}

async function listAccounts(creatorId, query) {
  assertObject(query || {});
  const unknown = Object.keys(query || {}).filter((key) => !ACCOUNT_LIST_QUERY.has(key));
  if (unknown.length > 0) throw new UgcError('invalid_request', 400, 'That filter is not supported.');
  const id = parseObjectId(creatorId, 'Creator id');
  const creator = await requireCreator(id);
  const page = readPage(query.page);
  const limit = readLimit(query.limit);
  if ((page - 1) * limit > 10000) throw new UgcError('invalid_request', 400, 'Page is too far into the results.');
  const filter = { creatorId: id, deletionStatus: null };
  const skip = (page - 1) * limit;
  const [total, accounts] = await Promise.all([
    UgcCreatorAccount.countDocuments(filter).maxTimeMS(QUERY_MS),
    UgcCreatorAccount.find(filter)
      .sort({ platform: 1, _id: 1 })
      .skip(skip)
      .limit(limit)
      .maxTimeMS(QUERY_MS)
      .lean(),
  ]);
  const retrieval = await accountReadContext(accounts);
  return {
    accounts: accounts.map((account) => presentAccount(account, creator.status, retrieval)),
    page,
    limit,
    total,
  };
}

async function createAccount(adminId, creatorId, body) {
  assertAllowlist(body || {}, [...ACCOUNT_FIELDS, 'youtubeAutoSync', 'deferYouTubeVerification']);
  if (typeof body.profileUrl !== 'string') {
    throw new UgcError('invalid_request', 400, 'Profile URL must be text.');
  }
  const id = parseObjectId(creatorId, 'Creator id');
  const creator = await requireCreator(id);
  if (creator.status !== 'active') {
    throw new UgcError('creator_archived', 409, 'Archived creators cannot accept platform accounts.');
  }
  const identity = parseProfileUrl(body.profileUrl);
  if (body.youtubeAutoSync !== undefined && (identity.platform !== 'youtube' || typeof body.youtubeAutoSync !== 'boolean')) {
    throw new UgcError('invalid_request', 400, 'YouTube automatic synchronization must be a boolean on a YouTube account.');
  }
  if (body.deferYouTubeVerification !== undefined && (identity.platform !== 'youtube' || typeof body.deferYouTubeVerification !== 'boolean')) {
    throw new UgcError('invalid_request', 400, 'Deferred verification is available for YouTube channels only.');
  }
  try {
    const account = await UgcCreatorAccount.create({
      creatorId: id,
      platform: identity.platform,
      platformAccountId: null,
      handle: identity.handle,
      canonicalProfileUrl: identity.canonicalProfileUrl,
      normalizedAccountKey: identity.normalizedAccountKey,
      status: 'active',
      identityStatus: 'pending_verification',
      ...(identity.platform === 'youtube' ? { youtubeCollection: {
        ...(body.youtubeAutoSync !== undefined ? { autoSyncEnabled: body.youtubeAutoSync } : {}),
        ...(body.deferYouTubeVerification === true ? { verificationRequested: false } : {}),
      } } : {}),
      syncStatus: 'never_synced',
      lastSyncedAt: null,
      createdBy: adminId,
      updatedBy: adminId,
    });
    return presentAccount(account.toObject(), creator.status);
  } catch (err) {
    if (isMongoDuplicateKeyError(err)) {
      if (body.deferYouTubeVerification === true) {
        const pending = await UgcCreatorAccount.findOne({
          creatorId: id, platform: 'youtube', normalizedAccountKey: identity.normalizedAccountKey,
          status: 'active', deletionStatus: null, identityStatus: 'pending_verification',
        }).lean();
        if (pending) return presentAccount(pending, creator.status);
      }
      throw duplicateAccountError();
    }
    throw err;
  }
}

async function updateAccount(adminId, creatorId, accountId, body) {
  assertAllowlist(body || {}, ACCOUNT_FIELDS);
  if (typeof body.profileUrl !== 'string') {
    throw new UgcError('invalid_request', 400, 'Profile URL must be text.');
  }
  const creatorObjectId = parseObjectId(creatorId, 'Creator id');
  const accountObjectId = parseObjectId(accountId, 'Account id');
  const creator = await requireCreator(creatorObjectId);
  const existing = await requireOwnedAccount(creatorObjectId, accountObjectId);
  if (existing.status !== 'active') {
    throw new UgcError('account_archived', 409, 'Restore the account before editing it.');
  }
  if (existing.identityStatus !== 'pending_verification') {
    throw new UgcError('identity_locked', 409, 'A verified platform identity cannot be edited here.');
  }
  const identity = parseProfileUrl(body.profileUrl);
  try {
    const account = await UgcCreatorAccount.findOneAndUpdate(
      { _id: accountObjectId, creatorId: creatorObjectId, status: 'active', identityStatus: 'pending_verification', deletionStatus: null },
      {
        $set: {
          platform: identity.platform,
          handle: identity.handle,
          canonicalProfileUrl: identity.canonicalProfileUrl,
          normalizedAccountKey: identity.normalizedAccountKey,
          platformAccountId: null,
          updatedBy: adminId,
        },
      },
      { new: true, runValidators: true }
    ).maxTimeMS(QUERY_MS).lean();
    if (!account) throw new UgcError('account_not_found', 404, 'Account not found for this creator.');
    return presentAccount(account, creator.status);
  } catch (err) {
    if (isMongoDuplicateKeyError(err)) throw duplicateAccountError();
    throw err;
  }
}

async function setAccountStatus(adminId, creatorId, accountId, status) {
  const creatorObjectId = parseObjectId(creatorId, 'Creator id');
  const accountObjectId = parseObjectId(accountId, 'Account id');
  const creator = await requireCreator(creatorObjectId);
  const existing = await requireOwnedAccount(creatorObjectId, accountObjectId);
  if (existing.deletionStatus) {
    throw new UgcError('account_deletion_locked', 409, 'An account in deletion history cannot be changed or restored.');
  }
  if (existing.status === status) {
    const retrieval = await accountReadContext([existing]);
    return { account: presentAccount(existing, creator.status, retrieval), unchanged: true };
  }
  const now = new Date();
  const syncPolicy = await UgcSyncPolicy.findOne({ accountId: accountObjectId }).lean();
  const archiveLifecycle = status === 'archived' ? {
    onboardingStage: existing.onboardingStage || null,
    syncEnabled: syncPolicy ? syncPolicy.enabled === true : null,
    syncPaused: syncPolicy ? syncPolicy.paused === true : null,
    syncNextEligibleAt: syncPolicy?.nextEligibleAt || null,
    capturedAt: now,
  } : existing.archiveLifecycle;
  const update = status === 'archived'
    ? {
      status,
      archivedAt: now,
      archivedBy: adminId,
      updatedBy: adminId,
      onboardingStage: 'archived',
      archiveLifecycle,
    }
    : {
      status,
      archivedAt: null,
      archivedBy: null,
      updatedBy: adminId,
      onboardingStage: archiveLifecycle?.onboardingStage || (existing.identityStatus === 'verified' ? 'active' : 'pending_verification'),
    };
  const account = await UgcCreatorAccount.findOneAndUpdate(
    { _id: accountObjectId, creatorId: creatorObjectId, status: existing.status, deletionStatus: null },
    {
      $set: update,
      ...(status === 'active' ? { $unset: { archiveLifecycle: 1 } } : {}),
      $push: {
        audit: {
          $each: [{
            action: status === 'archived' ? 'account_archived' : 'account_restored',
            actorId: adminId,
            at: now,
            note: status === 'archived' ? 'Account removed from active operations.' : 'Account restored to active operations.',
          }],
          $slice: -50,
        },
      },
    },
    { new: true }
  ).maxTimeMS(QUERY_MS).lean();
  if (!account) {
    const latest = await requireOwnedAccount(creatorObjectId, accountObjectId);
    if (latest.deletionStatus) throw new UgcError('account_deletion_locked', 409, 'An account in deletion history cannot be changed or restored.');
    return { account: presentAccount(latest, creator.status, await accountReadContext([latest])), unchanged: true };
  }
  const current = account;
  if (account && status === 'archived') {
    await UgcSyncPolicy.updateOne({ accountId: accountObjectId }, { $set: { paused: true, nextEligibleAt: null } });
    const { cancelHistoricalCollection } = require('./historical/service');
    await cancelHistoricalCollection(adminId, accountObjectId);
  } else if (account && status === 'active' && archiveLifecycle && syncPolicy) {
    const enabled = archiveLifecycle.syncEnabled === true;
    await UgcSyncPolicy.updateOne({ accountId: accountObjectId }, { $set: {
      enabled,
      paused: (enabled || existing.platform === 'youtube') && archiveLifecycle.syncPaused === true,
      nextEligibleAt: enabled && archiveLifecycle.syncPaused !== true
        ? (archiveLifecycle.syncNextEligibleAt || now)
        : null,
    } });
  }
  return {
    account: presentAccount(current, creator.status, await accountReadContext([current])),
    unchanged: !account,
  };
}

module.exports = {
  youtubeSchedule,
  createCreator,
  listCreators,
  getCreator,
  updateCreator,
  archiveCreator: (adminId, creatorId) => setCreatorStatus(adminId, creatorId, 'archived'),
  restoreCreator: (adminId, creatorId) => setCreatorStatus(adminId, creatorId, 'active'),
  listAccounts,
  createAccount,
  updateAccount,
  archiveAccount: (adminId, creatorId, accountId) => setAccountStatus(adminId, creatorId, accountId, 'archived'),
  restoreAccount: (adminId, creatorId, accountId) => setAccountStatus(adminId, creatorId, accountId, 'active'),
};
