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
const { HISTORY_PER_CONTENT, loadBundle, loadDirectoryBundles, countCollected } = require('./load');
const { buildReport, buildDirectoryReport, contentCard, contentListing, engagementReport, publicLink } = require('./present');
const { loadThumbnails } = require('../classification/reviewPreview');
const { resolveCapabilities, publicPolicy } = require('../policy/capabilities');
const { isExpired } = require('../policy/retention');
const { buildGenrePortfolio } = require('./genrePortfolio');
const { restrictLibraryItem, restrictYouTubeIdentity, restrictYouTubeReport } = require('../policy/enforce');

function failure(code, message) {
  return { ok: false, code, message };
}

function classificationView(row, collectionSource, attempt) {
  if (!row) {
    if (attempt && (attempt.status === 'pending' || attempt.status === 'awaiting_evidence')) {
      return { availability: 'unavailable', reason: 'queued', status: 'queued' };
    }
    if (attempt && attempt.status === 'processing') {
      return { availability: 'unavailable', reason: 'classifying', status: 'processing' };
    }
    if (attempt && attempt.status === 'budget_blocked') {
      return { availability: 'unavailable', reason: 'budget_blocked', status: 'budget_blocked' };
    }
    return {
      availability: 'unavailable',
      // A historical import is not rejected or failed; it is waiting to join the video classification queue.
      reason: collectionSource === 'historical_backfill' ? 'awaiting_historical_classification' : 'not_classified',
    };
  }
  const languages = Array.isArray(row.languages) && row.languages.length
    ? row.languages
    : (row.language ? [row.language] : []);
  return {
    availability: 'present',
    status: row.status,
    reviewStatus: row.reviewStatus,
    primaryGenre: row.primaryGenre,
    secondaryGenres: row.secondaryGenres || [],
    detailedGenre: row.detailedGenre || null,
    subgenre: row.subgenre || null,
    contentTitle: row.contentTitle || null,
    contentIntent: row.contentIntent || null,
    topics: row.topics || [],
    language: row.language || (languages[0] || null),
    languages,
    contentFormat: row.contentFormat || null,
  };
}

async function attachStoredClassifications(report, rawItems) {
  if (!report) return report;
  const top = report.performance && report.performance.topPerforming && Array.isArray(report.performance.topPerforming.items)
    ? report.performance.topPerforming.items
    : [];
  const listed = report.content && Array.isArray(report.content.items) ? report.content.items : [];
  const ids = [...new Set([...top, ...listed].map((card) => card && card.contentId).filter(Boolean))];
  const UgcContentClassification = require('../../../models/UgcContentClassification');
  const UgcClassificationAttempt = require('../../../models/UgcClassificationAttempt');
  const [rows, attempts] = await Promise.all([
    ids.length ? UgcContentClassification.find({ contentId: { $in: ids }, active: true }).lean() : [],
    ids.length ? UgcClassificationAttempt.find({ contentId: { $in: ids } }).select('contentId status platform').lean() : [],
  ]);
  const byContent = new Map(rows.map((row) => [String(row.contentId), row]));
  const attemptByContent = new Map(attempts.map((row) => [String(row.contentId), row]));
  const sources = new Map((rawItems || []).map((item) => [String(item.content._id), item.content]));
  const youtubeAllowed = (await require('../policy/capabilities').readYouTubeGenreCapabilities()).classification;
  const stamp = (card) => ({
    ...card,
    classification: !youtubeAllowed && [sources, byContent, attemptByContent].some((source) => source.get(String(card.contentId))?.platform === 'youtube')
      ? { availability: 'withheld' } : classificationView(
      byContent.get(String(card.contentId)) || null,
      sources.get(String(card.contentId))?.collectionSource,
      attemptByContent.get(String(card.contentId)) || null
    ),
  });
  return {
    ...report,
    performance: report.performance && report.performance.topPerforming && Array.isArray(report.performance.topPerforming.items)
      ? {
        ...report.performance,
        topPerforming: { ...report.performance.topPerforming, items: top.map(stamp) },
      }
      : report.performance,
    content: report.content && Array.isArray(report.content.items)
      ? { ...report.content, items: listed.map(stamp) }
      : report.content,
  };
}

