'use strict';

const mongoose = require('mongoose');
const Account = require('../../../models/UgcCreatorAccount');
const Creator = require('../../../models/UgcCreator');
const Association = require('../../../models/UgcContentAssociation');
const Content = require('../../../models/UgcContent');
const Snapshot = require('../../../models/UgcContentMetricSnapshot');
const AccountSnapshot = require('../../../models/UgcAccountMetricSnapshot');
const Classification = require('../../../models/UgcContentClassification');
const { normalizeQuery } = require('./index');
const { RELATIONSHIPS } = require('./load');
const { contentCard, engagementReport } = require('./present');
const { addCalendarDays, STANDARD_RETENTION_DAYS } = require('../policy/retention');
const { loadThumbnails } = require('../classification/reviewPreview');
const { readStudioBatched, metric, regex, localDate, bounds } = require('./contentStudioBatched');

const CLASSIFIABLE_FORMATS = ['reel', 'video', 'carousel', 'image'];
const UNCATEGORIZED = 'Category unavailable';
const ACTIVITY = ['published', 'collected', 'updated', 'classified', 'awaiting'];
const MODES = ACTIVITY.slice(0, 4);
const SORTS = ['publishedAt', 'oldest', 'observed', 'likes', 'comments', 'views'];
// Database time limit for the studio query. Configurable, bounded below the 60 s function limit.
const STUDIO_MAX_TIME_MS = Math.min(45000, Math.max(5000, Number.parseInt(process.env.UGC_STUDIO_MAX_TIME_MS, 10) || 25000));
const FIELDS = { likes: 'likeCount', views: 'viewCount', comments: 'commentCount' };
const lookup = (model, localField, foreignField, as, pipeline) => ({
  $lookup: { from: model.collection.name, localField, foreignField, as, pipeline },
});
const calendarKey = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value || '') && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;

function dateWindow(from, to) {
  return {
    ...(from ? { $gte: new Date(from) } : {}),
    ...(to ? { $lte: new Date(to) } : {}),
  };
}

function timestampMatch(field, range) {
  return { [field]: { $type: 'date', ...range } };
}

function snapshotRead(cutoff, activityRange) {
  const within = Object.entries(activityRange).map(([operator, value]) => ({ [operator]: ['$observedAt', value] }));
  return [
    { $match: { observedAt: { $lte: cutoff } } },
    { $project: { observedAt: 1, likeCount: 1, commentCount: 1, viewCount: 1, playCount: 1 } },
    { $group: {
      _id: null,
      latest: { $topN: { n: 2, sortBy: { observedAt: -1, _id: -1 }, output: '$$ROOT' } },
      firstMetricAt: { $min: '$observedAt' },
      updatedAtStored: { $max: { $cond: [within.length ? { $and: within } : true, '$observedAt', null] } },
    } },
  ];
}


// Accounts and creators are few, so the eligible ones are read once and attached to each association from memory
// instead of two $lookup stages per row. Falls back to the lookups when there are too many to embed.
const MAX_RESOLVED_ACCOUNTS = 1500;
async function resolveEligibleAccounts(input, query, accountIds = null) {
  const filter = { status: 'active', deletionStatus: null, 'verification.publicAccessibility': { $ne: 'restricted' } };
  for (const [key, field] of [['accountId', '_id'], ['creatorId', 'creatorId']]) {
    if (input[key]) filter[field] = new mongoose.Types.ObjectId(input[key]);
  }
  if (accountIds) {
    filter._id = { $in: accountIds.map((id) => new mongoose.Types.ObjectId(String(id)))
      .filter((id) => !input.accountId || String(id) === String(input.accountId)) };
  }
  if (query.platform) filter.platform = query.platform;
  const accounts = await Account.find(filter).select('creatorId platform handle').limit(MAX_RESOLVED_ACCOUNTS + 1).lean();
  if (accounts.length > MAX_RESOLVED_ACCOUNTS) return null;
  const creators = await Creator.find({ _id: { $in: [...new Set(accounts.map((row) => row.creatorId))] }, status: 'active' }).select('displayName').lean();
  const names = new Map(creators.map((row) => [String(row._id), row]));
  const usable = accounts.filter((row) => names.has(String(row.creatorId)));
  return usable.map((row) => ({ account: { _id: row._id, creatorId: row.creatorId, platform: row.platform, handle: row.handle },
    creator: { _id: names.get(String(row.creatorId))._id, displayName: names.get(String(row.creatorId)).displayName } }));
}

