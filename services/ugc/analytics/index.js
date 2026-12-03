'use strict';

const mongoose = require('mongoose');
const UgcCreator = require('../../../models/UgcCreator');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcContent = require('../../../models/UgcContent');
const UgcContentAssociation = require('../../../models/UgcContentAssociation');
const UgcContentMetricSnapshot = require('../../../models/UgcContentMetricSnapshot');
const UgcAccountMetricSnapshot = require('../../../models/UgcAccountMetricSnapshot');
const { CONTRACT_VERSION, MAX_PAGE_SIZE, MAX_SAMPLE, DEFAULT_TIMEZONE, engagement, viewEngagement } = require('./metrics');
const { validTimeZone } = require('./time');
const { HISTORY_PER_CONTENT, loadBundle } = require('./load');
const { buildReport, contentCard, contentListing, engagementReport } = require('./present');
const { resolveCapabilities, publicPolicy } = require('../policy/capabilities');
const { isExpired } = require('../policy/retention');
const { restrictLibraryItem, restrictYouTubeIdentity, restrictYouTubeReport } = require('../policy/enforce');

function failure(code, message) {
  return { ok: false, code, message };
}

function dateOrNull(value, name, errors) {
  if (value == null) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) errors.push(name);
  return date;
}

const MAX_RANGE_MS = 10 * 366 * 24 * 60 * 60 * 1000;

function positiveInteger(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) {
    const number = Number(value);
    if (Number.isSafeInteger(number)) return number;
  }
  return null;
}

function normalizeQuery(input) {
  const errors = [];
  const source = input || {};
  const page = source.page == null || source.page === '' ? 1 : positiveInteger(source.page);
  const pageSize = source.pageSize == null || source.pageSize === '' ? 10 : positiveInteger(source.pageSize);
  const sort = source.sort || 'likes';
  const ownership = source.ownership || 'associated';
  const timezone = source.timezone || DEFAULT_TIMEZONE;
  if (!Number.isInteger(page) || page < 1) errors.push('page');
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) errors.push('pageSize');
  if (!['likes', 'comments', 'views', 'publishedAt'].includes(sort)) errors.push('sort');
  if (!['owned', 'associated', 'collaborator'].includes(ownership)) errors.push('ownership');
  if (!validTimeZone(timezone)) errors.push('timezone');
  if (source.platform && !['instagram', 'youtube'].includes(source.platform)) errors.push('platform');
  if (source.format && !['image', 'carousel', 'video', 'reel', 'unknown'].includes(source.format)) errors.push('format');
  const publishedFrom = dateOrNull(source.publishedFrom, 'publishedFrom', errors);
  const publishedTo = dateOrNull(source.publishedTo, 'publishedTo', errors);
  const observedAt = dateOrNull(source.observedAt, 'observedAt', errors) || new Date('9999-12-31T00:00:00.000Z');
  if (publishedFrom && publishedTo && (publishedFrom > publishedTo || publishedTo - publishedFrom > MAX_RANGE_MS)) errors.push('publishedRange');
  const now = source.now ? source.now() : new Date();
  const sampleLimit = Math.min(MAX_SAMPLE, Number.isInteger(source.sampleLimit) && source.sampleLimit > 0 ? source.sampleLimit : MAX_SAMPLE);
  if (errors.length) return failure('invalid_query', `The analytics query is not valid: ${errors.join(', ')}.`);
  const query = { page, pageSize, sort, ownership, timezone, platform: source.platform || null, format: source.format || null, publishedFrom, publishedTo, observedAt, now, sampleLimit };
  if (source.operational === true) {
    query.operational = true;
    query.capabilities = resolveCapabilities({ approval: source.approval });
  }
  return { ok: true, query };
}

function dedupe(items) {
  const byContent = new Map();
  for (const item of items) {
    const key = `${item.content.platform}:${item.content.platformContentId}`;
    const current = byContent.get(key);
    if (!current || (current.association.relationship !== 'owned' && item.association.relationship === 'owned')) {
      byContent.set(key, item);
    }
  }
  return [...byContent.values()];
}

