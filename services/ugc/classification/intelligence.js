'use strict';

const mongoose = require('mongoose');
const UgcContent = require('../../../models/UgcContent');
const UgcContentAssociation = require('../../../models/UgcContentAssociation');
const UgcContentClassification = require('../../../models/UgcContentClassification');
const UgcClassificationAttempt = require('../../../models/UgcClassificationAttempt');
const UgcCreator = require('../../../models/UgcCreator');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcAccountMetricSnapshot = require('../../../models/UgcAccountMetricSnapshot');
const UgcContentMetricSnapshot = require('../../../models/UgcContentMetricSnapshot');
const { readGenreAnalytics, postingFrequency } = require('./analytics');
const { publicClassificationState } = require('./lifecycle');
const { GENRES, UNCLASSIFIED, genreById, isAssignableGenre } = require('./taxonomy');
const { engagement } = require('../analytics/metrics');
const { loadReviewContext, storedReviewPreview } = require('./reviewPreview');
const { publicPermalink } = require('../permalink');
const { loadLinkSummaries } = require('../permalink/lookup');
const { readYouTubeGenreCapabilities } = require('../policy/capabilities');
const { addCalendarDays, STANDARD_RETENTION_DAYS, isExpired } = require('../policy/retention');
const { readPipelineStatus } = require('./pipelineStatus');
const { readYouTubeDiscovery, readYouTubeDiscoveryForAccounts, readYouTubeCategories } = require('./youtubeDiscovery');
const { readDeletionBlockedContentIds } = require('../eligibility/deletionScope');
const { mapInChunks } = require('../analytics/chunks');

function unavailable(reason) {
  return {
    availability: 'unavailable',
    reason,
    liveInference: 'disabled',
    fabricated: false,
    sampleNote: 'Collected content is a sample, not the whole library.',
  };
}

function taxonomyList() {
  return [...GENRES.map((genre) => ({ id: genre.id, name: genre.name })), { id: UNCLASSIFIED.id, name: UNCLASSIFIED.name }];
}

// Newest observation of every content item. (This used to read the newest 500 snapshot rows overall, so a library of a
// few hundred posts silently lost the metrics of most of its posts in genre coverage.)
async function latestSnapshots(contentIds) {
  if (!contentIds.length) return new Map();
  const rows = await mapInChunks(contentIds, (ids) => UgcContentMetricSnapshot.aggregate([
    { $match: { contentId: { $in: ids } } },
    { $sort: { contentId: 1, observedAt: -1, _id: -1 } },
    { $group: {
      _id: '$contentId',
      observedAt: { $first: '$observedAt' },
      likeCount: { $first: '$likeCount' },
      commentCount: { $first: '$commentCount' },
      viewCount: { $first: '$viewCount' },
    } },
  ]).option({ allowDiskUse: true, maxTimeMS: 15000 }));
  return new Map(rows.map((row) => [String(row._id), { ...row, contentId: row._id }]));
}

// The stored classification fields that genre coverage reads. The full document also carries the model output,
// explanation and evidence: several kilobytes per post that coverage never uses.
const COVERAGE_CLASSIFICATION_FIELDS = 'contentId active status reviewStatus reviewRequired primaryGenre secondaryGenres topics contentIntent contentFormat languages language';

const QUEUED_ATTEMPT_STATUSES = ['pending', 'awaiting_evidence', 'processing', 'budget_blocked'];
const FAILED_ATTEMPT_STATUSES = ['failed', 'provider_failed'];
const ELIGIBLE_VIDEO_IMAGE_TYPES = new Set(['reel', 'video', 'carousel', 'image']);

function isQueuedAttempt(attemptRow) {
  return Boolean(attemptRow && QUEUED_ATTEMPT_STATUSES.includes(attemptRow.status));
}

function isAwaitingQueueContent(contentRow, classificationRow, attemptRow) {
  if (!contentRow || classificationRow || attemptRow) return false;
  return (
    contentRow.platform === 'instagram'
    && contentRow.collectionSource === 'historical_backfill'
    && ELIGIBLE_VIDEO_IMAGE_TYPES.has(contentRow.contentType)
  );
}

function isNewSyncPost(contentRow, attemptRow) {
  if (attemptRow && attemptRow.queueSource === 'new_post') return true;
  if (!contentRow) return false;
  if (contentRow.collectionSource === 'historical_backfill') return false;
  if (attemptRow && attemptRow.queueSource === 'historical') return false;
  return contentRow.platform === 'instagram';
}

function assembleCoverage({ ids, items, rows, attempts, contentById, audience, platform }) {
  const byContent = new Map(rows.map((row) => [String(row.contentId), row]));
  const attemptByContent = new Map(attempts.map((row) => [String(row.contentId), row]));
  const report = readGenreAnalytics({ items });
  const pending = attempts.filter((row) => isQueuedAttempt(row)).length;
  const awaitingQueue = contentById
    ? ids.filter((id) => isAwaitingQueueContent(contentById.get(id), byContent.get(id), attemptByContent.get(id))).length
    : 0;
  const queued = pending + awaitingQueue;
  const newPosts = contentById
    ? ids.filter((id) => isNewSyncPost(contentById.get(id), attemptByContent.get(id))).length
    : attempts.filter((row) => row.queueSource === 'new_post').length;
  const failed = attempts.filter((row) => FAILED_ATTEMPT_STATUSES.includes(row.status)).length;
  const reviewRequired = rows.filter((row) => row.reviewRequired || row.status === 'review_required' || row.reviewStatus === 'rejected').length;
  const sample = {
    content: ids.length,
    newPosts,
    classified: report.coverage.classified,
    unclassified: report.coverage.unclassified,
    pending,
    queued,
    awaitingQueue,
    failed,
    reviewRequired,
  };
  const performance = (report.genres || []).map((row) => ({
    genre: row.genre,
    name: (genreById(row.genre) || {}).name || row.genre,
    content: row.content,
    likes: row.performance.likes,
    comments: row.performance.comments,
    views: row.performance.views,
    viewBasedEngagement: row.performance.engagement,
    followerBasedEngagement: audience
      ? engagement(
        items.filter((item) => item.classification && item.classification.primaryGenre === row.genre && item.classification.status === 'classified'),
        audience,
        platform === 'youtube' ? 'subscriber_based' : 'follower_based',
      )
      : { status: 'insufficient_data', reason: 'account_denominator_not_attached' },
    posting: row.posting,
    postingFrequency: postingFrequency(row.posting),
    historicalPerformance: { status: 'insufficient_data', reason: 'one_snapshot_per_item' },
  }));
  const base = rows.length === 0 ? unavailable('no_stored_classification') : {
    availability: 'present',
    reason: null,
    liveInference: 'disabled',
    fabricated: false,
    sampleNote: 'Collected content is a sample, not the whole library.',
  };
  const topicCounts = new Map();
  const intentCounts = new Map();
  const formatCounts = new Map();
  const languageCounts = new Map();
  for (const row of rows) {
    for (const topic of row.topics || []) {
      topicCounts.set(topic, (topicCounts.get(topic) || 0) + 1);
    }
    if (row.contentIntent) intentCounts.set(row.contentIntent, (intentCounts.get(row.contentIntent) || 0) + 1);
    if (row.contentFormat) formatCounts.set(row.contentFormat, (formatCounts.get(row.contentFormat) || 0) + 1);
    const languages = Array.isArray(row.languages) && row.languages.length
      ? row.languages
      : (row.language ? [row.language] : []);
    for (const language of languages) {
      languageCounts.set(language, (languageCounts.get(language) || 0) + 1);
    }
  }
  const ranked = (map) => [...map.entries()]
    .map(([id, count]) => ({ id, count }))
    .sort((left, right) => right.count - left.count || String(left.id).localeCompare(String(right.id)))
    .slice(0, 12);
  const contentIntelligence = {
    availability: rows.length ? 'present' : 'unavailable',
    reason: rows.length ? null : 'no_stored_classification',
    sampleSize: rows.length,
    nicheClaimAllowed: rows.length >= 5,
    nicheNote: rows.length < 5
      ? 'Sample size is below 5 classified posts; niche claims are not warranted.'
      : 'Aggregates reflect the collected sample only, not the whole library.',
    topics: ranked(topicCounts),
    contentIntents: ranked(intentCounts),
    contentFormats: ranked(formatCounts),
    languages: ranked(languageCounts),
  };
  return {
    ...base,
    sample,
    newPosts,
    pending,
    queued,
    awaitingQueue,
    failed,
    reviewRequired,
    dominant: report.dominant,
    secondary: report.secondaryDistribution.items,
    distribution: report.primaryDistribution.map((row) => ({ ...row, name: (genreById(row.genre) || {}).name || row.genre })),
    performance,
    contentIntelligence,
    report,
  };
}

