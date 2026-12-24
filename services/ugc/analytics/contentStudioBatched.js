'use strict';

// Content Studio, batched engine.
//
// The aggregation engine (contentStudio.js) joins every association row to its content, snapshots and classification
// with correlated $lookup stages: about 40 µs per row per lookup, so a library of 36,000 posts took 1 to 4 seconds on
// every request. This engine reads the same documents as sets instead: the eligible accounts once, their associations
// in one indexed scan, and content, latest observations and classifications by id in bounded batches. Filters, counts,
// calendar days and the ranking are then evaluated on compact rows, and only the requested page is read in full.
//
// It must return exactly what the aggregation returns (test/ugcContentStudioEngines.test.js compares the two). To keep
// that true, everything whose semantics belong to MongoDB stays in MongoDB: metric availability checks, regular
// expression matching (search, language, topic, discovery terms) and time-zone day keys are evaluated by the server.

const Account = require('../../../models/UgcCreatorAccount');
const Creator = require('../../../models/UgcCreator');
const Association = require('../../../models/UgcContentAssociation');
const Content = require('../../../models/UgcContent');
const Snapshot = require('../../../models/UgcContentMetricSnapshot');
const AccountSnapshot = require('../../../models/UgcAccountMetricSnapshot');
const Classification = require('../../../models/UgcContentClassification');
const { RELATIONSHIPS } = require('./load');
const { mapInChunks } = require('./chunks');
const { compareValues } = require('./bsonOrder');

const PAGE_CONTENT_FIELDS = 'platform platformContentId title caption description permalink permalinkSource officialCategory nativeMetadata '
  + 'publishedAt durationSeconds contentType contentTypeAvailability createdAt lastSourceExecutionId';
const SNAPSHOT_FIELDS = 'observedAt likeCount commentCount viewCount playCount';
const CLASSIFICATION_FIELDS = 'contentId status reviewStatus primaryGenre secondaryGenres detailedGenre subgenre topics language languages '
  + 'contentTitle contentIntent evidenceMode classifiedAt corrections.at';
const CLASSIFICATION_FILTERS = ['primaryGenre', 'secondaryGenre', 'detailedGenre', 'reviewStatus', 'contentIntent', 'evidenceMode'];
const DAY_MS = 86400000;

// Shared with the aggregation engine so both evaluate a metric the same way.
const metric = (path) => ({
  $cond: [{ $and: [{ $in: [{ $ifNull: ['$' + path + '.availability', 'missing'] }, ['present', 'zero']] }, { $isNumber: '$' + path + '.value' }] }, '$' + path + '.value', null],
});
const regex = (value) => new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
const localDate = (value, timezone) => ({ $dateToString: { date: value, timezone, format: '%Y-%m-%d', onNull: null } });
function bounds(from, to) {
  return {
    ...(from ? { $gte: from } : {}),
    ...(to ? { $lte: to } : {}),
  };
}

const later = (left, right) => compareValues(left, right) > 0;
const isDate = (value) => value instanceof Date;
const inRange = (value, range) => isDate(value) && (!range.$gte || value >= range.$gte) && (!range.$lte || value <= range.$lte);
// Query equality: a field holding an array matches when one of its elements is equal.
const equals = (value, expected) => (Array.isArray(value) ? value.some((item) => item === expected) : value === expected);
const total = (count) => (count ? [{ total: count }] : []);
const nullIfUndefined = (value) => (value === undefined ? null : value);

function distinctCreators(rows) {
  const seen = new Set();
  for (const row of rows) for (const id of row.creators) seen.add(String(id));
  return seen.size;
}

// The single active classification the aggregation would pick: newest classifiedAt, then newest _id.
function chooseClassification(rows) {
  const chosen = new Map();
  for (const row of rows) {
    const key = String(row.contentId);
    const current = chosen.get(key);
    if (!current || compareValues(row.classifiedAt, current.classifiedAt) > 0
      || (compareValues(row.classifiedAt, current.classifiedAt) === 0 && String(row._id) > String(current._id))) chosen.set(key, row);
  }
  return chosen;
}

