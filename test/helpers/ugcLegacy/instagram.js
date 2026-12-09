'use strict';

// FROZEN COPY of services/ugc/analytics/instagram.js at main eac27be (before the performance work), kept as a test oracle: the optimized
// code must return exactly what this returns. Only the require paths differ. Do not edit.

const mongoose = require('mongoose');
const Account = require('../../../models/UgcCreatorAccount');
const SyncPolicy = require('../../../models/UgcSyncPolicy');
const Creator = require('../../../models/UgcCreator');
const Association = require('../../../models/UgcContentAssociation');
const Content = require('../../../models/UgcContent');
const ContentSnapshot = require('../../../models/UgcContentMetricSnapshot');
const AccountSnapshot = require('../../../models/UgcAccountMetricSnapshot');
const Classification = require('../../../models/UgcContentClassification');
const { normalizeQuery } = require('../../../services/ugc/analytics/index');
const { RELATIONSHIPS } = require('../../../services/ugc/analytics/load');
const { contentCard, formatName } = require('../../../services/ugc/analytics/present');
const { growth, usable } = require('../../../services/ugc/analytics/metrics');
const { emptyActivity } = require('../../../services/ugc/analytics/time');
const { loadThumbnails } = require('../../../services/ugc/classification/reviewPreview');
const { genreById, UNCLASSIFIED } = require('../../../services/ugc/classification/taxonomy');

const PLATFORM = 'instagram';
const METRICS = { likes: 'likeCount', comments: 'commentCount', views: 'viewCount' };
const DAY = 86400000;
const HISTORY_LIMIT = 120;
const TOP_SIZE = 6;

function lookup(model, localField, foreignField, pipeline, as) {
  return { $lookup: { from: model.collection.name, localField, foreignField, pipeline, as } };
}

function accountPipeline(now) {
  return [
    { $match: { platform: PLATFORM, status: 'active', deletionStatus: null, 'verification.publicAccessibility': { $ne: 'restricted' } } },
    lookup(Creator, 'creatorId', '_id', [{ $match: { status: 'active' } }, { $project: { displayName: 1 } }], 'creator'),
    { $unwind: '$creator' },
    lookup(AccountSnapshot, '_id', 'accountId', [
      { $match: { platform: PLATFORM, observedAt: { $lte: now }, 'accountVisibility.availability': 'present', 'accountVisibility.value': { $in: ['public', 'private'] } } },
      { $sort: { observedAt: -1, _id: -1 } }, { $limit: 1 }, { $project: { accountVisibility: 1 } },
    ], 'visibility'),
    { $match: { 'visibility.0.accountVisibility.value': { $ne: 'private' } } },
    lookup(SyncPolicy, '_id', 'accountId', [{ $project: { _id: 0, paused: 1 } }], 'tracking'),
    { $project: {
      creatorId: 1, creator: 1, handle: 1,
      profileImage: '$verification.profileImageRef', identityStatus: 1, syncStatus: 1, onboardingStage: 1, trackingPaused: { $first: '$tracking.paused' },
    } },
    { $sort: { 'creator.displayName': 1, _id: 1 } },
  ];
}

function postPipeline(ids, query) {
  const relationships = RELATIONSHIPS[query.ownership];
  return [
    { $match: {
      accountId: { $in: ids }, platform: PLATFORM, firstObservedAt: { $lte: query.observedAt },
      ...(relationships ? { relationship: { $in: relationships } } : {}),
    } },
    // The content collection uniquely indexes platform + platformContentId.
    { $group: { _id: '$contentId', associations: { $push: { accountId: '$accountId', relationship: '$relationship' } } } },
    lookup(Content, '_id', '_id', [{ $match: {
      platform: PLATFORM,
      $or: [{ publishedAt: null }, { publishedAt: { $lte: query.observedAt } }],
    } }, { $project: {
      platform: 1, platformContentId: 1, ownerPlatformAccountId: 1, contentType: 1,
      contentTypeAvailability: 1, publishedAt: 1, title: 1, caption: 1, permalink: 1,
      permalinkSource: 1, firstSourceExecutionId: 1, lastSourceExecutionId: 1,
    } }], 'content'),
    { $unwind: '$content' },
    ...(query.format ? [{ $match: query.format === 'unknown'
      ? { $or: [{ 'content.contentTypeAvailability': { $ne: 'present' } }, { 'content.contentType': null }] }
      : { 'content.contentType': query.format, 'content.contentTypeAvailability': 'present' },
    }] : []),
    lookup(ContentSnapshot, '_id', 'contentId', [
      { $match: { observedAt: { $lte: query.observedAt }, accountId: { $in: ids } } },
      { $sort: { observedAt: -1, _id: -1 } }, { $limit: 1 },
      { $project: { observedAt: 1, likeCount: 1, commentCount: 1, viewCount: 1 } },
    ], 'snapshot'),
    { $set: { snapshot: { $first: '$snapshot' } } },
  ];
}