// preloaded lets a caller that already read these posts' records pass them in instead of having them read again:
// classifications and attempts (arrays, or Maps keyed by content id), content (Map of platform and lastObservedAt),
// snapshots (Map from latestSnapshots, covering at least the classified posts) and caps (YouTube capabilities).
async function coverageFor(contentIds, associations = [], audience = null, platform = null, contentRows = null, preloaded = null) {
  const now = new Date();
  const caps = preloaded?.caps || await readYouTubeGenreCapabilities(process.env, now);
  const unique = [...new Set((contentIds || []).map(String))].filter((id) => mongoose.Types.ObjectId.isValid(id));
  // Callers that already hold platform and last-observed time for these posts do not need them read again.
  const known = contentRows && contentRows.length && contentRows.every((row) => row && row.platform && row.lastObservedAt !== undefined)
    ? contentRows
    : null;
  const stored = known
    || (preloaded?.content ? unique.map((id) => preloaded.content.get(id)).filter(Boolean)
      : (unique.length ? await UgcContent.find({ _id: { $in: unique } }).select('platform lastObservedAt').lean() : []));
  const youtube = new Map(stored.filter((row) => row.platform === 'youtube').map((row) => [String(row._id), row]));
  const ids = unique.filter((id) => !youtube.has(id) || (caps.classification && !isExpired(youtube.get(id).lastObservedAt, now, 'metadata')));
  if (platform === 'youtube') audience = null;
  const objectIds = ids.filter((id) => mongoose.Types.ObjectId.isValid(id));
  const wanted = new Set(objectIds);
  const pick = (source) => (source instanceof Map
    ? objectIds.map((id) => source.get(id)).filter(Boolean)
    : source.filter((row) => wanted.has(String(row.contentId))));
  const [rows, attempts] = await Promise.all([
    preloaded
      ? pick(preloaded.classifications)
      : (objectIds.length ? UgcContentClassification.find({ contentId: { $in: objectIds }, active: true }).select(COVERAGE_CLASSIFICATION_FIELDS).lean() : []),
    preloaded
      ? pick(preloaded.attempts)
      : (objectIds.length ? UgcClassificationAttempt.find({ contentId: { $in: objectIds } }).select('contentId status reviewRequired queueSource').lean() : []),
  ]);
  // Only classified posts feed the genre performance figures, so only their metrics are read.
  const snapshots = preloaded?.snapshots || await latestSnapshots(rows.map((row) => row.contentId));
  const byContent = new Map(rows.map((row) => [String(row.contentId), row]));
  const contentById = contentRows ? new Map(contentRows.map((row) => [String(row._id), row])) : null;
  const published = new Map((associations || []).map((row) => [String(row.contentId), row.publishedAt || null]));
  const items = ids.map((contentId) => ({
    contentId,
    publishedAt: published.get(contentId) || null,
    snapshot: youtube.has(contentId) && (!caps.performance || isExpired(snapshots.get(contentId)?.observedAt, now, 'statistic'))
      ? null : snapshots.get(contentId) || null,
    classification: byContent.get(contentId) || null,
  }));
  return assembleCoverage({ ids, items, rows, attempts, contentById, audience, platform });
}

/**
 * Read-only coverage for the exact association set the analytics query already
 * resolved. Keeps genre counts and performance aligned with date, ownership,
 * platform and format filters, while including posts without observations in
 * the classification totals.
 */
async function readScopedGenreCoverage(scoped = [], audience = null, platform = null) {
  const now = new Date();
  const caps = await readYouTubeGenreCapabilities(process.env, now);
  if (platform === 'youtube') audience = null;
  const unique = new Map();
  for (const entry of scoped || []) {
    const content = entry && entry.content;
    if (!content || !content._id) continue;
    if (content.platform === 'youtube' && (!caps.classification || isExpired(content.lastObservedAt, now, 'metadata'))) continue;
    unique.set(String(content._id), entry);
  }
  const ids = [...unique.keys()];
  const objectIds = ids.filter((id) => mongoose.Types.ObjectId.isValid(id));
  const [rows, attempts] = await Promise.all([
    objectIds.length ? UgcContentClassification.find({ contentId: { $in: objectIds }, active: true }).select(COVERAGE_CLASSIFICATION_FIELDS).lean() : [],
    objectIds.length ? UgcClassificationAttempt.find({ contentId: { $in: objectIds } }).select('contentId status reviewRequired queueSource').lean() : [],
  ]);
  const byContent = new Map(rows.map((row) => [String(row.contentId), row]));
  const contentById = new Map([...unique.values()].map((entry) => [String(entry.content._id), entry.content]));
  const items = ids.map((contentId) => {
    const entry = unique.get(contentId);
    return {
      contentId,
      publishedAt: (entry.association && entry.association.publishedAt) || entry.content.publishedAt || null,
      snapshot: entry.content.platform === 'youtube' && (!caps.performance || isExpired(entry.snapshot?.observedAt, now, 'statistic')) ? null : entry.snapshot || null,
      classification: byContent.get(contentId) || null,
    };
  });
  return assembleCoverage({ ids, items, rows, attempts, contentById, audience, platform });
}