function resolvedAccounts(resolved, platform) {
  const rows = resolved.filter((row) => row.account.platform === platform);
  return [
    { $match: { accountId: { $in: rows.map((row) => row.account._id) } } },
    { $set: { slot: { $indexOfArray: [rows.map((row) => row.account._id), '$accountId'] } } },
    { $set: { account: { $arrayElemAt: [rows.map((row) => row.account), '$slot'] }, creator: { $arrayElemAt: [rows.map((row) => row.creator), '$slot'] } } },
    { $unset: 'slot' },
  ];
}

function makePipeline(input, query, resolved = null) {
  const accountFilter = { status: 'active', deletionStatus: null, 'verification.publicAccessibility': { $ne: 'restricted' } };
  for (const [key, field] of [['accountId', '_id'], ['creatorId', 'creatorId']]) {
    if (input[key]) accountFilter[field] = new mongoose.Types.ObjectId(input[key]);
  }
  if (query.platform) accountFilter.platform = query.platform;
  const retention = addCalendarDays(query.now, -STANDARD_RETENTION_DAYS);
  const ownership = RELATIONSHIPS[query.ownership];
  const classification = [
    { $match: { active: true, ...(!query.youtubeGenre ? { platform: { $ne: 'youtube' } } : {}), $or: [{ classifiedAt: null }, { classifiedAt: { $lte: query.observedAt } }] } },
    { $sort: { classifiedAt: -1, _id: -1 } }, { $limit: 1 },
    { $project: { status: 1, reviewStatus: 1, primaryGenre: 1, secondaryGenres: 1, detailedGenre: 1, subgenre: 1, topics: 1, language: 1,
      languages: 1, contentTitle: 1, contentIntent: 1, evidenceMode: 1, classifiedAt: 1,
      reviewedAt: { $max: { $map: {
        input: { $filter: { input: { $ifNull: ['$corrections', []] }, as: 'entry', cond: { $lte: ['$$entry.at', query.observedAt] } } },
        as: 'entry', in: '$$entry.at',
      } } },
    } },
  ];
  const activityRange = dateWindow(input.activityFrom, input.activityTo);
  const matches = {};
  for (const field of ['primaryGenre', 'secondaryGenre', 'detailedGenre', 'reviewStatus', 'contentIntent', 'evidenceMode']) {
    if (input[field]) matches['classification.' + (field === 'secondaryGenre' ? 'secondaryGenres' : field)] = input[field];
  }
  if (input.language) matches.$or = [{ 'classification.language': regex(input.language) }, { 'classification.languages': regex(input.language) }];
  if (input.topic) matches['classification.topics'] = regex(input.topic);
  if (input.classificationStatus) {
    if (input.classificationStatus === 'not_classified') matches.classification = null;
    else matches['classification.status'] = input.classificationStatus;
  }
  if (Object.keys(matches).length && !query.youtubeGenre) matches.platform = 'instagram';
  if (input.officialCategory) {
    const current = {
      'content.officialCategory.source': 'youtube',
      'content.officialCategory.retrievedAt': { $gt: retention },
    };
    if (input.officialCategory === UNCATEGORIZED) {
      matches.platform = 'youtube';
      matches.$nor = [{ ...current, 'content.officialCategory.label': { $type: 'string', $ne: '' } }];
    } else {
      Object.assign(matches, current, { 'content.officialCategory.label': input.officialCategory });
    }
  }
  if (query.format) matches.format = query.format;
  if (input.undated === 'true') matches['content.publishedAt'] = null;
  // The two platforms read different data, so each gets its own path and they are combined with $unionWith.
  // A $lookup runs once per row even when it finds nothing, so YouTube rows skip the Instagram-only snapshot
  // aggregation (activity windows) and, unless approved genre classification is on, the classification lookup.
  const association = (platform) => [
    { $match: { platform, ...(ownership ? { relationship: { $in: ownership } } : {}) } },
    ...(resolved ? resolvedAccounts(resolved, platform) : [
      lookup(Account, 'accountId', '_id', 'account', [{ $match: { ...accountFilter, platform } }, { $project: { creatorId: 1, platform: 1, handle: 1 } }]),
      { $unwind: '$account' },
      lookup(Creator, 'account.creatorId', '_id', 'creator', [{ $match: { status: 'active' } }, { $project: { displayName: 1 } }]),
      { $unwind: '$creator' },
    ]),
    { $set: { preference: { $cond: [{ $eq: ['$relationship', 'owned'] }, 0, 1] } } },
    { $sort: { contentId: 1, preference: 1, accountId: 1 } },
    { $group: { _id: '$contentId', association: { $first: { relationship: '$relationship', relationshipEvidence: '$relationshipEvidence' } },
      platform: { $first: '$platform' }, account: { $first: '$account' }, creator: { $first: '$creator' },
      creators: { $addToSet: '$creator._id' }, handles: { $addToSet: '$account.handle' }, names: { $addToSet: '$creator.displayName' } } },
    lookup(Content, '_id', '_id', 'content', [{ $match: {
      platform,
      ...(query.publishedFrom || query.publishedTo ? timestampMatch('publishedAt', bounds(query.publishedFrom, query.publishedTo)) : {}),
      $and: [
        { $or: [{ publishedAt: null }, { publishedAt: { $lte: query.observedAt } }] },
        { $or: [{ platform: { $ne: 'youtube' } }, { lastObservedAt: { $gt: retention } }] },
      ],
    } }, { $project: { platform: 1, platformContentId: 1, title: 1, caption: 1, description: 1, permalink: 1, permalinkSource: 1,
      officialCategory: 1, nativeMetadata: 1, publishedAt: 1, durationSeconds: 1, contentType: 1, contentTypeAvailability: 1, createdAt: 1, lastSourceExecutionId: 1 } }]),
    { $unwind: '$content' },
  ];
  const instagramPath = [
    ...association('instagram'),
    lookup(Snapshot, '_id', 'contentId', 'observations', snapshotRead(query.observedAt, activityRange)),
    lookup(Classification, '_id', 'contentId', 'classification', classification),
    { $unwind: '$observations' },
    { $set: { snapshot: { $first: '$observations.latest' }, previous: { $arrayElemAt: ['$observations.latest', 1] },
      updatedAtStored: '$observations.updatedAtStored', firstMetricAt: '$observations.firstMetricAt',
      classification: { $ifNull: [{ $first: '$classification' }, null] },
      format: { $cond: [{ $eq: ['$content.contentTypeAvailability', 'present'] }, { $ifNull: ['$content.contentType', 'unknown'] }, 'unknown'] } } },
  ];
  const youtubePath = [
    ...association('youtube'),
    // Two latest observations by index. YouTube has no activity windows, so no per-video aggregation is needed.
    lookup(Snapshot, '_id', 'contentId', 'observations', [
      { $match: { observedAt: { $lte: query.observedAt } } },
      { $sort: { observedAt: -1, _id: -1 } }, { $limit: 2 },
      { $project: { observedAt: 1, likeCount: 1, commentCount: 1, viewCount: 1, playCount: 1 } },
    ]),
    ...(query.youtubeGenre ? [lookup(Classification, '_id', 'contentId', 'classification', classification)] : []),
    { $match: { 'observations.0': { $exists: true } } },
    { $set: { snapshot: { $first: '$observations' }, previous: { $arrayElemAt: ['$observations', 1] },
      updatedAtStored: null, firstMetricAt: null,
      classification: query.youtubeGenre ? { $ifNull: [{ $first: '$classification' }, null] } : null,
      format: { $cond: [{ $eq: ['$content.contentTypeAvailability', 'present'] }, { $ifNull: ['$content.contentType', 'unknown'] }, 'unknown'] } } },
    { $unset: 'observations' },
  ];
  const stages = [
    ...(query.platform === 'youtube' ? youtubePath : [
      ...instagramPath,
      ...(query.platform === 'instagram' ? [] : [{ $unionWith: { coll: Association.collection.name, pipeline: youtubePath } }]),
    ]),
    { $match: { 'snapshot.observedAt': { $exists: true }, $or: [{ platform: 'instagram' }, { 'snapshot.observedAt': { $gt: retention } }] } },
    { $match: matches },
  ];
  if (input.q) {
    const needle = regex(input.q);
    stages.push({ $match: { $or: ['content.title.value', 'content.caption.value', 'classification.contentTitle', 'classification.topics', 'names',
      ...(query.platform === 'instagram' ? ['handles'] : [])].map((field) => ({ [field]: needle })) } });
  }
  const metricFilters = {};
  for (const [key, field, operator] of [['minLikes', 'likes', '$gte'], ['maxLikes', 'likes', '$lte'], ['minViews', 'views', '$gte'], ['minComments', 'comments', '$gte']]) {
    if (input[key] != null) metricFilters[field] = { ...metricFilters[field], $type: 'number', [operator]: Number(input[key]) };
  }
  stages.push({ $set: Object.fromEntries(Object.entries(FIELDS).map(([name, field]) => [
    name, { $cond: [{ $eq: ['$platform', 'instagram'] }, metric('snapshot.' + field), null] },
  ])) });
  if (Object.keys(metricFilters).length) stages.push({ $match: metricFilters });
  stages.push(
    { $set: { classified: { $eq: ['$classification.status', 'classified'] }, firstCollected: '$content.createdAt' } },
    { $set: {
      updatedEligible: { $and: [{ $ne: [{ $ifNull: ['$updatedAtStored', null] }, null] }, { $gt: ['$updatedAtStored', '$firstMetricAt'] }, { $gt: ['$updatedAtStored', '$firstCollected'] }] },
      awaitingEligible: { $and: [{ $eq: ['$classification', null] }, { $eq: ['$platform', 'instagram'] }, { $in: ['$format', CLASSIFIABLE_FORMATS] }] },
    } },
  );
  return { stages, activityRange };
}