function metricTotals() {
  return Object.fromEntries(Object.keys(METRICS).map((key) => [key, { total: null, available: 0, unsupported: 0, missing: 0, hidden: 0 }]));
}

function addMetrics(totals, snapshot) {
  for (const [key, field] of Object.entries(METRICS)) {
    const dest = totals[key];
    const value = usable(snapshot?.[field]);
    if (value) {
      dest.total += value.value;
      dest.available += 1;
    } else {
      const status = snapshot?.[field]?.availability;
      dest[status === 'unsupported' || status === 'hidden' ? status : 'missing'] += 1;
    }
  }
}

function mean(group) {
  return group.available ? group.total / group.available : null;
}

function publishingClock(timezone) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
  });
  return (date) => {
    const parts = Object.fromEntries(formatter.formatToParts(date).map(({ type, value }) => [type, value]));
    const day = Date.UTC(+parts.year, +parts.month - 1, +parts.day);
    const weekday = new Date(day).getUTCDay();
    const week = day - ((weekday + 6) % 7) * DAY;
    return { day, week, weekday, hour: +parts.hour };
  };
}

function startOfDay(start, local) {
  // Find the first instant of the local calendar day, including DST transitions.
  let low = start - DAY;
  let high = start + DAY;
  while (high - low > 1) {
    const mid = Math.floor((high + low) / 2);
    if (local(new Date(mid)).day < start) low = mid;
    else high = mid;
  }
  return high;
}

function publicationRange(input, query) {
  const local = publishingClock(query.timezone);
  if (!input.range || input.range === 'all' || input.range === 'custom') {
    if (/^\d{4}-\d{2}-\d{2}$/.test(input.publishedFrom || '')) {
      query.publishedFrom = new Date(startOfDay(+query.publishedFrom, local));
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(input.publishedTo || '')) {
      query.publishedTo = new Date(startOfDay(+query.publishedTo + DAY, local) - 1);
    }
    return !query.publishedFrom || !query.publishedTo || query.publishedFrom <= query.publishedTo;
  }
  const days = { '7d': 7, '30d': 30, '90d': 90 };
  if (!Object.hasOwn(days, input.range) && input.range !== 'month') return false;
  const today = local(query.now).day;
  const start = input.range === 'month'
    ? Date.UTC(new Date(today).getUTCFullYear(), new Date(today).getUTCMonth(), 1)
    : today - (days[input.range] - 1) * DAY;
  query.publishedFrom = new Date(startOfDay(start, local));
  query.publishedTo = query.now;
  return true;
}

function inWindow(date, query) {
  return date != null && (!query.publishedFrom || date >= query.publishedFrom)
    && (!query.publishedTo || date <= query.publishedTo);
}

function later(a, b) {
  return b && (!a || b > a) ? b : a;
}

function accountRow(doc) {
  return {
    id: String(doc._id), creatorId: String(doc.creatorId), name: doc.creator.displayName,
    handle: doc.handle || doc.username || null, profileImage: doc.profileImage || null,
    identityStatus: doc.identityStatus, syncStatus: doc.syncStatus, onboardingStage: doc.onboardingStage, trackingPaused: doc.trackingPaused,
    followers: null, followerObservedAt: null, reportedPosts: null, reportedObservedAt: null,
    latestObservedAt: null, collected: 0, published: 0, owned: 0, associated: 0, periodOwned: 0, periodContent: 0,
    latestPublication: null, denominatorSnapshot: null, observations: [], observationCount: 0, firstPoint: null, lastPoint: null,
    metrics: metricTotals(), followerEligible: 0, followerInteractions: 0, viewEligible: 0, viewRates: 0,
  };
}