async function readAccountGenreCoverage(accountId) {
  if (!mongoose.Types.ObjectId.isValid(accountId)) return unavailable('invalid_account');
  const [account, associations, follower] = await Promise.all([
    UgcCreatorAccount.findOne({ _id: accountId, deletionStatus: null }).select('platform').lean(),
    UgcContentAssociation.find({ accountId }).select('contentId publishedAt').lean(),
    UgcAccountMetricSnapshot.findOne({ accountId }).sort({ observedAt: -1 }).select('followerCount subscriberCount').lean(),
  ]);
  if (!account) return unavailable('account_unavailable');
  const audience = account && account.platform === 'youtube' ? follower && follower.subscriberCount : follower && follower.followerCount;
  return coverageFor(associations.map((row) => row.contentId), associations, audience, account && account.platform);
}

async function readCreatorGenreCoverage(creatorId) {
  if (!mongoose.Types.ObjectId.isValid(creatorId)) return unavailable('invalid_creator');
  const accountIds = await UgcCreatorAccount.distinct('_id', { creatorId, deletionStatus: null });
  const associations = await UgcContentAssociation.find({ creatorId, accountId: { $in: accountIds } }).select('contentId publishedAt').lean();
  const unique = new Map();
  for (const row of associations) {
    if (!unique.has(String(row.contentId))) unique.set(String(row.contentId), row);
  }
  return coverageFor([...unique.keys()], [...unique.values()]);
}

async function readContentIntelligence(contentId) {
  if (!mongoose.Types.ObjectId.isValid(contentId)) {
    return { availability: 'unavailable', reason: 'invalid_content', state: 'not_classified', liveInference: 'disabled', fabricated: false };
  }
  const [row, attempt] = await Promise.all([
    UgcContentClassification.findOne({ contentId, active: true }).lean(),
    UgcClassificationAttempt.findOne({ contentId }).sort({ createdAt: -1 }).lean(),
  ]);
  if ((row || attempt)?.platform === 'youtube') {
    const now = new Date();
    const content = await UgcContent.findById(contentId).select('lastObservedAt').lean();
    if (!(await readYouTubeGenreCapabilities(process.env, now)).classification
      || !content?.lastObservedAt || isExpired(content.lastObservedAt, now, 'metadata')) return unavailable('youtube_categorization_unavailable');
  }
  const state = publicClassificationState(attempt, row);
  if (!row) {
    return { availability: 'unavailable', reason: state === 'not_classified' ? 'not_classified' : state, state, liveInference: 'disabled', fabricated: false };
  }
  const languages = Array.isArray(row.languages) && row.languages.length
    ? row.languages
    : (row.language ? [row.language] : []);
  return {
    availability: 'present',
    reason: null,
    liveInference: 'disabled',
    fabricated: false,
    state,
    contentId: String(row.contentId),
    primaryGenre: row.primaryGenre,
    secondaryGenres: row.secondaryGenres || [],
    detailedGenre: row.detailedGenre || null,
    subgenre: row.subgenre || null,
    contentTitle: row.contentTitle || null,
    contentSummary: row.contentSummary || null,
    contentIntent: row.contentIntent || null,
    topics: row.topics || [],
    contentFormat: row.contentFormat || null,
    language: row.language || (languages[0] || null),
    languages,
    keywords: row.keywords || [],
    keyTakeaways: row.keyTakeaways || [],
    evidenceLevel: row.evidenceMode,
    evidenceTypes: row.evidenceTypes || [],
    evidenceCoverage: row.evidenceCoverage || null,
    confidenceIndicator: row.confidenceIndicator || null,
    confidenceMeaning: row.confidenceMeaning,
    explanation: row.explanation,
    reviewStatus: row.reviewStatus,
    reviewRequired: row.reviewRequired === true || row.status === 'review_required',
    status: row.status,
    version: row.version,
    modelId: row.modelId,
    promptVersion: row.promptVersion,
    taxonomyVersion: row.taxonomyVersion,
    classifiedAt: row.classifiedAt,
    missingEvidence: row.missingEvidence || [],
  };
}

function withinRange(value, from, to) {
  if (!value) return !from && !to;
  const time = new Date(value).getTime();
  if (Number.isNaN(time)) return false;
  if (from && time < new Date(from).getTime()) return false;
  if (to && time > new Date(to).getTime()) return false;
  return true;
}

function matchesClassificationStatus(statusFilter, classificationRow, attemptRow, contentRow = null) {
  if (!statusFilter) return true;
  if (statusFilter === 'classified') {
    return Boolean(
      classificationRow
      && classificationRow.reviewStatus !== 'rejected'
      && classificationRow.status !== 'insufficient_evidence'
      && classificationRow.primaryGenre !== UNCLASSIFIED.id
      && isAssignableGenre(classificationRow.primaryGenre),
    );
  }
  if (statusFilter === 'review_required') {
    return Boolean(
      classificationRow
      && (classificationRow.reviewRequired || classificationRow.status === 'review_required' || classificationRow.reviewStatus === 'rejected'),
    );
  }
  if (statusFilter === 'pending' || statusFilter === 'queued') {
    return isQueuedAttempt(attemptRow) || isAwaitingQueueContent(contentRow, classificationRow, attemptRow);
  }
  if (statusFilter === 'unclassified') {
    return Boolean(
      classificationRow
      && (classificationRow.status === 'insufficient_evidence' || classificationRow.primaryGenre === UNCLASSIFIED.id),
    );
  }
  if (statusFilter === 'failed') {
    return Boolean(attemptRow && FAILED_ATTEMPT_STATUSES.includes(attemptRow.status));
  }
  return true;
}