function valid(input) {
  return (!input.officialCategory || (typeof input.officialCategory === 'string' && input.officialCategory.length <= 120))
    && ['accountId', 'creatorId'].every((key) => !input[key] || mongoose.isObjectIdOrHexString(input[key]))
    && ['activityFrom', 'activityTo'].every((key) => !input[key] || Number.isFinite(Date.parse(input[key])))
    && (!input.activityFrom || !input.activityTo || Date.parse(input.activityFrom) <= Date.parse(input.activityTo))
    && ['day', 'calendarFrom', 'calendarTo'].every((key) => !input[key] || calendarKey(input[key]))
    && (!input.calendarFrom || !input.calendarTo || (input.calendarFrom <= input.calendarTo
      && Date.parse(input.calendarTo) - Date.parse(input.calendarFrom) <= 42 * 86400000))
    && (!input.activity || ACTIVITY.includes(input.activity))
    && (!input.mode || MODES.includes(input.mode))
    && ['minLikes', 'maxLikes', 'minViews', 'minComments'].every((key) => input[key] == null || /^\d+$/.test(input[key]) && Number.isSafeInteger(Number(input[key])));
}

// Category names that stored, unexpired YouTube videos carry. The dropdown offers only what the selected creator or
// account actually has. A plain indexed read: callers that only need the list must not run the studio aggregation.
async function readOfficialCategories({ creatorId, accountId, now = new Date() } = {}) {
  const retained = addCalendarDays(now, -STANDARD_RETENTION_DAYS);
  const owners = creatorId || accountId ? await Account.distinct('platformAccountId', {
    platform: 'youtube', status: 'active',
    ...(accountId ? { _id: accountId } : {}), ...(creatorId ? { creatorId } : {}),
  }) : null;
  return (await Content.distinct('officialCategory.label', {
    ...(owners ? { ownerPlatformAccountId: { $in: owners.filter(Boolean) } } : {}),
    platform: 'youtube', lastObservedAt: { $gt: retained },
    'officialCategory.source': 'youtube', 'officialCategory.retrievedAt': { $gt: retained },
  })).filter(Boolean).sort((left, right) => left.localeCompare(right));
}