// The classification fields the aggregation projects, with reviewedAt computed the same way: the latest correction
// made at or before the observation cut-off.
function presentClassification(row, observedAt) {
  const { contentId, corrections, ...fields } = row;
  let reviewedAt = null;
  for (const entry of Array.isArray(corrections) ? corrections : []) {
    const at = entry && entry.at;
    if (isDate(at) && at <= observedAt && (!reviewedAt || at > reviewedAt)) reviewedAt = at;
  }
  return { ...fields, reviewedAt };
}

async function idSet(model, filter, ids, maxTimeMS) {
  if (!ids.length) return new Set();
  const rows = await mapInChunks(ids, (part) => model.find({ ...filter, _id: { $in: part } }).select('_id').lean().maxTimeMS(maxTimeMS));
  return new Set(rows.map((row) => String(row._id)));
}

// The full page rows: content, the two observations and the account's latest Instagram audience, read by id.
async function readPageItems(page, query, maxTimeMS) {
  if (!page.length) return [];
  const accountIds = [...new Map(page.map((row) => [String(row.account._id), row.account._id])).values()];
  const contentIds = [...new Map(page.map((row) => [row.key, row._id])).values()];
  const [pageContent, pageSnapshots, audiences] = await Promise.all([
    Content.find({ _id: { $in: contentIds } }).select(PAGE_CONTENT_FIELDS).lean().maxTimeMS(maxTimeMS),
    Snapshot.find({ _id: { $in: page.flatMap((row) => [row.snapshot._id, row.previous && row.previous._id].filter(Boolean)) } })
      .select(SNAPSHOT_FIELDS).lean().maxTimeMS(maxTimeMS),
    AccountSnapshot.aggregate([
      { $match: { accountId: { $in: accountIds }, platform: 'instagram', observedAt: { $lte: query.observedAt } } },
      { $sort: { accountId: 1, observedAt: -1, _id: -1 } },
      { $group: { _id: '$accountId', audience: { $first: { _id: '$_id', observedAt: '$observedAt', followerCount: '$followerCount', handle: '$handle' } } } },
    ]).option({ allowDiskUse: true, maxTimeMS }),
  ]);
  const fullContent = new Map(pageContent.map((row) => [String(row._id), row]));
  const fullSnapshots = new Map(pageSnapshots.map((row) => [String(row._id), row]));
  const audienceByAccount = new Map(audiences.map((row) => [String(row._id), row.audience]));
  const items = [];
  for (const row of page) {
    const content = fullContent.get(row.key);
    const snapshot = fullSnapshots.get(String(row.snapshot._id));
    if (!content || !snapshot) continue;
    const previous = row.previous ? fullSnapshots.get(String(row.previous._id)) : undefined;
    const audience = audienceByAccount.get(String(row.account._id));
    items.push({
      _id: row._id,
      content,
      snapshot,
      ...(previous ? { previous } : {}),
      classification: row.classification,
      association: row.association,
      account: row.account,
      creator: row.creator,
      platform: row.platform,
      ...(row.firstCollected !== undefined ? { firstCollected: row.firstCollected } : {}),
      updatedEligible: row.updatedEligible,
      awaitingEligible: row.awaitingEligible,
      ...(audience ? { audience } : {}),
    });
  }
  return items;
}