function validDateValue(value) {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

// Starts a read that nothing awaits yet. A failure still surfaces where the result is awaited; the no-op handler only
// keeps an early return (or an earlier failure) from becoming an unhandled rejection.
function started(promise) {
  promise.catch(() => {});
  return promise;
}

const WORKSPACE_SCAN_LIMIT = Math.min(100000, Math.max(1000, Number.parseInt(process.env.UGC_GENRE_WORKSPACE_SCAN_LIMIT, 10) || 20000));
const WORKSPACE_MAX_TIME_MS = 8000;

async function readGenreWorkspace(filters = {}) {
  const contentQuery = {};
  if (filters.platform === 'instagram' || filters.platform === 'youtube') contentQuery.platform = filters.platform;
  const fromDate = validDateValue(filters.publishedFrom);
  const toDate = validDateValue(filters.publishedTo);
  if (fromDate || toDate) {
    contentQuery.publishedAt = {};
    if (fromDate) contentQuery.publishedAt.$gte = fromDate;
    if (toDate) contentQuery.publishedAt.$lte = toDate;
  }
  if (filters.creatorId && mongoose.Types.ObjectId.isValid(filters.creatorId)) {
    const accountIds = await UgcCreatorAccount.distinct('_id', { creatorId: filters.creatorId, deletionStatus: null });
    const creatorLinks = await UgcContentAssociation.find({ creatorId: filters.creatorId, accountId: { $in: accountIds } }).select('contentId').lean();
    const creatorContentIds = creatorLinks.map((row) => row.contentId);
    if (creatorContentIds.length === 0) {
      return {
        ok: true,
        ...(await coverageFor([], [])),
        eligible: 0,
        taxonomy: taxonomyList(),
        filters: {
          platform: filters.platform || null,
          creatorId: filters.creatorId || null,
          genre: filters.genre || null,
          status: filters.status || null,
          publishedFrom: filters.publishedFrom || null,
          publishedTo: filters.publishedTo || null,
          evidenceLevel: filters.evidenceLevel || null,
        },
        influencers: [],
        content: [],
        youtubeContent: [],
        youtubeCategories: await readYouTubeCategories(filters),
      };
    }
    contentQuery._id = { $in: creatorContentIds };
  }
  // The YouTube cards and the category list do not depend on the scan below, so they are read alongside it.
  const youtubeCards = started(readYouTubeDiscovery(filters, { limit: 25 }));
  const youtubeCategories = started(readYouTubeCategories(filters));
  const now = new Date();
  const caps = await readYouTubeGenreCapabilities(process.env, now);
  contentQuery.$and = [{ $or: [
    { platform: { $ne: 'youtube' } },
    ...(caps.classification ? [{ platform: 'youtube', lastObservedAt: { $gt: addCalendarDays(now, -STANDARD_RETENTION_DAYS) } }] : []),
  ] }];
  // Content that only belongs to accounts being deleted is not an operational record.
  const blockedContent = await readDeletionBlockedContentIds();
  if (blockedContent.length) {
    contentQuery.$and.push({ _id: { $nin: blockedContent } });
  }
  // Bounded: the newest WORKSPACE_SCAN_LIMIT posts are scanned, under a time limit. A larger library reports
  // `scan.truncated` so counts are never silently presented as complete. Narrow with filters to see older posts.
  const scanned = await UgcContent.find(contentQuery)
    .sort({ publishedAt: -1, _id: -1 })
    .limit(WORKSPACE_SCAN_LIMIT + 1)
    .maxTimeMS(WORKSPACE_MAX_TIME_MS)
    .select('_id platform contentType contentTypeAvailability collectionSource publishedAt firstDiscoveredAt lastObservedAt')
    .lean();
  const scanTruncated = scanned.length > WORKSPACE_SCAN_LIMIT;
  const content = scanTruncated ? scanned.slice(0, WORKSPACE_SCAN_LIMIT) : scanned;
  let ids = content.map((row) => row._id);
  const contentMetaById = new Map(content.map((row) => [String(row._id), row]));
  const dated = new Map(content.map((row) => [String(row._id), row.publishedAt]));
  ids = ids.filter((id) => withinRange(dated.get(String(id)), filters.publishedFrom, filters.publishedTo));
  const classificationFields = filters.evidenceLevel ? `${COVERAGE_CLASSIFICATION_FIELDS} evidenceMode` : COVERAGE_CLASSIFICATION_FIELDS;
  const [associations, rows, attempts] = ids.length
    ? await Promise.all([
      UgcContentAssociation.find({ contentId: { $in: ids } }).maxTimeMS(WORKSPACE_MAX_TIME_MS).select('contentId accountId creatorId publishedAt').lean(),
      UgcContentClassification.find({ contentId: { $in: ids }, active: true }).select(classificationFields).lean(),
      UgcClassificationAttempt.find({ contentId: { $in: ids } }).select('contentId status reviewRequired queueSource').lean(),
    ])
    : [[], [], []];
  const byContent = new Map(rows.map((row) => [String(row.contentId), row]));
  const attemptByContent = new Map(attempts.map((row) => [String(row.contentId), row]));
  if (filters.evidenceLevel) {
    ids = ids.filter((id) => {
      const row = byContent.get(String(id));
      return row && row.evidenceMode === filters.evidenceLevel;
    });
  }
  if (filters.genre) {
    ids = ids.filter((id) => {
      const row = byContent.get(String(id));
      if (!row) return false;
      return row.primaryGenre === filters.genre || (row.secondaryGenres || []).includes(filters.genre);
    });
  }
  if (filters.status) {
    ids = ids.filter((id) => matchesClassificationStatus(
      filters.status,
      byContent.get(String(id)),
      attemptByContent.get(String(id)),
      contentMetaById.get(String(id)),
    ));
  }
  const eligible = ids.length;
  const associationByContent = new Map();
  for (const row of associations) {
    if (!associationByContent.has(String(row.contentId))) associationByContent.set(String(row.contentId), row);
  }
  const filteredContentRows = ids.map((id) => contentMetaById.get(String(id))).filter(Boolean);
  const coverage = await coverageFor(
    ids,
    ids.map((id) => associationByContent.get(String(id)) || { contentId: id }),
    null,
    null,
    filteredContentRows,
    { classifications: rows, attempts },
  );
  const inScope = new Set(ids.map(String));
  const creatorIds = [...new Set(associations.filter((row) => inScope.has(String(row.contentId))).map((row) => String(row.creatorId)))];
  const creators = creatorIds.length ? await UgcCreator.find({ _id: { $in: creatorIds } }).select('displayName').lean() : [];
  const creatorName = new Map(creators.map((row) => [String(row._id), row.displayName]));
  const previewIds = ids.slice(0, 25);
  const youtubeContent = (await youtubeCards).items;
  const previewDocs = previewIds.length
    ? await UgcContent.find({ _id: { $in: previewIds } }).select('_id platform platformContentId contentType contentTypeAvailability title caption permalink').lean()
    : [];
  const contentById = new Map(previewDocs.map((row) => [String(row._id), row]));
  return {
    ok: true,
    ...coverage,
    eligible,
    scan: { limit: WORKSPACE_SCAN_LIMIT, scanned: content.length, truncated: scanTruncated },
    taxonomy: taxonomyList(),
    filters: {
      platform: filters.platform || null,
      creatorId: filters.creatorId || null,
      genre: filters.genre || null,
      status: filters.status || null,
      publishedFrom: filters.publishedFrom || null,
      publishedTo: filters.publishedTo || null,
      evidenceLevel: filters.evidenceLevel || null,
    },
    influencers: creatorIds.map((id) => ({ id, label: creatorName.get(id) || id })),
    youtubeContent,
    youtubeCategories: await youtubeCategories,
    // A YouTube category can only match YouTube videos, so no other card is in view.
    content: (filters.officialCategory ? [] : previewIds).map((id) => {
      const row = contentById.get(String(id));
      const classification = byContent.get(String(id));
      const title = row && row.title && row.title.availability === 'present' ? row.title.value : null;
      const caption = row && row.caption && row.caption.availability === 'present' ? row.caption.value : null;
      return {
        id: String(id),
        label: title || caption || (row && row.platformContentId) || String(id),
        platform: row ? row.platform : null,
        format: row && row.contentTypeAvailability === 'present' && row.contentType ? row.contentType : 'unknown',
        permalink: row ? publicPermalink(row.permalink, row) : { value: null, availability: 'missing' },
        primaryGenre: classification ? classification.primaryGenre : null,
      };
    }),
  };
}

const QUEUE_READ_LIMIT = 200;

function publicAttemptHistory(attempt) {
  if (!Array.isArray(attempt.attemptHistory)) return [];
  return attempt.attemptHistory.slice(-8).map((entry) => ({
    status: entry && typeof entry.status === 'string' ? entry.status.slice(0, 40) : null,
    at: entry && (entry.snapshotAt || entry.updatedAt || null),
  })).filter((entry) => entry.status);
}

async function readClassificationQueue() {
  // Newest first, so posts queued most recently are never the ones cut off by the read limit.
  const now = new Date();
  const caps = await readYouTubeGenreCapabilities(process.env, now);
  const blocked = await readDeletionBlockedContentIds();
  const notDeleting = blocked.length ? { contentId: { $nin: blocked } } : {};
  const scope = { platform: { $ne: 'youtube' }, ...notDeleting };
  const [instagram, youtube] = await Promise.all([
    UgcClassificationAttempt.find(scope).sort({ createdAt: -1, _id: -1 }).limit(QUEUE_READ_LIMIT).lean(),
    caps.classification ? UgcClassificationAttempt.aggregate([
      { $match: { platform: 'youtube', ...notDeleting } },
      { $lookup: { from: 'ugc_content', localField: 'contentId', foreignField: '_id', as: 'source' } },
      { $match: { 'source.lastObservedAt': { $gt: addCalendarDays(now, -STANDARD_RETENTION_DAYS) }, 'source.deletionLockRef': null } },
      { $sort: { createdAt: -1, _id: -1 } },
      { $facet: { items: [{ $limit: QUEUE_READ_LIMIT }, { $unset: 'source' }], total: [{ $count: 'count' }] } },
    ]) : [],
  ]);
  const attempts = [...instagram, ...(youtube[0]?.items || [])].sort((a, b) => b.createdAt - a.createdAt).slice(0, QUEUE_READ_LIMIT);
  const totalAttempts = await UgcClassificationAttempt.countDocuments(scope) + (youtube[0]?.total[0]?.count || 0);
  // Stored historical Instagram posts that do not have an attempt yet. The dispatcher queues them in bounded batches.
  const awaitingRow = await UgcContent.aggregate([
    { $match: { collectionSource: 'historical_backfill', platform: 'instagram', ...(blocked.length ? { _id: { $nin: blocked } } : {}) } },
    { $lookup: { from: 'ugc_classification_attempts', localField: '_id', foreignField: 'contentId', as: 'attempt', pipeline: [{ $limit: 1 }, { $project: { _id: 1 } }] } },
    { $match: { attempt: { $size: 0 } } },
    { $count: 'count' },
  ]).option({ maxTimeMS: 8000 });
  const awaitingQueue = (awaitingRow[0] && awaitingRow[0].count) || 0;
  const ids = attempts.map((row) => row.contentId);
  const rows = ids.length ? await UgcContentClassification.find({ contentId: { $in: ids }, active: true }).lean() : [];
  const content = ids.length ? await UgcContent.find({ _id: { $in: ids } }).select('caption platformContentId permalink contentType contentTypeAvailability publishedAt publishedAtAvailability durationSeconds lastSourceExecutionId').lean() : [];
  const byContent = new Map(rows.map((row) => [String(row.contentId), row]));
  const contentById = new Map(content.map((row) => [String(row._id), row]));
  const reviewContext = await loadReviewContext(content);
  // Read-only: which gate, if any, is stopping queued posts. A failure here never hides the queue itself.
  let pipeline = null;
  try {
    pipeline = await readPipelineStatus();
  } catch {
    pipeline = null;
  }
  return {
    ok: true,
    liveInference: 'disabled',
    openaiEnabled: false,
    geminiEnabled: false,
    confidenceReviewThreshold: 0.85,
    limit: QUEUE_READ_LIMIT,
    total: totalAttempts,
    truncated: totalAttempts > attempts.length,
    awaitingQueue,
    pipeline,
    items: attempts.map((attempt) => {
      const classification = byContent.get(String(attempt.contentId)) || null;
      const source = contentById.get(String(attempt.contentId));
      const caption = source && source.caption && source.caption.availability === 'present' ? source.caption.value : null;
      const preview = storedReviewPreview(source, reviewContext.get(String(attempt.contentId)) || {}, new Date());
      return {
        attemptId: String(attempt._id),
        contentId: String(attempt.contentId),
        platform: attempt.platform,
        platformContentId: source ? source.platformContentId : attempt.platformContentId,
        contentType: source && source.contentTypeAvailability === 'present' ? source.contentType : null,
        permalink: preview.permalink,
        publishedAt: preview.publishedAt,
        durationSeconds: preview.durationSeconds,
        durationAvailability: preview.durationAvailability,
        likes: preview.likes,
        comments: preview.comments,
        views: preview.views,
        hashtags: preview.hashtags,
        thumbnail: preview.thumbnail,
        carouselThumbnails: preview.carouselThumbnails,
        creators: preview.creators,
        state: publicClassificationState(attempt, classification),
        attemptStatus: attempt.status,
        classificationId: classification ? String(classification._id) : null,
        reviewStatus: classification ? classification.reviewStatus : null,
        primaryGenre: classification ? classification.primaryGenre : null,
        secondaryGenres: classification ? classification.secondaryGenres : [],
        detailedGenre: classification ? classification.detailedGenre || null : null,
        subgenre: classification ? classification.subgenre || null : null,
        contentTitle: classification ? classification.contentTitle || null : null,
        contentSummary: classification ? classification.contentSummary || null : null,
        contentIntent: classification ? classification.contentIntent || null : null,
        topics: classification ? classification.topics || [] : [],
        contentFormat: classification ? classification.contentFormat || null : null,
        language: classification ? classification.language || null : null,
        languages: classification
          ? (classification.languages && classification.languages.length
            ? classification.languages
            : (classification.language ? [classification.language] : []))
          : [],
        keyTakeaways: classification ? classification.keyTakeaways || [] : [],
        confidenceIndicator: classification ? classification.confidenceIndicator : null,
        missingEvidence: classification ? classification.missingEvidence || [] : [],
        modelConfidence: classification ? classification.modelConfidence : null,
        evidenceMode: classification ? classification.evidenceMode : null,
        evidenceCoverage: classification ? classification.evidenceCoverage || null : null,
        explanation: classification ? classification.explanation : null,
        reviewReason: attempt.error && attempt.error.message ? attempt.error.message : (classification && classification.reviewRequired ? 'The stored result needs a person to confirm it.' : null),
        caption,
        influencers: preview.influencers,
        locked: classification ? classification.locked === true : false,
        createdAt: attempt.createdAt ? new Date(attempt.createdAt).toISOString() : null,
        updatedAt: attempt.updatedAt ? new Date(attempt.updatedAt).toISOString() : null,
        attemptCount: Number(attempt.attemptCount || 0),
        failureReason: attempt.failureReason || null,
        error: attempt.error && (attempt.error.code || attempt.error.message)
          ? {
            code: attempt.error.code || null,
            message: attempt.error.message || null,
            retryable: attempt.error.retryable === true,
          }
          : null,
        attemptHistory: publicAttemptHistory(attempt),
        queue: attempt.queueLastCode || attempt.queueNextAt
          ? {
            attempts: Number(attempt.queueAttempts || 0),
            lastCode: attempt.queueLastCode || null,
            lastAt: attempt.queueLastAt ? new Date(attempt.queueLastAt).toISOString() : null,
            nextAt: attempt.queueNextAt ? new Date(attempt.queueNextAt).toISOString() : null,
          }
          : null,
      };
    }),
  };
}

function numericFilter(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function needle(value) {
  return value == null || value === '' ? null : String(value).trim().toLowerCase();
}

function classificationMatchesDiscovery(row, filters, reasons) {
  let matched = true;
  const topic = needle(filters.topic);
  const keyword = needle(filters.keyword);
  const language = needle(filters.language);
  const format = needle(filters.contentFormat);
  const intent = needle(filters.contentIntent);
  const detailed = needle(filters.detailedGenre);
  if (topic) {
    const topics = (row.topics || []).map((item) => String(item).toLowerCase());
    const title = String(row.contentTitle || '').toLowerCase();
    const summary = String(row.contentSummary || '').toLowerCase();
    const hit = topics.some((item) => item.includes(topic)) || title.includes(topic) || summary.includes(topic);
    if (hit) reasons.push({ kind: 'topic', value: filters.topic });
    else matched = false;
  }
  if (keyword) {
    const keywords = (row.keywords || []).map((item) => String(item).toLowerCase());
    const takeaways = (row.keyTakeaways || []).map((item) => String(item).toLowerCase());
    const summary = String(row.contentSummary || '').toLowerCase();
    const hit = keywords.some((item) => item.includes(keyword))
      || takeaways.some((item) => item.includes(keyword))
      || summary.includes(keyword);
    if (hit) reasons.push({ kind: 'keyword', value: filters.keyword });
    else matched = false;
  }
  if (language) {
    const languages = (Array.isArray(row.languages) && row.languages.length
      ? row.languages
      : (row.language ? [row.language] : [])).map((item) => String(item).toLowerCase());
    const hit = languages.some((item) => item === language || item.includes(language));
    if (hit) reasons.push({ kind: 'language', value: filters.language });
    else matched = false;
  }
  if (format) {
    const hit = String(row.contentFormat || '').toLowerCase() === format;
    if (hit) reasons.push({ kind: 'contentFormat', value: filters.contentFormat });
    else matched = false;
  }
  if (intent) {
    const hit = String(row.contentIntent || '').toLowerCase() === intent;
    if (hit) reasons.push({ kind: 'contentIntent', value: filters.contentIntent });
    else matched = false;
  }
  if (detailed) {
    const hit = String(row.detailedGenre || '').toLowerCase().includes(detailed);
    if (hit) reasons.push({ kind: 'detailedGenre', value: filters.detailedGenre });
    else matched = false;
  }
  return matched;
}

const YOUTUBE_AI_FILTERS = ['genre', 'status', 'evidenceLevel', 'language', 'contentIntent', 'detailedGenre', 'dominantGenre', 'secondaryGenre'];

// The stored classification fields creator discovery reads: its filters, its text matching and genre coverage.
const DISCOVERY_CLASSIFICATION_FIELDS = `${COVERAGE_CLASSIFICATION_FIELDS} evidenceMode contentTitle contentSummary keywords keyTakeaways detailedGenre`;
const DISCOVERY_CONTENT_FIELDS = '_id platform contentType collectionSource publishedAt officialCategory lastObservedAt';
const byContentId = (left, right) => {
  const a = String(left.contentId);
  const b = String(right.contentId);
  return a < b ? -1 : a > b ? 1 : 0;
};

// Everything discovery reads about the listed accounts, in a fixed number of batched reads instead of about ten reads
// per account. Each account's associations keep the order its own read returned (content id, from the account index):
// that order picks the example posts and the summation order of the averages.
async function loadDiscoveryEvidence(accounts) {
  const evidence = { followers: new Map(), links: new Map(), content: new Map(), classifications: new Map(), attempts: new Map(), snapshots: new Map(), caps: null };
  if (!accounts.length) return evidence;
  const accountIds = accounts.map((account) => account._id);
  const [followers, links, caps] = await Promise.all([
    UgcAccountMetricSnapshot.aggregate([
      { $match: { accountId: { $in: accountIds } } },
      // The newest observation; equal times keep insertion order, as the single-account read on the history index did.
      { $sort: { accountId: 1, observedAt: -1, _id: 1 } },
      { $group: { _id: '$accountId', latest: { $first: {
        _id: '$_id', observedAt: '$observedAt', followerCount: '$followerCount', subscriberCount: '$subscriberCount',
      } } } },
    ]).option({ allowDiskUse: true, maxTimeMS: 15000 }),
    UgcContentAssociation.find({ accountId: { $in: accountIds } }).select('accountId contentId publishedAt').lean(),
    readYouTubeGenreCapabilities(process.env, new Date()),
  ]);
  evidence.caps = caps;
  for (const row of followers) evidence.followers.set(String(row._id), row.latest);
  for (const id of accountIds) evidence.links.set(String(id), []);
  for (const link of links) evidence.links.get(String(link.accountId))?.push(link);
  for (const list of evidence.links.values()) list.sort(byContentId);
  const contentIds = [...new Map(links.map((link) => [String(link.contentId), link.contentId])).values()];
  const [content, classifications, attempts, snapshots] = await Promise.all([
    mapInChunks(contentIds, (ids) => UgcContent.find({ _id: { $in: ids } }).select(DISCOVERY_CONTENT_FIELDS).lean()),
    mapInChunks(contentIds, (ids) => UgcContentClassification.find({ contentId: { $in: ids }, active: true }).select(DISCOVERY_CLASSIFICATION_FIELDS).lean()),
    mapInChunks(contentIds, (ids) => UgcClassificationAttempt.find({ contentId: { $in: ids } }).select('contentId status reviewRequired queueSource').lean()),
    latestSnapshots(contentIds),
  ]);
  for (const row of content) evidence.content.set(String(row._id), row);
  for (const row of classifications) evidence.classifications.set(String(row.contentId), row);
  for (const row of attempts) evidence.attempts.set(String(row.contentId), row);
  evidence.snapshots = snapshots;
  return evidence;
}

async function discoverInfluencers(filters = {}) {
  const accountQuery = { status: 'active', deletionStatus: null };
  if (filters.platform === 'instagram' || filters.platform === 'youtube') accountQuery.platform = filters.platform;
  if (filters.creatorId && mongoose.Types.ObjectId.isValid(filters.creatorId)) accountQuery.creatorId = filters.creatorId;
  const accounts = await UgcCreatorAccount.find(accountQuery).limit(50).lean();
  const creatorIds = [...new Set(accounts.map((row) => String(row.creatorId)))];
  const creators = creatorIds.length ? await UgcCreator.find({ _id: { $in: creatorIds }, status: 'active' }).select('displayName').lean() : [];
  const activeCreators = new Set(creators.map((row) => String(row._id)));
  const names = new Map(creators.map((row) => [String(row._id), row.displayName]));
  const followerMin = numericFilter(filters.followerMin);
  const followerMax = numericFilter(filters.followerMax);
  const engagementMin = numericFilter(filters.engagementMin);
  const coverageMin = numericFilter(filters.coverageMin);
  const freshnessHours = numericFilter(filters.freshnessHours);
  const hasScopeFilters = Boolean(
    filters.publishedFrom
    || filters.publishedTo
    || filters.genre
    || filters.status
    || filters.evidenceLevel,
  );
  const hasContentFilters = Boolean(
    needle(filters.topic)
    || needle(filters.keyword)
    || needle(filters.language)
    || needle(filters.contentFormat)
    || needle(filters.contentIntent)
    || needle(filters.detailedGenre)
    || filters.genre
    || filters.status
    || filters.evidenceLevel
    || filters.publishedFrom
    || filters.publishedTo,
  );
  const avgViewsMin = numericFilter(filters.avgViewsMin);
  const avgViewsMax = numericFilter(filters.avgViewsMax);
  const postsPerDayMin = numericFilter(filters.postsPerDayMin);
  const now = filters.now ? new Date(filters.now) : new Date();
  const listed = accounts.filter((account) => activeCreators.has(String(account.creatorId)));
  // YouTube: official categories and text are answered from stored videos. AI genre, status, evidence, language,
  // intent and subgenre filters are answered from the AI classifications, exactly as for Instagram, and only
  // while the recorded YouTube approval allows categorization. Official categories never stand in for AI genres.
  const youtubeAiFilters = YOUTUBE_AI_FILTERS.some((key) => filters[key]);
  const youtubeAiAllowed = youtubeAiFilters && listed.some((account) => account.platform === 'youtube')
    && (await readYouTubeGenreCapabilities(process.env, now)).classification;
  const storedYouTube = listed.filter((account) => account.platform === 'youtube' && !youtubeAiFilters);
  const analysed = listed.filter((account) => (account.platform === 'youtube' ? youtubeAiAllowed : !filters.officialCategory));
  const [youtubeVideos, evidence] = await Promise.all([
    readYouTubeDiscoveryForAccounts(filters, storedYouTube.map((account) => account._id)),
    loadDiscoveryEvidence(analysed),
  ]);
  const preloaded = {
    caps: evidence.caps, content: evidence.content, classifications: evidence.classifications, attempts: evidence.attempts, snapshots: evidence.snapshots,
  };
  const results = [];
  const linkTargets = [];
  for (const account of listed) {
    const youtubeAiPath = account.platform === 'youtube' && youtubeAiFilters;
    if (youtubeAiPath && !youtubeAiAllowed) continue;
    if (account.platform === 'youtube' && !youtubeAiPath) {
      const videos = youtubeVideos.get(String(account._id));
      if (videos && videos.total) {
        results.push({
          creatorId: String(account.creatorId),
          accountId: String(account._id),
          displayName: names.get(String(account.creatorId)) || null,
          platform: 'youtube',
          matchedPosts: videos.total,
          matchedContent: videos.items,
          matchReasons: videos.reasons,
          liveInference: 'disabled',
        });
      }
      continue;
    }
    if (filters.officialCategory && account.platform !== 'youtube') continue;
    const follower = evidence.followers.get(String(account._id)) || null;
    const audience = account.platform === 'youtube' ? follower && follower.subscriberCount : follower && follower.followerCount;
    const associations = evidence.links.get(String(account._id)) || [];
    let contentIds = associations.map((row) => row.contentId);
    const contentDocs = contentIds.map((id) => evidence.content.get(String(id))).filter(Boolean);
    const accountContentById = new Map(contentDocs.map((row) => [String(row._id), row]));
    const published = contentDocs.filter((row) => row.publishedAt != null);
    if (filters.publishedFrom || filters.publishedTo) {
      contentIds = contentIds.filter((id) => withinRange(accountContentById.get(String(id))?.publishedAt, filters.publishedFrom, filters.publishedTo));
    }
    if (filters.officialCategory && account.platform === 'youtube') {
      // Supplementary metadata narrows the set; the genre below still comes from the AI classification.
      const wanted = String(filters.officialCategory);
      contentIds = contentIds.filter((id) => {
        const category = accountContentById.get(String(id))?.officialCategory;
        const label = category && category.source === 'youtube' && typeof category.label === 'string' ? category.label : '';
        return wanted === 'Category unavailable' ? label === '' : label === wanted;
      });
    }
    const allClassifications = contentIds.map((id) => evidence.classifications.get(String(id))).filter(Boolean);
    const allAttempts = filters.status ? contentIds.map((id) => evidence.attempts.get(String(id))).filter(Boolean) : [];
    const classByContent = new Map(allClassifications.map((row) => [String(row.contentId), row]));
    const attemptByContent = new Map(allAttempts.map((row) => [String(row.contentId), row]));
    if (filters.evidenceLevel) {
      contentIds = contentIds.filter((id) => {
        const row = classByContent.get(String(id));
        return row && row.evidenceMode === filters.evidenceLevel;
      });
    }
    if (filters.genre) {
      contentIds = contentIds.filter((id) => {
        const row = classByContent.get(String(id));
        return row && (row.primaryGenre === filters.genre || (row.secondaryGenres || []).includes(filters.genre));
      });
    }
    if (filters.status) {
      contentIds = contentIds.filter((id) => matchesClassificationStatus(
        filters.status,
        classByContent.get(String(id)),
        attemptByContent.get(String(id)),
        accountContentById.get(String(id)),
      ));
    }
    if (hasScopeFilters && contentIds.length === 0) continue;

    const scoped = new Set(contentIds.map(String));
    const scopedAssociations = associations.filter((row) => scoped.has(String(row.contentId)));
    const scopedContentDocs = contentIds.map((id) => accountContentById.get(String(id))).filter(Boolean);
    // Without scope filters this is the account's own genre coverage (readAccountGenreCoverage), from the same rows.
    const coverage = hasScopeFilters
      ? await coverageFor(contentIds, scopedAssociations, audience, account.platform, scopedContentDocs, preloaded)
      : await coverageFor(associations.map((row) => row.contentId), associations, audience, account.platform, null, preloaded);
    const matchReasons = [];
    const matchedContent = [];
    let matchedPosts = 0;
    if (hasContentFilters) {
      for (const id of contentIds) {
        const row = classByContent.get(String(id));
        const reasons = [];
        const textFilterActive = Boolean(
          needle(filters.topic)
          || needle(filters.keyword)
          || needle(filters.language)
          || needle(filters.contentFormat)
          || needle(filters.contentIntent)
          || needle(filters.detailedGenre),
        );
        const matches = textFilterActive
          ? (row ? classificationMatchesDiscovery(row, filters, reasons) : false)
          : true;
        if (matches) {
          if (filters.genre) reasons.push({ kind: 'genre', value: filters.genre });
          if (filters.status) reasons.push({ kind: 'status', value: filters.status });
          if (filters.evidenceLevel) reasons.push({ kind: 'evidenceLevel', value: filters.evidenceLevel });
          matchedPosts += 1;
          if (matchedContent.length < 5) {
            matchedContent.push({ contentId: String(id), reasons: reasons.slice(0, 6) });
          }
          for (const reason of reasons) {
            if (!matchReasons.some((item) => item.kind === reason.kind && item.value === reason.value)) {
              matchReasons.push(reason);
            }
          }
        }
      }
    }
    for (const row of matchedContent) linkTargets.push({ row, platform: account.platform });
    const items = contentIds.map((id) => ({ snapshot: evidence.snapshots.get(String(id)) || null }));
    const rate = engagement(items, audience, account.platform === 'youtube' ? 'subscriber_based' : 'follower_based');
    const viewValues = items
      .map((item) => item.snapshot && item.snapshot.viewCount)
      .filter((metric) => metric && (metric.availability === 'present' || metric.availability === 'zero') && Number.isFinite(metric.value))
      .map((metric) => metric.value);
    const averageViews = viewValues.length
      ? viewValues.reduce((sum, value) => sum + value, 0) / viewValues.length
      : null;
    const scopedPublished = published.filter((row) => scoped.has(String(row._id)));
    const publishedAtValues = scopedPublished.map((row) => row.publishedAt).filter(Boolean).sort((a, b) => new Date(a) - new Date(b));
    const frequency = postingFrequency({
      count: publishedAtValues.length,
      earliest: publishedAtValues[0] || null,
      latest: publishedAtValues[publishedAtValues.length - 1] || null,
    });
    const observedAt = follower ? follower.observedAt : null;
    const ageHours = observedAt ? (now.getTime() - new Date(observedAt).getTime()) / 3600000 : null;
    let fit = { fit: 'insufficient_data', strong: false, reason: 'no_stored_classification' };
    const classified = coverage.sample ? coverage.sample.classified : 0;
    const dominant = coverage.dominant && coverage.dominant.genre;
    const secondary = new Set((coverage.secondary || []).map((item) => item.genre));
    if (classified === 0) fit = { fit: 'insufficient_data', strong: false, reason: 'no_stored_classification' };
    else if (classified < 5) fit = { fit: 'insufficient_data', strong: false, reason: classified === 1 ? 'one_post_is_not_a_strong_fit' : 'sample_below_minimum' };
    else if (!coverage.dominant || coverage.dominant.status !== 'present') fit = { fit: 'insufficient_data', strong: false, reason: 'insufficient_sample' };
    else fit = { fit: 'match', strong: true, reason: null };
    if (filters.dominantGenre && dominant !== filters.dominantGenre && fit.fit === 'match') fit = { fit: 'not_a_match', strong: false, reason: 'dominant_genre' };
    if (filters.secondaryGenre && !secondary.has(filters.secondaryGenre) && fit.fit === 'match') fit = { fit: 'not_a_match', strong: false, reason: 'secondary_genre' };
    if (hasContentFilters) {
      if (matchedPosts === 0) {
        if (fit.fit === 'match') fit = { fit: 'not_a_match', strong: false, reason: 'content_filters' };
        else if (fit.fit === 'insufficient_data') fit = { fit: 'not_a_match', strong: false, reason: 'content_filters' };
      } else if (fit.fit === 'match') {
        matchReasons.push({ kind: 'matched_posts', value: matchedPosts });
      }
    }
    if ((followerMin != null || followerMax != null) && (!audience || (audience.availability !== 'present' && audience.availability !== 'zero'))) {
      fit = { fit: 'insufficient_data', strong: false, reason: 'follower_data_missing' };
    } else if (audience && (audience.availability === 'present' || audience.availability === 'zero')) {
      if (followerMin != null && audience.value < followerMin) fit = { fit: 'not_a_match', strong: false, reason: 'follower_range' };
      if (followerMax != null && audience.value > followerMax) fit = { fit: 'not_a_match', strong: false, reason: 'follower_range' };
    }
    if (engagementMin != null) {
      const value = rate && rate.meanOfIndividualRates && rate.meanOfIndividualRates.status === 'present' ? rate.meanOfIndividualRates.value : null;
      if (value == null) fit = { fit: 'insufficient_data', strong: false, reason: 'engagement_data_missing' };
      else if (value < engagementMin && fit.fit === 'match') fit = { fit: 'not_a_match', strong: false, reason: 'engagement' };
    }
    if (coverageMin != null && coverage.sample && coverage.sample.content > 0) {
      const ratio = coverage.sample.classified / coverage.sample.content;
      if (ratio < coverageMin && fit.fit === 'match') fit = { fit: 'not_a_match', strong: false, reason: 'coverage' };
    }
    if (freshnessHours != null) {
      if (ageHours == null) fit = { fit: 'insufficient_data', strong: false, reason: 'freshness_unknown' };
      else if (ageHours > freshnessHours && fit.fit === 'match') fit = { fit: 'not_a_match', strong: false, reason: 'stale' };
    }
    if (avgViewsMin != null || avgViewsMax != null) {
      if (averageViews == null) fit = { fit: 'insufficient_data', strong: false, reason: 'avg_views_missing' };
      else {
        if (avgViewsMin != null && averageViews < avgViewsMin) fit = { fit: 'not_a_match', strong: false, reason: 'avg_views_range' };
        if (avgViewsMax != null && averageViews > avgViewsMax) fit = { fit: 'not_a_match', strong: false, reason: 'avg_views_range' };
      }
    }
    if (postsPerDayMin != null) {
      const postsPerWeek = frequency && frequency.status === 'present' && Number.isFinite(frequency.postsPerWeek)
        ? frequency.postsPerWeek
        : null;
      const postsPerDay = postsPerWeek == null ? null : postsPerWeek / 7;
      if (postsPerDay == null) fit = { fit: 'insufficient_data', strong: false, reason: 'posting_frequency_missing' };
      else if (postsPerDay < postsPerDayMin && fit.fit === 'match') fit = { fit: 'not_a_match', strong: false, reason: 'posting_frequency' };
    }
    results.push({
      creatorId: String(account.creatorId),
      accountId: String(account._id),
      displayName: names.get(String(account.creatorId)) || null,
      platform: account.platform,
      followers: audience || { availability: 'missing', value: null },
      engagement: rate,
      averageViews: averageViews == null ? { availability: 'missing', value: null } : { availability: 'present', value: averageViews, sampleSize: viewValues.length },
      postingFrequency: frequency,
      observedAt,
      coverage: coverage.sample,
      dominant: coverage.dominant || null,
      secondary: coverage.secondary || [],
      matchedPosts: hasContentFilters ? matchedPosts : null,
      matchedContent: hasContentFilters ? matchedContent : [],
      matchReasons: hasContentFilters ? matchReasons : [],
      matchingMode: 'keyword_exact',
      matchingNote: 'Deterministic keyword/exact field matching over stored classifications. Not semantic search.',
      ...fit,
      liveInference: 'disabled',
    });
  }
  if (linkTargets.length) {
    const links = await loadLinkSummaries(linkTargets.map((target) => target.row.contentId));
    for (const { row, platform } of linkTargets) {
      const summary = links.get(row.contentId);
      row.platform = summary ? summary.platform : platform;
      row.format = summary ? summary.format : 'unknown';
      row.permalink = summary ? summary.permalink : { value: null, availability: 'missing' };
    }
  }
  return {
    ok: true,
    liveInference: 'disabled',
    matchingMode: 'keyword_exact',
    matchingNote: 'Deterministic keyword/exact field matching over stored classifications. Not semantic search.',
    influencers: results,
  };
}

module.exports = {
  readAccountGenreCoverage,
  readCreatorGenreCoverage,
  readScopedGenreCoverage,
  readContentIntelligence,
  readGenreWorkspace,
  readClassificationQueue,
  discoverInfluencers,
};