// Which engine answers a studio read. The batched engine is the default; the aggregation remains for account sets too
// large to resolve in memory and can be forced with UGC_STUDIO_ENGINE=aggregate. Both return the same $facet shape.
function studioEngine(resolved, env = process.env) {
  return resolved && env.UGC_STUDIO_ENGINE !== 'aggregate' ? 'batched' : 'aggregate';
}

async function readStudioAggregate({ input, query, resolved, terms, retention, sort, growthKey, relative, mode, from, calendar, dayBounds, maxTimeMS }) {
  const { stages, activityRange } = makePipeline(input, query, resolved);
  // Internal stored-field text matching for creator discovery. Expired metadata never matches.
  for (const term of terms) {
    const needle = regex(term);
    stages.push({ $match: { $or: [
      { 'content.title.value': needle },
      { 'content.officialCategory.label': needle, 'content.officialCategory.retrievedAt': { $gt: retention } },
      { 'content.nativeMetadata.tags': needle, 'content.nativeMetadata.retrievedAt': { $gt: retention } },
      { 'content.nativeMetadata.topics': needle, 'content.nativeMetadata.retrievedAt': { $gt: retention } },
    ] } });
  }
  const activityMatches = {
    published: timestampMatch('content.publishedAt', activityRange),
    collected: timestampMatch('firstCollected', activityRange),
    updated: { updatedEligible: true },
    classified: { classified: true, ...timestampMatch('classification.classifiedAt', activityRange) },
    awaiting: { awaitingEligible: true, ...timestampMatch('firstCollected', activityRange) },
  };
  // Count sorts order both platforms by the reported count. YouTube stays out of growth, calendars and count filters.
  const sortPaths = { publishedAt: '$content.publishedAt', oldest: '$content.publishedAt', observed: '$snapshot.observedAt',
    likes: metric('snapshot.likeCount'), comments: metric('snapshot.commentCount'), views: metric('snapshot.viewCount') };
  const previousValue = growthKey ? metric('previous.' + FIELDS[growthKey]) : null;
  const change = { $subtract: ['$' + growthKey, previousValue] };
  const ranking = growthKey ? { $cond: [{ $and: [
    { $isNumber: '$' + growthKey }, { $isNumber: previousValue },
    { $lt: ['$previous.observedAt', '$snapshot.observedAt'] },
    ...(relative ? [{ $gt: [previousValue, 0] }] : []),
  ] }, relative ? { $divide: [change, previousValue] } : change, null] } : sortPaths[sort];
  const basis = { published: '$content.publishedAt', collected: '$firstCollected', updated: '$snapshot.observedAt', classified: '$classification.classifiedAt' }[mode];
  const active = input.activity ? [{ $match: { platform: 'instagram', ...activityMatches[input.activity] } }] : [];
  const modeStages = mode === 'updated' && calendar ? [
    lookup(Snapshot, '_id', 'contentId', 'days', [
      { $match: { observedAt: { $lte: query.observedAt, $gte: new Date(+new Date(from) - 86400000) } } },
      { $set: { day: localDate('$observedAt', query.timezone) } },
      { $match: { day: dayBounds } },
      { $group: { _id: '$day', observedAt: { $max: '$observedAt' } } },
    ]),
    { $set: { days: { $filter: { input: '$days', as: 'day', cond: { $and: [{ $gt: ['$$day.observedAt', '$firstCollected'] }, { $gt: ['$$day.observedAt', '$firstMetricAt'] }] } } } } },
    { $set: { days: '$days._id' } },
  ] : [
    { $set: { days: [{ $cond: [mode === 'classified' ? '$classified' : true, localDate(basis, query.timezone), null] }] } },
  ];
  if (calendar) stages.push(...modeStages);
  stages.push({ $set: { rank: ranking } });
  if (growthKey) stages.push({ $match: { rank: { $type: 'number' } } });
  const pageFilter = [
    ...active,
    ...(input.day ? [{ $match: { platform: 'instagram', days: input.day } }] : []),
    { $set: { ranked: { $ne: [{ $ifNull: ['$rank', null] }, null] } } },
  ];
  const counts = Object.fromEntries(ACTIVITY.map((key) => [key, [{ $match: { platform: 'instagram', ...activityMatches[key] } }, { $count: 'total' }]]));
  const [result] = await Association.aggregate([...stages, { $facet: {
    ...counts,
    publishingCreators: [...active, { $match: { platform: 'instagram', 'content.publishedAt': { $type: 'date' } } }, { $unwind: '$creators' },
      { $group: { _id: '$creators' } }, { $count: 'total' }],
    newCreators: [{ $match: { platform: 'instagram', ...activityMatches.published } }, { $unwind: '$creators' }, { $group: { _id: '$creators' } }, { $count: 'total' }],
    summary: [...active, { $group: {
      _id: null, matching: { $sum: 1 }, instagram: { $sum: { $cond: [{ $eq: ['$platform', 'instagram'] }, 1, 0] } },
      youtube: { $sum: { $cond: [{ $eq: ['$platform', 'youtube'] }, 1, 0] } },
      published: { $sum: { $cond: [{ $and: [{ $eq: ['$platform', 'instagram'] }, { $eq: [{ $type: '$content.publishedAt' }, 'date'] }] }, 1, 0] } },
      classified: { $sum: { $cond: ['$classified', 1, 0] } },
    } }],
    days: calendar ? [...active, { $match: { platform: 'instagram' } }, { $unwind: '$days' }, { $match: { days: dayBounds } },
      { $sort: { 'content.publishedAt': -1, _id: 1 } }, { $group: { _id: '$days', count: { $sum: 1 },
        preview: { $first: { title: '$content.title.value', id: '$_id', creator: '$creator.displayName', publishedAt: '$content.publishedAt' } },
      } }, { $sort: { _id: 1 } }] : [{ $limit: 1 }, { $match: { _id: null } }],
    pageTotal: [...pageFilter, { $count: 'total' }],
    items: [...pageFilter, { $sort: { ranked: -1, rank: sort === 'oldest' ? 1 : -1, _id: 1 } },
      { $skip: (query.page - 1) * query.pageSize }, { $limit: query.pageSize },
      lookup(AccountSnapshot, 'account._id', 'accountId', 'audience', [
        { $match: { platform: 'instagram', observedAt: { $lte: query.observedAt } } },
        { $sort: { observedAt: -1, _id: -1 } }, { $limit: 1 }, { $project: { observedAt: 1, followerCount: 1, handle: 1 } },
      ]),
      { $project: { content: 1, snapshot: 1, previous: 1, classification: 1, association: 1, account: 1, creator: 1, platform: 1, firstCollected: 1, updatedEligible: 1, awaitingEligible: 1, audience: { $first: '$audience' } } },
    ],
  } }]).allowDiskUse(true).option({ maxTimeMS });
  return result;
}