// plan.perAccount answers one studio page per eligible account, as if the studio had been asked once per account
// with accountId set: each account's posts are grouped on their own, so every card names that account. It returns
// Map<accountId, { pageTotal, items }> instead of the studio's facets.
async function readStudioBatched(plan) {
  const {
    input, query, resolved, terms, retention, activityRange, sort, growthKey, relative, mode, calendar, from, dayBounds,
    rules: { ACTIVITY, CLASSIFIABLE_FORMATS, UNCATEGORIZED }, maxTimeMS, perAccount = false,
  } = plan;
  const options = { allowDiskUse: true, maxTimeMS };
  // Classification filters can only match Instagram posts unless approved YouTube categorization is on, and the
  // "Category unavailable" filter only YouTube videos: the other platform is not read at all.
  const classificationKeys = CLASSIFICATION_FILTERS.filter((key) => input[key]);
  let requiredPlatform = (classificationKeys.length || input.language || input.topic || input.classificationStatus) && !query.youtubeGenre
    ? 'instagram' : null;
  if (input.officialCategory === UNCATEGORIZED) requiredPlatform = 'youtube';
  const platforms = ['instagram', 'youtube'].filter((name) => (!query.platform || name === query.platform) && (!requiredPlatform || name === requiredPlatform));
  const entries = new Map(resolved.filter((row) => platforms.includes(row.account.platform)).map((row) => [String(row.account._id), row]));
  const ownership = RELATIONSHIPS[query.ownership];

  // 1. Associations of the eligible accounts, grouped per content and platform. The representative association is
  // the owned one if any, then the lowest account id, as in the aggregation's sort and $first.
  const links = entries.size ? await mapInChunks([...entries.values()].map((row) => row.account._id), (ids) => Association.find({
    accountId: { $in: ids }, platform: { $in: platforms }, ...(ownership ? { relationship: { $in: ownership } } : {}),
  }).select({ _id: 0, contentId: 1, accountId: 1, platform: 1, relationship: 1, relationshipEvidence: 1 }).lean().maxTimeMS(maxTimeMS)) : [];
  const groups = new Map();
  for (const link of links) {
    const entry = entries.get(String(link.accountId));
    if (!entry || entry.account.platform !== link.platform) continue;
    const key = perAccount ? `${link.accountId}:${link.contentId}:${link.platform}` : `${link.contentId}:${link.platform}`;
    let group = groups.get(key);
    if (!group) {
      group = { contentId: link.contentId, platform: link.platform, first: null, creators: new Map(), accountIds: [] };
      groups.set(key, group);
    }
    const preference = link.relationship === 'owned' ? 0 : 1;
    const accountKey = String(link.accountId);
    if (!group.first || preference < group.first.preference || (preference === group.first.preference && accountKey < group.first.accountKey)) {
      group.first = { link, entry, preference, accountKey };
    }
    group.creators.set(String(entry.creator._id), entry.creator._id);
    group.accountIds.push(entry.account._id);
  }
  const all = [...groups.values()];
  const distinct = (list) => [...new Map(list.map((group) => [String(group.contentId), group.contentId])).values()];
  const instagramIds = distinct(all.filter((group) => group.platform === 'instagram'));
  const youtubeIds = distinct(all.filter((group) => group.platform === 'youtube'));
  const allIds = distinct(all);

  // 2. Content, latest observations and classifications, by id.
  const activityWindow = Object.entries(activityRange).map(([operator, value]) => ({ [operator]: ['$observedAt', value] }));
  const latest = (output) => ({ $topN: { n: 2, sortBy: { observedAt: -1, _id: -1 }, output } });
  const contentFilter = {
    platform: { $in: platforms },
    ...(query.publishedFrom || query.publishedTo ? { publishedAt: { $type: 'date', ...bounds(query.publishedFrom, query.publishedTo) } } : {}),
    $and: [
      { $or: [{ publishedAt: null }, { publishedAt: { $lte: query.observedAt } }] },
      { $or: [{ platform: { $ne: 'youtube' } }, { lastObservedAt: { $gt: retention } }] },
    ],
  };
  const classificationFilter = {
    active: true,
    ...(!query.youtubeGenre ? { platform: { $ne: 'youtube' } } : {}),
    $or: [{ classifiedAt: null }, { classifiedAt: { $lte: query.observedAt } }],
  };
  const [contentRows, instagramObservations, youtubeObservations, classificationRows] = await Promise.all([
    mapInChunks(allIds, (ids) => Content.find({ _id: { $in: ids }, ...contentFilter })
      .select(`platform publishedAt createdAt contentType contentTypeAvailability${input.officialCategory ? ' officialCategory' : ''}`)
      .lean().maxTimeMS(maxTimeMS)),
    mapInChunks(instagramIds, (ids) => Snapshot.aggregate([
      { $match: { contentId: { $in: ids }, observedAt: { $lte: query.observedAt } } },
      { $group: {
        _id: '$contentId',
        latest: latest({ _id: '$_id', observedAt: '$observedAt', likes: metric('likeCount'), comments: metric('commentCount'), views: metric('viewCount') }),
        firstMetricAt: { $min: '$observedAt' },
        updatedAtStored: { $max: { $cond: [activityWindow.length ? { $and: activityWindow } : true, '$observedAt', null] } },
      } },
    ]).option(options)),
    mapInChunks(youtubeIds, (ids) => Snapshot.aggregate([
      { $match: { contentId: { $in: ids }, observedAt: { $lte: query.observedAt } } },
      { $group: { _id: '$contentId', latest: latest({ _id: '$_id', observedAt: '$observedAt', likes: metric('likeCount'), comments: metric('commentCount'), views: metric('viewCount') }) } },
    ]).option(options)),
    mapInChunks(query.youtubeGenre ? allIds : instagramIds, (ids) => Classification.find({ contentId: { $in: ids }, ...classificationFilter })
      .select(CLASSIFICATION_FIELDS).lean().maxTimeMS(maxTimeMS)),
  ]);
  const contentById = new Map(contentRows.map((row) => [String(row._id), row]));
  const observed = {
    instagram: new Map(instagramObservations.map((row) => [String(row._id), row])),
    youtube: new Map(youtubeObservations.map((row) => [String(row._id), row])),
  };
  const classificationByContent = chooseClassification(classificationRows);

  // 3. Compact rows, with the fields the aggregation derives.
  let rows = [];
  for (const group of all) {
    const key = String(group.contentId);
    const content = contentById.get(key);
    if (!content || content.platform !== group.platform) continue;
    const instagram = group.platform === 'instagram';
    const observation = observed[group.platform].get(key);
    if (!observation || !observation.latest.length) continue;
    const [snapshot, previous] = observation.latest;
    if (!instagram && !(snapshot.observedAt > retention)) continue;
    const stored = instagram || query.youtubeGenre ? classificationByContent.get(key) : null;
    const { link, entry } = group.first;
    const association = {};
    if (link.relationship !== undefined) association.relationship = link.relationship;
    if (link.relationshipEvidence !== undefined) association.relationshipEvidence = link.relationshipEvidence;
    const firstMetricAt = instagram ? observation.firstMetricAt : null;
    const updatedAtStored = instagram ? observation.updatedAtStored : null;
    const firstCollected = content.createdAt;
    const classification = stored ? presentClassification(stored, query.observedAt) : null;
    const format = content.contentTypeAvailability === 'present' ? (content.contentType ?? 'unknown') : 'unknown';
    rows.push({
      _id: group.contentId,
      key,
      platform: group.platform,
      association,
      account: { _id: entry.account._id, creatorId: entry.account.creatorId, platform: entry.account.platform, handle: nullIfUndefined(entry.account.handle) },
      creator: { _id: entry.creator._id, displayName: nullIfUndefined(entry.creator.displayName) },
      creators: [...group.creators.values()],
      accountIds: group.accountIds,
      content,
      snapshot,
      previous,
      classification,
      format,
      likes: instagram ? snapshot.likes : null,
      comments: instagram ? snapshot.comments : null,
      views: instagram ? snapshot.views : null,
      classified: Boolean(classification) && classification.status === 'classified',
      firstCollected,
      updatedEligible: updatedAtStored != null && later(updatedAtStored, firstMetricAt) && later(updatedAtStored, firstCollected),
      awaitingEligible: classification === null && instagram && CLASSIFIABLE_FORMATS.includes(format),
      firstMetricAt,
    });
  }

  // 4. Filters. Plain comparisons run here; pattern matches are answered by the database for the rows still in view.
  const metricLimits = [['minLikes', 'likes', 'min'], ['maxLikes', 'likes', 'max'], ['minViews', 'views', 'min'], ['minComments', 'comments', 'min']]
    .filter(([key]) => input[key] != null)
    .map(([key, field, kind]) => ({ field, kind, value: Number(input[key]) }));
  rows = rows.filter((row) => {
    if (requiredPlatform && row.platform !== requiredPlatform) return false;
    const classification = row.classification;
    for (const key of classificationKeys) {
      if (!classification || !equals(classification[key === 'secondaryGenre' ? 'secondaryGenres' : key], input[key])) return false;
    }
    if ((input.language || input.topic) && !classification) return false;
    if (input.classificationStatus) {
      if (input.classificationStatus === 'not_classified') {
        if (classification != null) return false;
      } else if (!classification || !equals(classification.status, input.classificationStatus)) return false;
    }
    if (input.officialCategory) {
      const category = row.content.officialCategory;
      const current = Boolean(category) && equals(category.source, 'youtube') && isDate(category.retrievedAt) && category.retrievedAt > retention;
      if (input.officialCategory === UNCATEGORIZED) {
        if (current && typeof category.label === 'string' && category.label !== '') return false;
      } else if (!current || !equals(category.label, input.officialCategory)) return false;
    }
    if (query.format && row.format !== query.format) return false;
    if (input.undated === 'true' && row.content.publishedAt != null) return false;
    for (const limit of metricLimits) {
      const value = row[limit.field];
      if (typeof value !== 'number' || (limit.kind === 'min' ? value < limit.value : value > limit.value)) return false;
    }
    return true;
  });

  const classificationIds = () => rows.filter((row) => row.classification).map((row) => row.classification._id);
  if (input.language) {
    const needle = regex(input.language);
    const matched = await idSet(Classification, { $or: [{ language: needle }, { languages: needle }] }, classificationIds(), maxTimeMS);
    rows = rows.filter((row) => matched.has(String(row.classification._id)));
  }
  if (input.topic) {
    const matched = await idSet(Classification, { topics: regex(input.topic) }, classificationIds(), maxTimeMS);
    rows = rows.filter((row) => matched.has(String(row.classification._id)));
  }
  if (input.q) {
    const needle = regex(input.q);
    const creatorIds = [...new Map(rows.flatMap((row) => row.creators).map((id) => [String(id), id])).values()];
    const accountIds = query.platform === 'instagram'
      ? [...new Map(rows.flatMap((row) => row.accountIds).map((id) => [String(id), id])).values()] : [];
    const [byContent, byClassification, byCreator, byHandle] = await Promise.all([
      idSet(Content, { $or: [{ 'title.value': needle }, { 'caption.value': needle }] }, rows.map((row) => row._id), maxTimeMS),
      idSet(Classification, { $or: [{ contentTitle: needle }, { topics: needle }] }, classificationIds(), maxTimeMS),
      idSet(Creator, { displayName: needle }, creatorIds, maxTimeMS),
      idSet(Account, { handle: needle }, accountIds, maxTimeMS),
    ]);
    rows = rows.filter((row) => byContent.has(row.key)
      || (row.classification && byClassification.has(String(row.classification._id)))
      || row.creators.some((id) => byCreator.has(String(id)))
      || (query.platform === 'instagram' && row.accountIds.some((id) => byHandle.has(String(id)))));
  }
  if (terms.length) {
    const matched = await idSet(Content, { $and: terms.map((term) => {
      const needle = regex(term);
      return { $or: [
        { 'title.value': needle },
        { 'officialCategory.label': needle, 'officialCategory.retrievedAt': { $gt: retention } },
        { 'nativeMetadata.tags': needle, 'nativeMetadata.retrievedAt': { $gt: retention } },
        { 'nativeMetadata.topics': needle, 'nativeMetadata.retrievedAt': { $gt: retention } },
      ] };
    }) }, rows.map((row) => row._id), maxTimeMS);
    rows = rows.filter((row) => matched.has(row.key));
  }

  // 5. Ranking. A growth sort keeps only rows with a usable change, as the aggregation's $match on the rank does.
  for (const row of rows) {
    if (growthKey) {
      const current = row[growthKey];
      const before = row.previous ? row.previous[growthKey] : null;
      row.rank = typeof current === 'number' && typeof before === 'number' && compareValues(row.previous.observedAt, row.snapshot.observedAt) < 0
        && (!relative || before > 0)
        ? (relative ? (current - before) / before : current - before)
        : null;
    } else {
      row.rank = { publishedAt: row.content.publishedAt, oldest: row.content.publishedAt, observed: row.snapshot.observedAt,
        likes: row.snapshot.likes, comments: row.snapshot.comments, views: row.snapshot.views }[sort];
    }
  }
  if (growthKey) rows = rows.filter((row) => typeof row.rank === 'number');

  // 6. Calendar day keys, computed by the database in the requested time zone.
  const instagramRows = rows.filter((row) => row.platform === 'instagram');
  if (calendar) {
    for (const row of rows) row.days = [];
    const byKey = new Map(instagramRows.map((row) => [row.key, row]));
    if (mode === 'updated') {
      const dayRows = await mapInChunks(instagramRows.map((row) => row._id), (ids) => Snapshot.aggregate([
        { $match: { contentId: { $in: ids }, observedAt: { $lte: query.observedAt, $gte: new Date(+new Date(from) - DAY_MS) } } },
        { $set: { day: localDate('$observedAt', query.timezone) } },
        { $match: { day: dayBounds } },
        { $group: { _id: { contentId: '$contentId', day: '$day' }, observedAt: { $max: '$observedAt' } } },
      ]).option(options));
      for (const day of dayRows) {
        const row = byKey.get(String(day._id.contentId));
        if (row && later(day.observedAt, row.firstCollected) && later(day.observedAt, row.firstMetricAt)) row.days.push(day._id.day);
      }
    } else if (mode === 'classified') {
      const classified = instagramRows.filter((row) => row.classified);
      const dayRows = await mapInChunks(classified.map((row) => row.classification._id), (ids) => Classification.aggregate([
        { $match: { _id: { $in: ids } } },
        { $project: { day: localDate('$classifiedAt', query.timezone) } },
      ]).option(options));
      const dayById = new Map(dayRows.map((row) => [String(row._id), row.day]));
      for (const row of instagramRows) row.days = [row.classified ? nullIfUndefined(dayById.get(String(row.classification._id))) : null];
    } else {
      const field = mode === 'collected' ? '$createdAt' : '$publishedAt';
      const dayRows = await mapInChunks(instagramRows.map((row) => row._id), (ids) => Content.aggregate([
        { $match: { _id: { $in: ids } } },
        { $project: { day: localDate(field, query.timezone) } },
      ]).option(options));
      const dayById = new Map(dayRows.map((row) => [String(row._id), row.day]));
      for (const row of instagramRows) row.days = [nullIfUndefined(dayById.get(row.key))];
    }
  }

  // 7. Counts, summary and calendar, from the same rows the aggregation's $facet would see.
  const activity = {
    published: (row) => inRange(row.content.publishedAt, activityRange),
    collected: (row) => inRange(row.firstCollected, activityRange),
    updated: (row) => row.updatedEligible === true,
    classified: (row) => row.classified && inRange(row.classification.classifiedAt, activityRange),
    awaiting: (row) => row.awaitingEligible === true && inRange(row.firstCollected, activityRange),
  };
  const inActivity = (key, row) => row.platform === 'instagram' && activity[key](row);
  const activeRows = input.activity ? rows.filter((row) => inActivity(input.activity, row)) : rows;
  const pageRows = input.day ? activeRows.filter((row) => row.platform === 'instagram' && row.days.includes(input.day)) : activeRows;
  const datedInstagram = (row) => row.platform === 'instagram' && isDate(row.content.publishedAt);

  let days = [];
  if (calendar && !perAccount) {
    const byDay = new Map();
    for (const row of activeRows) {
      if (row.platform !== 'instagram') continue;
      for (const day of row.days) {
        if (typeof day !== 'string' || (dayBounds.$gte && day < dayBounds.$gte) || (dayBounds.$lte && day > dayBounds.$lte)) continue;
        const bucket = byDay.get(day) || { count: 0, best: null };
        bucket.count += 1;
        // The aggregation's preview is the first row by publishedAt (newest first, undated last), then _id.
        if (!bucket.best || compareValues(row.content.publishedAt, bucket.best.content.publishedAt) > 0
          || (compareValues(row.content.publishedAt, bucket.best.content.publishedAt) === 0 && row.key < bucket.best.key)) bucket.best = row;
        byDay.set(day, bucket);
      }
    }
    const previewIds = [...byDay.values()].map((bucket) => bucket.best._id);
    const titles = previewIds.length ? await Content.find({ _id: { $in: previewIds } }).select('title').lean().maxTimeMS(maxTimeMS) : [];
    const titleById = new Map(titles.map((row) => [String(row._id), row.title]));
    days = [...byDay.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)).map(([day, bucket]) => {
      const row = bucket.best;
      const title = titleById.get(row.key);
      const preview = {};
      if (title && typeof title === 'object' && !Array.isArray(title) && title.value !== undefined) preview.title = title.value;
      preview.id = row._id;
      preview.creator = row.creator.displayName;
      if (row.content.publishedAt !== undefined) preview.publishedAt = row.content.publishedAt;
      return { _id: day, count: bucket.count, preview };
    });
  }

  // 8. The requested page, read in full.
  const direction = sort === 'oldest' ? 1 : -1;
  const ranked = (row) => row.rank != null;
  const ordered = pageRows.slice().sort((left, right) => (Number(ranked(right)) - Number(ranked(left)))
    || (direction * compareValues(left.rank, right.rank))
    || (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
  const pageOf = (list) => list.slice((query.page - 1) * query.pageSize, query.page * query.pageSize);
  if (perAccount) {
    const byAccount = new Map();
    for (const row of ordered) {
      const accountKey = String(row.account._id);
      if (!byAccount.has(accountKey)) byAccount.set(accountKey, []);
      byAccount.get(accountKey).push(row);
    }
    const pages = [...byAccount.entries()].map(([accountKey, list]) => ({ accountKey, total: list.length, page: pageOf(list) }));
    const items = await readPageItems(pages.flatMap((entry) => entry.page), query, maxTimeMS);
    return new Map(pages.map(({ accountKey, total: count }) => [accountKey, {
      pageTotal: total(count),
      items: items.filter((item) => String(item.account._id) === accountKey),
    }]));
  }
  const items = await readPageItems(pageOf(ordered), query, maxTimeMS);

  const summaryRows = activeRows;
  return {
    ...Object.fromEntries(ACTIVITY.map((key) => [key, total(rows.filter((row) => inActivity(key, row)).length)])),
    publishingCreators: total(distinctCreators(activeRows.filter(datedInstagram))),
    newCreators: total(distinctCreators(rows.filter((row) => inActivity('published', row)))),
    summary: summaryRows.length ? [{
      _id: null,
      matching: summaryRows.length,
      instagram: summaryRows.filter((row) => row.platform === 'instagram').length,
      youtube: summaryRows.filter((row) => row.platform === 'youtube').length,
      published: summaryRows.filter(datedInstagram).length,
      classified: summaryRows.filter((row) => row.classified).length,
    }] : [],
    days,
    pageTotal: total(pageRows.length),
    items,
  };
}

module.exports = { readStudioBatched, metric, regex, localDate, bounds };