async function genreAttachment(kind, id, options = {}) {
  try {
    const intelligence = require('../classification/intelligence');
    if (kind === 'account' && options.scoped) {
      return await intelligence.readScopedGenreCoverage(options.scoped, options.audience, options.platform);
    }
    if (kind === 'account') return await intelligence.readAccountGenreCoverage(id);
    if (kind === 'creator') return await intelligence.readCreatorGenreCoverage(id);
    return await intelligence.readContentIntelligence(id);
  } catch (err) {
    return { availability: 'unavailable', reason: 'classification_read_failed', liveInference: 'disabled', fabricated: false };
  }
}

function latestAudience(snapshots, platform) {
  const latest = (snapshots || [])[snapshots.length - 1];
  if (!latest) return null;
  return platform === 'youtube' ? latest.subscriberCount : latest.followerCount;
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
  const filter = { creatorId, status: 'active', deletionStatus: null };
  if (platform) filter.platform = platform;
  const accounts = await UgcCreatorAccount.find(filter).sort({ platform: 1, _id: 1 }).limit(51).lean();
  return { accounts: accounts.slice(0, 50), truncated: accounts.length > 50 };
}

async function readCreatorGenrePortfolio(input) {
  const normalized = normalizeQuery({ ...input, operational: true });
  if (!normalized.ok) return normalized;
  if (!mongoose.Types.ObjectId.isValid(input.creatorId)) return failure('invalid_query', 'A creator id is required.');
  const creator = await UgcCreator.findById(input.creatorId).lean();
  if (!creator || creator.status !== 'active') return failure('creator_archived', 'The creator is not active.');
  const filter = { creatorId: creator._id, status: 'active', deletionStatus: null };
  const { query } = normalized;
  if (query.platform) filter.platform = query.platform;
  filter['verification.publicAccessibility'] = { $ne: 'restricted' };
  const accounts = await UgcCreatorAccount.find(filter).select('_id platform').lean();
  return { ok: true, genrePortfolio: await buildGenrePortfolio(accounts, query) };
}

async function readAccountAnalytics(input) {
  const normalized = normalizeQuery(input);
  if (!normalized.ok) return normalized;
  if (!input || !mongoose.Types.ObjectId.isValid(input.accountId)) return failure('invalid_query', 'An account id is required.');
  const account = await UgcCreatorAccount.findOne({ _id: input.accountId, deletionStatus: null }).lean();
  if (!account || account.status !== 'active') return failure('account_unavailable', 'The tracked account is not active.');
  const creator = await UgcCreator.findById(account.creatorId).lean();
  if (!creator || creator.status !== 'active') return failure('creator_archived', 'The creator is not active.');
  if (normalized.query.platform && normalized.query.platform !== account.platform) return failure('platform_mismatch', 'The account is on a different platform.');
  const bundle = await loadBundle([account], creator, normalized.query);
  const built = buildReport(bundle, bundle.items, normalized.query);
  const visible = normalized.query.operational ? restrictYouTubeIdentity(built) : built;
  const report = normalized.query.operational ? restrictYouTubeReport(visible, normalized.query.capabilities) : visible;
  const stamped = await attachStoredClassifications(report, bundle.items);
  const genres = await genreAttachment('account', account._id, {
    scoped: bundle.scoped,
    audience: latestAudience(bundle.accountSnapshots, account.platform),
    platform: account.platform,
  });
  return { ok: true, contractVersion: CONTRACT_VERSION, ...stamped, genres, youtubePolicy: normalized.query.operational ? publicPolicy(normalized.query.capabilities) : undefined };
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
  const accounts = await Promise.all(found.accounts.map(async (account) => {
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
    const visible = normalized.query.operational
      ? restrictYouTubeReport(restrictYouTubeIdentity(built), normalized.query.capabilities)
      : built;
    return attachStoredClassifications(visible, items);
  }));
  const creatorGenres = await genreAttachment('creator', creator._id);
  const accountsWithGenres = [];
  for (const built of accounts) {
    const accountId = built.accountOverview && built.accountOverview.account && built.accountOverview.account.id;
    const account = found.accounts.find((row) => String(row._id) === String(accountId));
    const scoped = accountId
      ? bundle.scoped.filter((item) => String(item.association.accountId) === String(accountId))
      : [];
    const accountSnapshots = accountId
      ? bundle.accountSnapshots.filter((snapshot) => String(snapshot.accountId) === String(accountId))
      : [];
    accountsWithGenres.push({
      ...built,
      genres: accountId
        ? await genreAttachment('account', accountId, {
          scoped,
          audience: latestAudience(accountSnapshots, account && account.platform),
          platform: account && account.platform,
        })
        : creatorGenres,
    });
  }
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
      genres: creatorGenres,
      accounts: accountsWithGenres,
    },
  };
}