async function activeAccounts(creatorId, platform) {
  const filter = { creatorId, status: 'active' };
  if (platform) filter.platform = platform;
  const accounts = await UgcCreatorAccount.find(filter).sort({ platform: 1, _id: 1 }).limit(51).lean();
  return { accounts: accounts.slice(0, 50), truncated: accounts.length > 50 };
}

async function readAccountAnalytics(input) {
  const normalized = normalizeQuery(input);
  if (!normalized.ok) return normalized;
  if (!input || !mongoose.Types.ObjectId.isValid(input.accountId)) return failure('invalid_query', 'An account id is required.');
  const account = await UgcCreatorAccount.findById(input.accountId).lean();
  if (!account || account.status !== 'active') return failure('account_unavailable', 'The tracked account is not active.');
  const creator = await UgcCreator.findById(account.creatorId).lean();
  if (!creator || creator.status !== 'active') return failure('creator_archived', 'The creator is not active.');
  if (normalized.query.platform && normalized.query.platform !== account.platform) return failure('platform_mismatch', 'The account is on a different platform.');
  const bundle = await loadBundle([account], creator, normalized.query);
  const built = buildReport(bundle, bundle.items, normalized.query);
  const visible = normalized.query.operational ? restrictYouTubeIdentity(built) : built;
  const report = normalized.query.operational ? restrictYouTubeReport(visible, normalized.query.capabilities) : visible;
  return { ok: true, contractVersion: CONTRACT_VERSION, ...report, youtubePolicy: normalized.query.operational ? publicPolicy(normalized.query.capabilities) : undefined };
}

async function readCreatorAnalytics(input) {
  const normalized = normalizeQuery(input);
  if (!normalized.ok) return normalized;
  if (!input || !mongoose.Types.ObjectId.isValid(input.creatorId)) return failure('invalid_query', 'A creator id is required.');
  const creator = await UgcCreator.findById(input.creatorId).lean();
  if (!creator || creator.status !== 'active') return failure('creator_archived', 'The creator is not active.');
  const found = await activeAccounts(creator._id, normalized.query.platform);
  const bundle = await loadBundle(found.accounts, creator, normalized.query);
  const unique = dedupe(bundle.items);
  const accounts = found.accounts.map((account) => {
    const items = bundle.items.filter((item) => String(item.association.accountId) === String(account._id));
    const accountSnapshots = bundle.accountSnapshots.filter((snapshot) => String(snapshot.accountId) === String(account._id));
    const accountKey = String(account._id);
    const built = buildReport({
      creator,
      account,
      accountSnapshots,
      truncated: bundle.truncated,
      matchedCount: bundle.matchedCountByAccount[accountKey] || 0,
      excludedWithoutObservation: bundle.excludedWithoutObservationByAccount[accountKey] || 0,
    }, items, normalized.query);
    if (!normalized.query.operational) return built;
    return restrictYouTubeReport(restrictYouTubeIdentity(built), normalized.query.capabilities);
  });
  return {
    ok: true,
    contractVersion: CONTRACT_VERSION,
    creatorOverview: {
      creator: { id: String(creator._id), displayName: creator.displayName, status: creator.status },
      accountCount: found.accounts.length,
      truncated: found.truncated || bundle.truncated,
      collected: {
        source: 'collected_sample',
        tracked: unique.length,
        owned: unique.filter((item) => item.association.relationship === 'owned').length,
        collaboratorAssociated: unique.filter((item) => item.association.relationship !== 'owned').length,
      },
      accounts,
    },
  };
}

function canonicalId(value) {
  if (value instanceof mongoose.Types.ObjectId) return String(value);
  if (typeof value !== 'string' || !mongoose.Types.ObjectId.isValid(value)) return null;
  try {
    const id = new mongoose.Types.ObjectId(value);
    return String(id) === value ? value : null;
  } catch {
    return null;
  }
}