function addAccountObservation(row, snapshot, query) {
  const at = snapshot.observedAt;
  row.latestObservedAt = later(row.latestObservedAt, at);
  if (!row.denominatorSnapshot || at > row.denominatorSnapshot.observedAt) row.denominatorSnapshot = snapshot;
  const reported = usable(snapshot.contentCount);
  if (reported && (!row.reportedObservedAt || at > row.reportedObservedAt)) {
    row.reportedPosts = reported.value;
    row.reportedObservedAt = at;
  }
  const followers = usable(snapshot.followerCount);
  if (!followers) return;
  if (!row.followerObservedAt || at > row.followerObservedAt) {
    row.followers = followers.value;
    row.followerObservedAt = at;
  }
  if (!inWindow(at, query) || +row.lastPoint?.observedAt === +at) return;
  const point = { observedAt: at, value: followers.value };
  row.firstPoint ||= point;
  row.lastPoint = point;
  row.observationCount += 1;
  row.observations.push(point);
  if (row.observations.length > HISTORY_LIMIT) row.observations.shift();
}

function addAccountPost(row, association, post, published, eligible) {
  row.collected += 1;
  row.latestObservedAt = later(row.latestObservedAt, post.snapshot?.observedAt);
  if (published) {
    row.published += 1;
    row.latestPublication = later(row.latestPublication, post.content.publishedAt);
    if (association.relationship === 'owned') row.owned += 1;
    if (['collaborator', 'appeared'].includes(association.relationship)) row.associated += 1;
  }
  if (!eligible) return;
  row.periodContent += 1;
  if (association.relationship === 'owned') row.periodOwned += 1;
  addMetrics(row.metrics, post.snapshot);
  const likes = usable(post.snapshot?.likeCount);
  const comments = usable(post.snapshot?.commentCount);
  if (!likes || !comments) return;
  const interactions = likes.value + comments.value;
  if (association.relationship === 'owned') {
    row.followerInteractions += interactions;
    row.followerEligible += 1;
  }
  const views = usable(post.snapshot?.viewCount);
  if (views && views.value > 0) {
    row.viewEligible += 1;
    row.viewRates += interactions / views.value * 100;
  }
}

function finishAccount(row) {
  const {
    observations, observationCount, firstPoint, lastPoint, followerInteractions,
    followerEligible, viewRates, viewEligible, denominatorSnapshot, ...account
  } = row;
  const change = growth(observationCount > 1 ? [firstPoint, lastPoint] : observations);
  const denominator = usable(denominatorSnapshot?.followerCount)?.value;
  const followerRate = denominator > 0 && followerEligible
    ? followerInteractions / followerEligible / denominator * 100 : null;
  return {
    ...account,
    followerRate, followerSamples: followerRate == null ? 0 : followerEligible,
    viewRate: viewEligible ? viewRates / viewEligible : null, viewSamples: viewEligible,
    history: { points: observations, count: observationCount, absolute: change.absolute, percentage: change.percentage },
  };
}

function bucketRows(counts, from, to, step, limit) {
  if (!counts.size) return { earlier: 0, rows: [] };
  const seen = [...counts.keys()].sort((a, b) => a - b);
  const first = from ?? seen[0];
  const last = to ?? seen.at(-1);
  const earlier = Math.max(0, Math.floor((last - first) / step) + 1 - limit);
  const rows = [];
  for (let date = first + earlier * step; date <= last; date += step) {
    rows.push({ date: new Date(date).toISOString().slice(0, 10), count: counts.get(date) || 0 });
  }
  return { earlier, rows };
}