// Directory rows for a whole page of creators. Equivalent to readCreatorAnalytics per creator for the fields a
// directory row shows, but loaded with set-based queries instead of a dozen queries per creator.
async function readCreatorDirectoryReports(creators, input = {}) {
  const result = new Map();
  const list = (creators || []).filter((creator) => creator && creator.status === 'active' && mongoose.Types.ObjectId.isValid(creator.id));
  if (!list.length) return result;
  const normalized = normalizeQuery({
    now: input.now, timezone: input.timezone, observedAt: input.observedAt, platform: input.platform, sampleLimit: input.sampleLimit,
    operational: input.operational === true, approval: input.approval,
  });
  if (!normalized.ok) return result;
  const { query } = normalized;
  const filter = { creatorId: { $in: list.map((creator) => new mongoose.Types.ObjectId(creator.id)) }, status: 'active', deletionStatus: null };
  if (query.platform) filter.platform = query.platform;
  const accountRows = await UgcCreatorAccount.find(filter).sort({ platform: 1, _id: 1 }).lean();
  const accountsByCreator = new Map();
  for (const account of accountRows) {
    const key = String(account.creatorId);
    if (!accountsByCreator.has(key)) accountsByCreator.set(key, []);
    accountsByCreator.get(key).push(account);
  }
  const groups = list.map((creator) => {
    const found = accountsByCreator.get(creator.id) || [];
    return {
      creator: { _id: new mongoose.Types.ObjectId(creator.id), displayName: creator.displayName, status: creator.status },
      accounts: found.slice(0, 50),
      accountsTruncated: found.length > 50,
    };
  });
  const bundles = await loadDirectoryBundles(groups, query);
  for (const group of groups) {
    const bundle = bundles.get(String(group.creator._id));
    const unique = dedupe(bundle.items);
    const accounts = group.accounts.map((account) => {
      const key = String(account._id);
      const built = buildDirectoryReport({
        creator: group.creator,
        account,
        accountSnapshots: bundle.accountSnapshots.filter((snapshot) => String(snapshot.accountId) === key),
        truncated: bundle.truncated,
        matchedCount: bundle.matchedCountByAccount[key] || 0,
        excludedWithoutObservation: bundle.excludedWithoutObservationByAccount[key] || 0,
      }, bundle.items.filter((item) => String(item.association.accountId) === key), query);
      return query.operational ? restrictYouTubeReport(restrictYouTubeIdentity(built), query.capabilities) : built;
    });
    // A creator with more posts than the sample holds gets true counts; averages stay sample figures.
    const total = { tracked: unique.length,
      owned: unique.filter((item) => item.association.relationship === 'owned').length,
      collaboratorAssociated: unique.filter((item) => item.association.relationship !== 'owned').length };
    if (bundle.truncated) {
      const counts = await countCollected(group.accounts, query);
      Object.assign(total, { tracked: 0, owned: 0, collaboratorAssociated: 0 });
      for (const row of accounts) {
        const exact = counts.get(String(row.accountOverview.account.id));
        row.accountOverview.collected = { source: 'collected_content', ...exact };
        for (const key of Object.keys(total)) total[key] += exact[key];
      }
    }
    result.set(String(group.creator._id), {
      accountCount: group.accounts.length,
      truncated: group.accountsTruncated || bundle.truncated,
      collected: { source: bundle.truncated ? 'collected_content' : 'collected_sample', ...total },
      accounts,
    });
  }
  return result;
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
    ? await UgcCreatorAccount.find({ _id: { $in: associations.map((row) => row.accountId) }, status: 'active', deletionStatus: null }).lean()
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
  // The newest observations, oldest first, as the account pages read them: reading the oldest ones made the last of
  // those the post's "latest" metrics once it had more observations than this bound.
  const storedSnapshots = (await UgcContentMetricSnapshot.find({
    contentId: content._id,
    accountId: account._id,
    observedAt: { $lte: normalized.query.observedAt },
  }).sort({ observedAt: -1, _id: -1 }).limit(HISTORY_PER_CONTENT).select('observedAt likeCount commentCount viewCount playCount').lean()).reverse();
  const snapshots = normalized.query.operational && account.platform === 'youtube'
    ? storedSnapshots.filter((row) => !isExpired(row.observedAt, normalized.query.now, 'statistic', normalized.query.capabilities)
      && !isExpired(content.lastObservedAt, normalized.query.now, 'metadata', normalized.query.capabilities))
    : storedSnapshots;
  if (snapshots.length === 0) return failure('content_unavailable', 'The content is not available.');
  const latest = snapshots[snapshots.length - 1];
  const thumbnails = await loadThumbnails([content], normalized.query.now || new Date());
  const item = { content, association: preferred, snapshot: latest, snapshots, thumbnail: thumbnails.get(String(content._id)) || null };
  const storedAccountSnapshots = (await UgcAccountMetricSnapshot.find({
    accountId: account._id,
    observedAt: { $lte: normalized.query.observedAt },
  }).sort({ observedAt: -1, _id: -1 }).limit(200).select('observedAt followerCount subscriberCount').lean()).reverse();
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
    classification: await genreAttachment('content', content._id),
    originalCaption: content.caption && content.caption.availability === 'present'
      ? { availability: 'present', value: content.caption.value }
      : { availability: content.caption && content.caption.availability ? content.caption.availability : 'missing', value: null },
    relatedContent: await relatedContentFor(content._id, content.platform),
  };
}