function metricSeries(snapshots, key) {
  return snapshots.map((snapshot) => ({
    observedAt: new Date(snapshot.observedAt).toISOString(),
    value: snapshot[key] ? snapshot[key].value : null,
    availability: snapshot[key] && snapshot[key].availability ? snapshot[key].availability : 'missing',
  }));
}

async function readAccountContent(input) {
  const report = await readAccountAnalytics(input);
  if (!report.ok) return report;
  return {
    ok: true,
    contractVersion: report.contractVersion,
    content: report.content,
    sample: {
      likes: report.performance.likes,
      comments: report.performance.comments,
      views: report.performance.views,
      collected: report.accountOverview.collected,
      dataQuality: report.dataQuality,
    },
  };
}

async function readContentAnalytics(input) {
  const normalized = normalizeQuery(input);
  if (!normalized.ok) return normalized;
  const contentId = canonicalId(input && input.contentId);
  if (!contentId) return failure('invalid_query', 'A content id is required.');
  const content = await UgcContent.findById(contentId).lean();
  if (!content) return failure('content_unavailable', 'The content is not available.');
  if (content.publishedAt && new Date(content.publishedAt) > new Date(normalized.query.observedAt)) {
    return failure('content_unavailable', 'The content is not available.');
  }
  const associations = await UgcContentAssociation.find({ contentId: content._id }).limit(20).lean();
  const accounts = associations.length
    ? await UgcCreatorAccount.find({ _id: { $in: associations.map((row) => row.accountId) }, status: 'active' }).lean()
    : [];
  const creators = accounts.length
    ? await UgcCreator.find({ _id: { $in: accounts.map((row) => row.creatorId) }, status: 'active' }).select('_id').lean()
    : [];
  const creatorIds = new Set(creators.map((row) => String(row._id)));
  const activeAccounts = accounts.filter((row) => creatorIds.has(String(row.creatorId)));
  const activeIds = new Set(activeAccounts.map((row) => String(row._id)));
  const activeAssociations = associations.filter((row) => activeIds.has(String(row.accountId)));
  if (activeAssociations.length === 0) return failure('content_unavailable', 'The content is not available.');
  const preferred = activeAssociations.find((row) => row.relationship === 'owned') || activeAssociations[0];
  const account = activeAccounts.find((row) => String(row._id) === String(preferred.accountId));
  const storedSnapshots = await UgcContentMetricSnapshot.find({
    contentId: content._id,
    accountId: account._id,
    observedAt: { $lte: normalized.query.observedAt },
  }).sort({ observedAt: 1, _id: 1 }).limit(HISTORY_PER_CONTENT).select('observedAt likeCount commentCount viewCount playCount').lean();
  const snapshots = normalized.query.operational && account.platform === 'youtube'
    ? storedSnapshots.filter((row) => !isExpired(row.observedAt, normalized.query.now, 'statistic', normalized.query.capabilities)
      && !isExpired(content.lastObservedAt, normalized.query.now, 'metadata', normalized.query.capabilities))
    : storedSnapshots;
  if (snapshots.length === 0) return failure('content_unavailable', 'The content is not available.');
  const latest = snapshots[snapshots.length - 1];
  const item = { content, association: preferred, snapshot: latest, snapshots };
  const storedAccountSnapshots = await UgcAccountMetricSnapshot.find({
    accountId: account._id,
    observedAt: { $lte: normalized.query.observedAt },
  }).sort({ observedAt: 1 }).limit(200).select('observedAt followerCount subscriberCount').lean();
  const accountSnapshots = normalized.query.operational && account.platform === 'youtube'
    ? storedAccountSnapshots.filter((row) => !isExpired(row.observedAt, normalized.query.now, 'statistic', normalized.query.capabilities))
    : storedAccountSnapshots;
  const accountSnapshot = accountSnapshots.length ? accountSnapshots[accountSnapshots.length - 1] : null;
  const youtubeOperational = normalized.query.operational && account.platform === 'youtube';
  const withheldHistory = { status: 'withheld', reason: 'derived_analytics_approval_pending', points: [] };
  return {
    ok: true,
    contractVersion: CONTRACT_VERSION,
    content: contentCard(item),
    account: {
      id: String(account._id),
      platform: account.platform,
      profileUrl: youtubeOperational ? null : account.canonicalProfileUrl,
      identityStatus: account.identityStatus,
    },
    ownership: activeAssociations.map((row) => ({
      accountId: String(row.accountId),
      relationship: row.relationship,
      relationshipEvidence: row.relationshipEvidence || null,
    })),
    history: youtubeOperational
      ? { likes: withheldHistory, comments: withheldHistory, views: withheldHistory, plays: withheldHistory }
      : {
        likes: metricSeries(snapshots, 'likeCount'),
        comments: metricSeries(snapshots, 'commentCount'),
        views: metricSeries(snapshots, 'viewCount'),
        plays: metricSeries(snapshots, 'playCount'),
      },
    engagement: {
      followerBased: account.platform === 'instagram'
        ? engagement([item], accountSnapshot && accountSnapshot.followerCount, 'follower_based')
        : { status: 'unsupported', kind: 'follower_based', aggregateRatio: null, meanOfIndividualRates: null, contributingCount: 0 },
      viewBased: youtubeOperational
        ? { status: 'withheld', reason: 'derived_analytics_approval_pending', aggregateRatio: null, meanOfIndividualRates: null, contributingCount: 0 }
        : viewEngagement([item]),
      subscriberBased: account.platform !== 'youtube'
        ? { status: 'unsupported', kind: 'subscriber_based', aggregateRatio: null, meanOfIndividualRates: null, contributingCount: 0 }
        : (youtubeOperational
          ? { status: 'withheld', reason: 'derived_analytics_approval_pending', aggregateRatio: null, meanOfIndividualRates: null, contributingCount: 0 }
          : engagement([item], accountSnapshot && accountSnapshot.subscriberCount, 'subscriber_based')),
      denominatorAccountId: String(account._id),
      formulas: {
        followerBased: '(likes + comments) / followers × 100',
        viewBased: '(likes + comments) / views × 100',
        subscriberBased: '(likes + comments) / subscribers × 100',
        rates: 'For one content item, the mean item rate and the aggregate ratio use the same numerator and denominator.',
      },
    },
    dataQuality: {
      observations: snapshots.length,
      historicalSufficiency: snapshots.length >= 2 ? 'present' : 'insufficient_data',
      ownershipLimitation: 'A different owner id is evidence of an ownership difference. It is not proof of an official collaboration.',
    },
  };
}