async function summarizePosts(posts, accounts, query) {
  const patterns = emptyActivity();
  const local = publishingClock(query.timezone);
  const activity = { day: new Map(), week: new Map() };
  const metrics = metricTotals();
  const formats = new Map();
  let viewEngagementCount = 0;
  const genres = new Map();
  const counts = { collected: 0, eligible: 0, published: 0, classified: 0, review: 0 };
  let latestPublication = null;
  let latestObservation = null;

  for await (const post of posts) {
    counts.collected += 1;
    const date = post.content.publishedAt;
    const published = inWindow(date, query);
    const eligible = published || (!query.publishedFrom && !query.publishedTo);
    for (const association of post.associations) {
      const account = accounts.get(String(association.accountId));
      if (account) addAccountPost(account, association, post, published, eligible);
    }
    latestObservation = later(latestObservation, post.snapshot?.observedAt);
    if (published) {
      counts.published += 1;
      latestPublication = later(latestPublication, date);
      const { day, week, weekday, hour } = local(date);
      activity.day.set(day, (activity.day.get(day) || 0) + 1);
      activity.week.set(week, (activity.week.get(week) || 0) + 1);
      patterns.weekdays[weekday].count += 1;
      patterns.hours[hour].count += 1;
    }
    if (!eligible) continue;
    counts.eligible += 1;
    addMetrics(metrics, post.snapshot);
    if (usable(post.snapshot?.likeCount) && usable(post.snapshot?.commentCount) && usable(post.snapshot?.viewCount)?.value > 0) {
      viewEngagementCount += 1;
    }
    const format = formatName(post.content);
    if (!formats.has(format)) formats.set(format, { format, count: 0, metrics: metricTotals() });
    const group = formats.get(format);
    group.count += 1;
    addMetrics(group.metrics, post.snapshot);
    const classification = post.classification;
    const genre = classification && genreById(classification.primaryGenre);
    if (classification && (classification.reviewRequired || classification.status === 'review_required' || classification.reviewStatus === 'rejected')) {
      counts.review += 1;
    } else if (classification?.status === 'classified' && genre && genre.id !== UNCLASSIFIED.id) {
      counts.classified += 1;
      genres.set(genre.name, (genres.get(genre.name) || 0) + 1);
    }
  }

  return {
    counts, metrics, viewEngagementCount, latestObservation, latestPublication, patterns,
    daily: bucketRows(activity.day, query.publishedFrom && local(query.publishedFrom).day,
      query.publishedTo && local(query.publishedTo).day, DAY, 90),
    weekly: bucketRows(activity.week, query.publishedFrom && local(query.publishedFrom).week,
      query.publishedTo && local(query.publishedTo).week, 7 * DAY, 54),
    formats: [...formats.values()].sort((a, b) => b.count - a.count || a.format.localeCompare(b.format)).map((row) => ({
      format: row.format, count: row.count, averageLikes: mean(row.metrics.likes), averageViews: mean(row.metrics.views),
    })),
    genres: [...genres].map(([genre, count]) => ({ genre, count })).sort((a, b) => b.count - a.count || a.genre.localeCompare(b.genre)),
  };
}

async function safeCursor(cursor, consume) {
  try {
    return await consume(cursor);
  } finally {
    await cursor.close();
  }
}

async function leaderboard(pipeline, accounts, query, page) {
  const viewEngagement = query.sort === 'viewEngagement';
  const rankFields = viewEngagement ? Object.values(METRICS) : [METRICS[query.sort] || METRICS.likes];
  const rankPath = (field) => 'snapshot.' + field + '.value';
  const dates = {
    ...(query.publishedFrom ? { $gte: query.publishedFrom } : {}),
    ...(query.publishedTo ? { $lte: query.publishedTo } : {}),
  };
  const rows = await Association.aggregate([
    ...pipeline,
    { $match: {
      ...Object.fromEntries(rankFields.flatMap((field) => [
        ['snapshot.' + field + '.availability', { $in: ['present', 'zero'] }],
        [rankPath(field), { $type: 'number', ...(viewEngagement && field === METRICS.views ? { $gt: 0 } : {}) }],
      ])),
      ...(Object.keys(dates).length ? { 'content.publishedAt': dates } : {}),
    } },
    { $set: { rankValue: viewEngagement
      ? { $multiply: [100, { $divide: [{ $add: ['$snapshot.likeCount.value', '$snapshot.commentCount.value'] }, '$snapshot.viewCount.value'] }] }
      : '$' + rankPath(rankFields[0]) } },
    { $sort: { rankValue: -1, 'content.platformContentId': 1, _id: 1 } },
    { $skip: (page - 1) * TOP_SIZE }, { $limit: TOP_SIZE },
  ]).allowDiskUse(true).option({ maxTimeMS: 20000 });
  const thumbnails = await loadThumbnails(rows.map(({ content }) => content), query.now);
  return rows.map((row) => {
    const selected = [...row.associations].sort((a, b) =>
      Number(b.relationship === 'owned') - Number(a.relationship === 'owned')
      || String(a.accountId).localeCompare(String(b.accountId)))[0];
    const account = accounts.get(String(selected.accountId));
    return {
      ...contentCard({ ...row, association: selected, thumbnail: thumbnails.get(String(row._id)) }),
      rankValue: row.rankValue, accountId: account.id, creatorName: account.name, handle: account.handle,
    };
  });
}