// Validates a studio request and resolves its eligible accounts: { ok: false, code, message } or { ok: true, plan }.
async function planStudio(input, { terms = [], accountIds = null } = {}) {
  const normalized = normalizeQuery({ ...input, sort: 'publishedAt' });
  if (normalized.ok) normalized.query.youtubeGenre = (await require('../policy/capabilities').readYouTubeGenreCapabilities()).classification;
  if (!normalized.ok) return normalized;
  if (!valid(input)) return { ok: false, code: 'invalid_query', message: 'The calendar or activity filters are invalid.' };
  const { query } = normalized;
  if (!input.observedAt) query.observedAt = query.now;
  const sort = input.sort || 'publishedAt';
  if (!SORTS.includes(sort) && !/^growth(Likes|Views|Comments|ViewsPercent)$/.test(sort)) {
    return { ok: false, code: 'invalid_query', message: 'The sort is unavailable.' };
  }
  const resolved = await resolveEligibleAccounts(input, query, accountIds);
  const relative = sort === 'growthViewsPercent';
  const from = input.calendarFrom || input.day;
  const to = input.calendarTo || input.day;
  return { ok: true, plan: {
    input, query, resolved, terms, sort, relative,
    growthKey: relative ? 'views' : sort.startsWith('growth') ? sort.slice(6).toLowerCase() : null,
    mode: input.mode || 'published', from, calendar: Boolean(from && to), dayBounds: bounds(from, to),
    activityRange: dateWindow(input.activityFrom, input.activityTo),
    retention: addCalendarDays(query.now, -STANDARD_RETENTION_DAYS),
    rules: { ACTIVITY, CLASSIFIABLE_FORMATS, UNCATEGORIZED }, maxTimeMS: STUDIO_MAX_TIME_MS,
  } };
}