const RELATIONSHIP_RANK = { owned: 3, collaborator: 2, appeared: 1 };

function preferAssociation(items) {
  const byContent = new Map();
  for (const item of items) {
    const key = String(item.content._id);
    const current = byContent.get(key);
    const rank = RELATIONSHIP_RANK[item.association.relationship] || 0;
    const currentRank = current ? (RELATIONSHIP_RANK[current.association.relationship] || 0) : -1;
    if (!current || rank > currentRank) byContent.set(key, item);
  }
  return [...byContent.values()];
}

function textMatch(item, needle) {
  if (!needle) return true;
  const title = item.content.title && item.content.title.availability === 'present' ? item.content.title.value : '';
  const caption = item.content.caption && item.content.caption.availability === 'present' ? item.content.caption.value : '';
  return [item.content.platformContentId, title, caption].some((value) => String(value || '').toLowerCase().includes(needle));
}

async function readContentLibrary(input) {
  const normalized = normalizeQuery(input);
  if (!normalized.ok) return normalized;
  const query = normalized.query;
  let creator = null;
  if (input && input.creatorId) {
    const creatorId = canonicalId(input.creatorId);
    if (!creatorId) return failure('invalid_query', 'A creator id is required.');
    creator = await UgcCreator.findById(creatorId).lean();
    if (!creator || creator.status !== 'active') return failure('creator_archived', 'The creator is not active.');
  }
  if (input && input.accountId) {
    const accountId = canonicalId(input.accountId);
    if (!accountId) return failure('invalid_query', 'An account id is required.');
    const account = await UgcCreatorAccount.findById(accountId).lean();
    if (!account || account.status !== 'active') return failure('account_unavailable', 'The tracked account is not active.');
    if (creator && String(account.creatorId) !== String(creator._id)) return failure('account_unavailable', 'The tracked account is not active.');
    if (query.platform && query.platform !== account.platform) return failure('platform_mismatch', 'The account is on a different platform.');
    const owner = creator || await UgcCreator.findById(account.creatorId).lean();
    if (!owner || owner.status !== 'active') return failure('creator_archived', 'The creator is not active.');
    creator = owner;
  }
  const accountQuery = { status: 'active' };
  if (creator) accountQuery.creatorId = creator._id;
  if (input && input.accountId) accountQuery._id = input.accountId;
  if (query.platform) accountQuery.platform = query.platform;
  const found = await UgcCreatorAccount.find(accountQuery).limit(501).lean();
  const accountCapReached = found.length > 500;
  const accounts = found.slice(0, 500);
  const creatorIds = [...new Set(accounts.map((account) => String(account.creatorId)))];
  const creators = creatorIds.length
    ? await UgcCreator.find({ _id: { $in: creatorIds }, status: 'active' }).select('displayName status').lean()
    : [];
  const activeCreatorIds = new Set(creators.map((row) => String(row._id)));
  const activeAccounts = accounts.filter((account) => activeCreatorIds.has(String(account.creatorId)));
  const bundle = await loadBundle(activeAccounts, creator || { _id: null, displayName: '', status: 'active' }, query);
  const needle = input && input.q ? String(input.q).trim().toLowerCase() : '';
  const items = preferAssociation(bundle.items).filter((item) => textMatch(item, needle));
  const listing = contentListing(items, query);
  const creatorById = new Map(creators.map((row) => [String(row._id), row]));
  const accountById = new Map(activeAccounts.map((account) => [String(account._id), account]));
  const latestByAccount = new Map();
  for (const snapshot of bundle.accountSnapshots) {
    if (new Date(snapshot.observedAt) > new Date(query.observedAt)) continue;
    const key = String(snapshot.accountId);
    const current = latestByAccount.get(key);
    if (!current || new Date(snapshot.observedAt) >= new Date(current.observedAt)) latestByAccount.set(key, snapshot);
  }
  const itemById = new Map(items.map((item) => [String(item.content._id), item]));
  listing.items = listing.items.map((card) => {
    const item = itemById.get(card.contentId);
    const account = accountById.get(String(item.association.accountId));
    const owner = creatorById.get(String(account.creatorId));
    const latest = latestByAccount.get(String(account._id)) || null;
    const rates = engagementReport([item], latest, account.platform);
    const handle = latest && latest.handle ? latest.handle : { value: account.handle || null, availability: account.handle ? 'present' : 'missing' };
    return {
      ...card,
      creator: { id: String(account.creatorId), displayName: owner ? owner.displayName : null },
      account: { id: String(account._id), platform: account.platform, handle },
      engagement: normalized.query.operational && account.platform === 'youtube'
        ? restrictLibraryItem({ account, engagement: rates }).engagement
        : {
          followerBased: rates.followerBased,
          viewBased: rates.viewBased,
          subscriberBased: rates.subscriberBased,
        },
    };
  });
  return {
    ok: true,
    contractVersion: CONTRACT_VERSION,
    content: listing,
    truncated: Boolean(bundle.truncated || accountCapReached),
    sampleLimit: query.sampleLimit,
  };
}

module.exports = {
  CONTRACT_VERSION,
  MAX_PAGE_SIZE,
  MAX_SAMPLE,
  readAccountAnalytics,
  readAccountContent,
  readCreatorAnalytics,
  readContentAnalytics,
  readContentLibrary,
};