function sumAccounts(rows, key) {
  const values = rows.map((row) => row[key]).filter((value) => value != null);
  return { value: values.length ? values.reduce((sum, value) => sum + value, 0) : null, coverage: values.length };
}

function sortedBy(rows, key) {
  return [...rows].sort((a, b) => (b[key] ?? -Infinity) - (a[key] ?? -Infinity) || a.id.localeCompare(b.id));
}

function attention(rows, now) {
  const checks = {
    'Without collected content': (row) => row.collected === 0,
    'Pending verification': (row) => row.identityStatus === 'pending_verification',
    'Pending initial collection': (row) => row.onboardingStage === 'initial_collection_pending',
    'Failed synchronization': (row) => row.syncStatus === 'sync_failed',
    'Tracking paused': (row) => row.trackingPaused === true,
    'Partial synchronization': (row) => row.syncStatus === 'partially_synced',
    'Observation older than 30 days': (row) => row.latestObservedAt && now - row.latestObservedAt > 30 * DAY,
  };
  const counts = Object.fromEntries(Object.keys(checks).map((label) => [label, 0]));
  const examples = [];
  for (const row of rows) {
    const conditions = Object.keys(checks).filter((label) => checks[label](row));
    conditions.forEach((label) => { counts[label] += 1; });
    if (conditions.length && examples.length < 10) examples.push({ id: row.id, name: row.name, conditions });
  }
  return { counts, rows: examples };
}

function accountLabel(doc) {
  return { id: String(doc._id), name: doc.creator.displayName, handle: doc.handle || null };
}

async function listInstagramAccounts(input) {
  const normalized = normalizeQuery(input);
  if (!normalized.ok) return normalized;
  const { page, now } = normalized.query;
  const pageSize = 20;
  const search = typeof input.q === 'string' ? input.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : undefined;
  const [result] = await Account.aggregate([
    ...accountPipeline(now),
    ...(search ? [{ $match: { $or: [{ 'creator.displayName': { $regex: search, $options: 'i' } }, { handle: { $regex: search, $options: 'i' } }] } }] : []),
    { $facet: { rows: [{ $skip: (page - 1) * pageSize }, { $limit: pageSize }], count: [{ $count: 'total' }] } },
  ]).option({ maxTimeMS: 10000 });
  return { ok: true, rows: result.rows.map(accountLabel), page, total: result.count[0]?.total || 0, pageSize };
}