// Studio cards for page rows, whichever engine produced them.
function presentItems(rows, { query, activityRange }, thumbnails) {
  const inActivity = (date) => date instanceof Date && (!activityRange.$gte || date >= activityRange.$gte)
    && (!activityRange.$lte || date <= activityRange.$lte) && date <= query.observedAt;
  return rows.map((row) => {
    const youtube = row.platform === 'youtube';
    return {
      ...contentCard({ ...row, thumbnail: thumbnails.get(String(row._id)) }),
      account: { id: String(row.account._id), platform: row.platform, handle: youtube ? null : row.audience?.handle
        || (row.account.handle ? { value: row.account.handle, availability: 'present' } : null) },
      engagement: youtube ? null : engagementReport([row], row.association.relationship === 'owned' ? row.audience : null, row.platform),
      creator: { id: String(row.creator._id), displayName: row.creator.displayName },
      classification: youtube && !query.youtubeGenre ? { availability: 'withheld' } : row.classification ? { ...row.classification, availability: 'present' } : { availability: 'unavailable' },
      activity: youtube ? null : {
        published: inActivity(row.content.publishedAt), collected: inActivity(row.firstCollected),
        classified: row.classification?.status === 'classified' && inActivity(row.classification.classifiedAt),
        awaiting: row.awaitingEligible && inActivity(row.firstCollected), updated: row.updatedEligible,
      },
      observations: youtube ? [] : [row.previous, row.snapshot].filter(Boolean),
    };
  });
}