async function relatedContentFor(contentId, platform, limit = 8) {
  if (!contentId || platform !== 'instagram') {
    return { availability: 'unavailable', reason: platform === 'youtube' ? 'youtube_related_disabled' : 'unsupported_platform', items: [] };
  }
  const UgcContentClassification = require('../../../models/UgcContentClassification');
  const source = await UgcContentClassification.findOne({ contentId, active: true })
    .select('primaryGenre topics')
    .lean();
  if (!source || !source.primaryGenre) {
    return { availability: 'unavailable', reason: 'no_stored_classification', items: [] };
  }
  const topics = Array.isArray(source.topics) ? source.topics.slice(0, 8) : [];
  const query = {
    active: true,
    contentId: { $ne: contentId },
    primaryGenre: source.primaryGenre,
  };
  if (topics.length) query.$or = [{ topics: { $in: topics } }, { primaryGenre: source.primaryGenre }];
  // _id breaks ties so the list does not depend on the query plan.
  const rows = await UgcContentClassification.find(query)
    .sort({ classifiedAt: -1, _id: -1 })
    .limit(40)
    .select('contentId primaryGenre topics contentTitle detailedGenre subgenre status reviewStatus')
    .lean();
  const ids = rows.map((row) => row.contentId);
  const contents = ids.length
    ? await UgcContent.find({ _id: { $in: ids }, platform: 'instagram' })
      .select('_id platform platformContentId contentType contentTypeAvailability permalink title caption publishedAt')
      .lean()
    : [];
  const byId = new Map(contents.map((row) => [String(row._id), row]));
  const items = [];
  for (const row of rows) {
    const content = byId.get(String(row.contentId));
    if (!content) continue;
    const overlap = topics.filter((topic) => (row.topics || []).includes(topic));
    const related = publicLink(content.permalink, content);
    items.push({
      contentId: String(row.contentId),
      platformContentId: content.platformContentId,
      primaryGenre: row.primaryGenre,
      contentTitle: row.contentTitle || null,
      detailedGenre: row.detailedGenre || null,
      subgenre: row.subgenre || null,
      overlappingTopics: overlap,
      permalink: related.value,
      permalinkAvailability: related.availability,
      platform: content.platform,
      format: content.contentTypeAvailability === 'present' && content.contentType ? content.contentType : 'unknown',
      publishedAt: content.publishedAt || null,
    });
    if (items.length >= limit) break;
  }
  return {
    availability: items.length ? 'present' : 'empty',
    reason: null,
    matchingMode: 'primary_genre_and_overlapping_topics',
    matchingNote: 'Deterministic Mongo match on shared primaryGenre with optional overlapping topics. Instagram only.',
    items,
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
    const account = await UgcCreatorAccount.findOne({ _id: accountId, deletionStatus: null }).lean();
    if (!account || account.status !== 'active') return failure('account_unavailable', 'The tracked account is not active.');
    if (creator && String(account.creatorId) !== String(creator._id)) return failure('account_unavailable', 'The tracked account is not active.');
    if (query.platform && query.platform !== account.platform) return failure('platform_mismatch', 'The account is on a different platform.');
    const owner = creator || await UgcCreator.findById(account.creatorId).lean();
    if (!owner || owner.status !== 'active') return failure('creator_archived', 'The creator is not active.');
    creator = owner;
  }
  const accountQuery = { status: 'active', deletionStatus: null };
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
  // The library shows each account's current audience and handle, so only the newest observation is needed.
  const bundle = await loadBundle(activeAccounts, creator || { _id: null, displayName: '', status: 'active' }, query, { latestAccountSnapshotOnly: true });
  const needleText = input && input.q ? String(input.q).trim().toLowerCase() : '';
  let items = preferAssociation(bundle.items).filter((item) => textMatch(item, needleText));
  const contentIds = items.map((item) => item.content._id);
  const UgcContentClassification = require('../../../models/UgcContentClassification');
  const UgcClassificationAttempt = require('../../../models/UgcClassificationAttempt');
  const [classifications, attempts] = await Promise.all([
    contentIds.length ? UgcContentClassification.find({ contentId: { $in: contentIds }, active: true }).lean() : [],
    contentIds.length ? UgcClassificationAttempt.find({ contentId: { $in: contentIds } }).select('contentId status').lean() : [],
  ]);
  const classificationByContent = new Map(classifications.map((row) => [String(row.contentId), row]));
  const attemptByContent = new Map(attempts.map((row) => [String(row.contentId), row]));
  const primaryGenre = input && input.primaryGenre ? String(input.primaryGenre) : null;
  const secondaryGenre = input && input.secondaryGenre ? String(input.secondaryGenre) : null;
  const topic = input && input.topic ? String(input.topic).trim().toLowerCase() : null;
  const language = input && input.language ? String(input.language).trim().toLowerCase() : null;
  const classificationStatus = input && input.classificationStatus ? String(input.classificationStatus) : null;
  const reviewStatus = input && input.reviewStatus ? String(input.reviewStatus) : null;
  items = items.filter((item) => {
    const row = classificationByContent.get(String(item.content._id));
    if (primaryGenre) {
      if (!row || row.primaryGenre !== primaryGenre) return false;
    }
    if (secondaryGenre) {
      if (!row || !(row.secondaryGenres || []).includes(secondaryGenre)) return false;
    }
    if (topic) {
      if (!row || !(row.topics || []).some((value) => String(value).toLowerCase().includes(topic))) return false;
    }
    if (language) {
      const languages = row
        ? (Array.isArray(row.languages) && row.languages.length
          ? row.languages
          : (row.language ? [row.language] : []))
        : [];
      if (!languages.some((value) => String(value).toLowerCase() === language || String(value).toLowerCase().includes(language))) {
        return false;
      }
    }
    if (classificationStatus) {
      if (classificationStatus === 'not_classified') {
        if (row) return false;
      } else if (!row || row.status !== classificationStatus) {
        return false;
      }
    }
    if (reviewStatus) {
      if (!row || row.reviewStatus !== reviewStatus) return false;
    }
    return true;
  });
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
    const classification = classificationByContent.get(card.contentId) || null;
    const languages = classification
      ? (Array.isArray(classification.languages) && classification.languages.length
        ? classification.languages
        : (classification.language ? [classification.language] : []))
      : [];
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
      classification: classification
        ? {
          availability: 'present',
          status: classification.status,
          reviewStatus: classification.reviewStatus,
          primaryGenre: classification.primaryGenre,
          secondaryGenres: classification.secondaryGenres || [],
          detailedGenre: classification.detailedGenre || null,
          subgenre: classification.subgenre || null,
          contentTitle: classification.contentTitle || null,
          contentIntent: classification.contentIntent || null,
          topics: classification.topics || [],
          language: classification.language || (languages[0] || null),
          languages,
          contentFormat: classification.contentFormat || null,
        }
        : classificationView(null, item.content.collectionSource, attemptByContent.get(card.contentId) || null),
      collectionSource: item.content.collectionSource || null,
    };
  });
  return {
    ok: true,
    contractVersion: CONTRACT_VERSION,
    content: listing,
    filters: {
      primaryGenre,
      secondaryGenre,
      topic,
      language,
      classificationStatus,
      reviewStatus,
      q: needleText || null,
    },
    truncated: Boolean(bundle.truncated || accountCapReached),
    sampleLimit: query.sampleLimit,
  };
}

module.exports = {
  CONTRACT_VERSION,
  MAX_PAGE_SIZE,
  MAX_SAMPLE,
  normalizeQuery,
  readAccountAnalytics,
  readAccountContent,
  readCreatorAnalytics,
  readCreatorDirectoryReports,
  readCreatorGenrePortfolio,
  readContentAnalytics,
  readContentLibrary,
};