async function readInstagram(input) {
  const normalized = normalizeQuery(input.sort === 'viewEngagement' ? { ...input, sort: 'views' } : input);
  if (!normalized.ok) return normalized;
  const { query } = normalized;
  query.sort = input.sort || query.sort;
  const requested = [...new Set((typeof input.accountIds === 'string' ? input.accountIds : '').split(',').filter(Boolean).map((id) => id.toLowerCase()))];
  const topPage = Number(input.topPage || 1);
  if (requested.length > 100 || requested.some((id) => !mongoose.isObjectIdOrHexString(id))
    || !Number.isSafeInteger(topPage) || topPage < 1 || topPage > 100000
    || (input.accountSort && !['followersDesc', 'followersAsc'].includes(input.accountSort))
    || (input.platform && input.platform !== PLATFORM)
    || !publicationRange(input, query)) {
    return { ok: false, code: 'invalid_query', message: 'The Instagram scope or period is invalid.' };
  }
  if (!input.observedAt) query.observedAt = query.now;
  const docs = await Account.aggregate(accountPipeline(query.now)).option({ maxTimeMS: 10000 });
  const ids = new Set(requested);
  const scoped = ids.size ? docs.filter((doc) => ids.has(String(doc._id))) : docs;
  if (ids.size && scoped.length !== ids.size) return { ok: false, code: 'account_unavailable', message: 'An Instagram account in this scope is unavailable.' };
  const accounts = new Map(scoped.map((doc) => [String(doc._id), accountRow(doc)]));
  const accountIds = scoped.map((doc) => doc._id);
  const pipeline = postPipeline(accountIds, query);
  const posts = [
    ...pipeline,
    lookup(Classification, '_id', 'contentId', [
      { $match: { active: true, platform: PLATFORM, createdAt: { $lte: query.observedAt } } },
      { $limit: 1 }, { $project: { primaryGenre: 1, reviewRequired: 1, status: 1, reviewStatus: 1 } },
    ], 'classification'),
    { $set: { classification: { $first: '$classification' } } },
  ];
  const [, aggregate, top] = await Promise.all([
    safeCursor(AccountSnapshot.find({
      accountId: { $in: accountIds }, platform: PLATFORM, observedAt: { $lte: query.observedAt },
    }).select('accountId observedAt followerCount contentCount').sort({ accountId: 1, observedAt: 1, _id: -1 }).maxTimeMS(20000).lean().cursor(),
    async (cursor) => {
      for await (const snapshot of cursor) addAccountObservation(accounts.get(String(snapshot.accountId)), snapshot, query);
    }),
    safeCursor(Association.aggregate(posts).allowDiskUse(true).option({ maxTimeMS: 20000 }).cursor(), (cursor) => summarizePosts(cursor, accounts, query)),
    leaderboard(pipeline, accounts, query, topPage),
  ]);
  const rows = [...accounts.values()].map(finishAccount);
  const active = rows.filter((row) => row.published > 0);
  const followers = sumAccounts(rows, 'followers');
  const reported = sumAccounts(rows, 'reportedPosts');
  const withContent = rows.filter((row) => row.collected > 0).length;
  const { counts } = aggregate;
  const rates = rows.filter((row) => row.followerRate != null);
  const accountRows = input.accountSort ? [...rows].sort((a, b) => {
    if (a.followers == null && b.followers == null) return a.id.localeCompare(b.id);
    if (a.followers == null) return 1;
    if (b.followers == null) return -1;
    const order = input.accountSort === 'followersAsc' ? a.followers - b.followers : b.followers - a.followers;
    return order || a.id.localeCompare(b.id);
  }) : rows;
  const visible = accountRows.slice((query.page - 1) * query.pageSize, query.page * query.pageSize);
  return {
    ok: true,
    scope: { platform: PLATFORM, accountIds: requested, timezone: query.timezone, publishedFrom: query.publishedFrom, publishedTo: query.publishedTo, observedAt: query.observedAt, ownership: query.ownership },
    summary: {
      accounts: rows.length, creators: new Set(rows.map((row) => row.creatorId)).size,
      verified: rows.filter((row) => row.identityStatus === 'verified').length,
      followers, reported, collected: counts.collected, withContent, withoutContent: rows.length - withContent,
      publishingAccounts: active.length, publishingCreators: new Set(active.map((row) => row.creatorId)).size,
      meanAccountEngagement: rates.length ? rates.reduce((sum, row) => sum + row.followerRate, 0) / rates.length : null,
      engagementAccounts: rates.length, growthAccounts: rows.filter((row) => row.history.count > 1).length,
    },
    ...aggregate,
    attention: attention(rows, query.now),
    latestObservation: rows.reduce((date, row) => later(date, row.latestObservedAt), aggregate.latestObservation),
    accounts: { page: query.page, pageSize: query.pageSize, total: rows.length, rows: visible },
    audience: sortedBy(rows.filter((row) => row.followers != null), 'followers').slice(0, 10).map(({ id, name, handle, followers: value, followerObservedAt }) => ({ id, name, handle, value, followerObservedAt })),
    publishingAccounts: sortedBy(rows, 'published').slice(0, 12).map(({ id, name, handle, published, owned, associated, latestPublication }) => ({ id, name, handle, value: published, owned, associated, latestPublication })),
    selectedAccounts: requested.length ? scoped.map(accountLabel) : [],
    top: { rows: top, page: topPage, total: query.sort === 'viewEngagement' ? aggregate.viewEngagementCount : aggregate.metrics[METRICS[query.sort] ? query.sort : 'likes'].available, pageSize: TOP_SIZE },
  };
}

module.exports = { readInstagram, listInstagramAccounts };