async function readContentStudio(input, { terms = [] } = {}) {
  const planned = await planStudio(input, { terms });
  if (!planned.ok) return planned;
  const { plan } = planned;
  const { query, sort } = plan;
  const result = studioEngine(plan.resolved) === 'batched' ? await readStudioBatched(plan) : await readStudioAggregate(plan);
  const thumbnails = await loadThumbnails(result.items.map((row) => row.content), query.now);
  const items = presentItems(result.items, plan, thumbnails);
  const summary = result.summary[0] || {};
  const officialCategories = await readOfficialCategories({ creatorId: input.creatorId, accountId: input.accountId, now: query.now });
  return {
    ok: true, contractVersion: 1, studio: {
      summary: { ...summary, publishingCreators: result.publishingCreators[0]?.total || 0 },
      activity: { ...Object.fromEntries(ACTIVITY.map((key) => [key, result[key][0]?.total || 0])), creators: result.newCreators[0]?.total || 0 },
      days: result.days.map(({ _id, ...row }) => ({ date: _id, ...row })), timezone: query.timezone,
      restrictions: { youtubeCalendar: 'withheld' },
      officialCategories,
    },
    content: { page: query.page, pageSize: query.pageSize, sort, items, total: result.pageTotal[0]?.total || 0 },
    truncated: false,
  };
}

// One studio page per account, each what readContentStudio({ ...input, accountId }) would list, from one batched read
// instead of one studio read per account. { ok: false, ... } for an invalid request, else
// { ok: true, pages: Map<accountId, { total, items }> }; accounts the studio does not list have no entry.
async function readStudioPages(input, { terms = [], accountIds = [] } = {}) {
  const planned = await planStudio(input, { terms, accountIds });
  if (!planned.ok) return planned;
  const { plan } = planned;
  // accountIds bounds the resolved set far below MAX_RESOLVED_ACCOUNTS, so it always resolves.
  if (!plan.resolved) throw new Error('Studio pages need a bounded account list.');
  const pages = await readStudioBatched({ ...plan, perAccount: true });
  const thumbnails = await loadThumbnails([...pages.values()].flatMap((page) => page.items.map((row) => row.content)), plan.query.now);
  return { ok: true, pages: new Map([...pages.entries()].map(([accountId, page]) => [accountId, {
    total: page.pageTotal[0]?.total || 0,
    items: presentItems(page.items, plan, thumbnails),
  }])) };
}

module.exports = { readContentStudio, readStudioPages, readOfficialCategories, studioEngine };
