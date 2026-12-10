'use strict';

const mongoose = require('mongoose');
const UgcCreator = require('../../../models/UgcCreator');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcContent = require('../../../models/UgcContent');
const UgcContentAssociation = require('../../../models/UgcContentAssociation');
const UgcContentMetricSnapshot = require('../../../models/UgcContentMetricSnapshot');
const UgcAccountMetricSnapshot = require('../../../models/UgcAccountMetricSnapshot');
const UgcSynchronization = require('../../../models/UgcSynchronization');
const { publicPermalink } = require('../permalink');
const {
  COMPARISONS,
  selectAccountPair,
  accountChange,
  compareContent,
  followerEngagement,
  viewEngagement,
  engagementTrend,
  buildInsights,
  latestSuccessfulSync,
  momentumFromPoints,
  delta,
  velocity,
  metricState,
} = require('./performanceMath');

const MAX_RANGE_MS = 366 * 24 * 60 * 60 * 1000;
const MAX_ACCOUNT_SNAPSHOTS = 120;
// Every account observation of a comparison window (at most 366 days, collected a few times a day). Read newest
// first, so the comparison pair is always the newest even past this bound.
const MAX_WINDOW_ACCOUNT_SNAPSHOTS = 1500;
// Newest observations kept per post for its momentum series (momentum reads the last three).
const HISTORY_PER_POST = 20;
// Accounts of one creator compared at a time.
const ACCOUNT_CONCURRENCY = 4;
const MAX_CONTENT = 50;
const MAX_PAGE_SIZE = 25;

function failure(code, message) {
  return { ok: false, code, message };
}

function objectId(value) {
  return mongoose.Types.ObjectId.isValid(value) ? value : null;
}

function pageArgs(input) {
  const page = input.page == null || input.page === '' ? 1 : Number(input.page);
  const pageSize = input.pageSize == null || input.pageSize === '' ? 10 : Number(input.pageSize);
  if (!Number.isInteger(page) || page < 1 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
    return failure('invalid_query', 'The page bounds are not valid.');
  }
  return { ok: true, page, pageSize };
}

function rangeArgs(input, now) {
  const from = input.from ? new Date(input.from) : new Date(now.getTime() - (120 * 24 * 60 * 60 * 1000));
  const to = input.to ? new Date(input.to) : now;
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to || to - from > MAX_RANGE_MS) {
    return failure('invalid_query', 'The date range is not valid.');
  }
  return { ok: true, from, to };
}

function usable(metric) {
  const state = metricState(metric);
  if (state.status !== 'present' && state.status !== 'zero') return null;
  return state.value;
}

const COLLECTION_GRACE_MS = 2 * 60 * 1000;

function collectionEnd(at) {
  return new Date(new Date(at).getTime() + COLLECTION_GRACE_MS);
}

function asItem(content, association, snapshot, history) {
  return {
    contentId: String(content._id),
    platformContentId: content.platformContentId,
    platform: content.platform || null,
    format: content.contentTypeAvailability === 'present' && content.contentType ? content.contentType : 'unknown',
    permalink: publicPermalink(content.permalink, content),
    relationship: association.relationship,
    publishedAt: content.publishedAt,
    likes: snapshot ? snapshot.likeCount : { availability: 'missing', value: null },
    comments: snapshot ? snapshot.commentCount : { availability: 'missing', value: null },
    views: snapshot ? snapshot.viewCount : { availability: 'missing', value: null },
    history,
  };
}

function historyFor(snapshots) {
  const views = [];
  const interactions = [];
  for (const row of snapshots) {
    const view = usable(row.viewCount);
    if (view != null) views.push({ observedAt: row.observedAt, value: view });
    const likes = usable(row.likeCount);
    const comments = usable(row.commentCount);
    if (likes != null && comments != null) interactions.push({ observedAt: row.observedAt, value: likes + comments });
  }
  if (views.length > 0) return views;
  return interactions;
}

async function loadAccount(accountId) {
  if (!objectId(accountId)) return failure('invalid_query', 'An account id is required.');
  const account = await UgcCreatorAccount.findOne({ _id: accountId, deletionStatus: null }).lean();
  if (!account || account.status !== 'active') return failure('account_unavailable', 'The tracked account is not active.');
  const creator = await UgcCreator.findById(account.creatorId).lean();
  if (!creator || creator.status !== 'active') return failure('creator_archived', 'The creator is not active.');
  return { ok: true, account, creator };
}

function withheld(account) {
  return {
    ok: true,
    withheld: true,
    reason: 'derived_analytics_approval_pending',
    platform: 'youtube',
    accountId: String(account._id),
    creatorId: String(account.creatorId),
  };
}

async function buildAccountPerformance(account, input) {
  if (account.platform === 'youtube') return withheld(account);
  const now = input.now instanceof Date ? input.now : new Date();
  const comparison = input.comparison || 'previous_latest';
  if (!COMPARISONS.includes(comparison)) return failure('invalid_query', 'The comparison is not valid.');
  const bounds = rangeArgs(input, now);
  if (!bounds.ok) return bounds;
  // Newest first, then oldest first: reading the oldest rows of a long window made a weeks-old pair the "latest".
  const snapshots = (await UgcAccountMetricSnapshot.find({
    accountId: account._id,
    observedAt: { $gte: bounds.from, $lte: bounds.to },
  }).sort({ observedAt: -1, _id: -1 }).limit(MAX_WINDOW_ACCOUNT_SNAPSHOTS)
    .select('observedAt followerCount followingCount contentCount')
    .lean()).reverse();
  const pair = selectAccountPair(snapshots, comparison, { from: input.from, to: input.to });
  if (pair.status !== 'present') {
    return {
      ok: true,
      platform: account.platform,
      accountId: String(account._id),
      creatorId: String(account.creatorId),
      comparison,
      status: 'unavailable',
      reason: pair.reason || 'insufficient_data',
      boundaries: { requestedFrom: bounds.from, requestedTo: bounds.to, from: null, to: null },
      snapshotCount: snapshots.length,
    };
  }
  const accountDelta = accountChange(pair.from, pair.to);
  const associations = await UgcContentAssociation.find({ accountId: account._id })
    .sort({ firstObservedAt: -1 })
    .limit(MAX_CONTENT)
    .select('contentId relationship firstObservedAt lastObservedAt publishedAt')
    .lean();
  const contentIds = associations.map((row) => row.contentId);
  const contents = contentIds.length
    ? await UgcContent.find({ _id: { $in: contentIds } })
      .select('platformContentId publishedAt contentType contentTypeAvailability platform permalink')
      .lean()
    : [];
  const contentById = new Map(contents.map((row) => [String(row._id), row]));
  // Per post: its newest observations up to the latest collection, and its newest observation up to the previous
  // one. (A single read of the window's oldest rows, capped for all posts together, left out the recent
  // observations the comparison is about once a window held more than a few days of collections.)
  const fields = { _id: '$_id', contentId: '$contentId', observedAt: '$observedAt', likeCount: '$likeCount', commentCount: '$commentCount', viewCount: '$viewCount' };
  const upTo = (end) => ({ contentId: { $in: contentIds }, accountId: account._id, observedAt: { $gte: bounds.from, $lte: collectionEnd(end) } });
  const newestFirst = { observedAt: -1, _id: -1 };
  const [recentRows, previousRows] = contentIds.length ? await Promise.all([
    UgcContentMetricSnapshot.aggregate([
      { $match: upTo(pair.to.observedAt) },
      { $group: { _id: '$contentId', rows: { $topN: { n: HISTORY_PER_POST, sortBy: newestFirst, output: fields } } } },
    ]).option({ maxTimeMS: 15000 }),
    UgcContentMetricSnapshot.aggregate([
      { $match: upTo(pair.from.observedAt) },
      { $group: { _id: '$contentId', row: { $top: { sortBy: newestFirst, output: fields } } } },
    ]).option({ maxTimeMS: 15000 }),
  ]) : [[], []];
  const recentByContent = new Map(recentRows.map((row) => [String(row._id), row.rows]));
  const previousByContent = new Map(previousRows.map((row) => [String(row._id), row.row]));
  const fromTime = new Date(pair.from.observedAt).getTime();
  const previousItems = [];
  const latestItems = [];
  for (const association of associations) {
    const content = contentById.get(String(association.contentId));
    if (!content) continue;
    const recent = recentByContent.get(String(association.contentId)) || [];
    // Each post's newest observation up to the previous collection, and its newest one after it, up to the latest.
    const previous = previousByContent.get(String(association.contentId)) || null;
    const latest = recent.length && new Date(recent[0].observedAt).getTime() > fromTime ? recent[0] : null;
    const history = historyFor([...recent].reverse());
    const base = { ...content, relationship: association.relationship };
    if (previous) previousItems.push(asItem(base, association, previous, history));
    if (latest) latestItems.push(asItem(base, association, latest, history));
  }
  const posts = accountDelta.posts;
  const compared = compareContent(
    previousItems,
    latestItems,
    pair.from.observedAt,
    pair.to.observedAt,
    posts.status === 'present' ? posts.absolute : null
  );
  const previousFollowers = followerEngagement(previousItems, pair.from.followerCount);
  const latestFollowers = followerEngagement(latestItems, pair.to.followerCount);
  const previousViews = viewEngagement(previousItems);
  const latestViews = viewEngagement(latestItems);
  const engagement = {
    followerBased: {
      previous: previousFollowers,
      latest: latestFollowers,
      trend: engagementTrend(previousFollowers, latestFollowers),
    },
    viewBased: {
      previous: previousViews,
      latest: latestViews,
      trend: engagementTrend(previousViews, latestViews),
    },
    mixedRanking: false,
  };
  const syncs = await UgcSynchronization.find({ accountId: account._id })
    .sort({ startedAt: -1 })
    .limit(40)
    .select('status intent scope startedAt completedAt occurrenceWindow occurrenceIstDate error discoveredContentIds refreshedContentIds')
    .lean();
  const sync = latestSuccessfulSync(syncs);
  const report = {
    followers: accountDelta.followers,
    following: accountDelta.following,
    posts,
    from: pair.from.observedAt,
    to: pair.to.observedAt,
    elapsed: accountDelta.elapsed,
  };
  const insights = buildInsights({ account: report, rows: compared.rows, coverage: compared.coverage });
  const sum = (rows, field) => rows.reduce((total, row) => (
    row[field] && row[field].status === 'present' ? total + row[field].absolute : total
  ), 0);
  return {
    ok: true,
    platform: account.platform,
    accountId: String(account._id),
    creatorId: String(account.creatorId),
    handle: account.handle || null,
    comparison,
    status: 'present',
    boundaries: {
      requestedFrom: bounds.from,
      requestedTo: bounds.to,
      from: pair.from.observedAt,
      to: pair.to.observedAt,
      elapsedHours: accountDelta.elapsed.elapsedHours,
      elapsedMs: accountDelta.elapsed.elapsedMs,
    },
    account: report,
    coverage: compared.coverage,
    content: compared.rows,
    engagement,
    insights,
    latestSyncReport: {
      latestSuccess: sync.latestSuccess,
      latestAttempt: sync.latestAttempt,
      failedAttemptKeptHistory: sync.failedAttemptKeptHistory,
      window: sync.latestSuccess ? sync.latestSuccess.occurrenceWindow : null,
      istDate: sync.latestSuccess ? sync.latestSuccess.occurrenceIstDate : null,
      followerDelta: accountDelta.followers,
      matchedSample: compared.coverage.matchedCount,
      newlyDiscovered: compared.coverage.newlyDiscovered,
      previouslyObservedMissing: compared.coverage.absentFromLatestSample,
      likeDelta: sum(compared.matchedRows, 'likes'),
      commentDelta: sum(compared.matchedRows, 'comments'),
      viewDelta: sum(compared.matchedRows, 'views'),
      engagementTrend: engagement.followerBased.trend,
      elapsedHours: accountDelta.elapsed.elapsedHours,
    },
    snapshotCount: snapshots.length,
    timezone: 'Asia/Kolkata',
  };
}

async function readAccountChanges(input = {}) {
  const loaded = await loadAccount(input.accountId);
  if (!loaded.ok) return loaded;
  return buildAccountPerformance(loaded.account, input);
}

async function readAccountHistory(input = {}) {
  const loaded = await loadAccount(input.accountId);
  if (!loaded.ok) return loaded;
  if (loaded.account.platform === 'youtube') return withheld(loaded.account);
  const now = input.now instanceof Date ? input.now : new Date();
  const bounds = rangeArgs(input, now);
  if (!bounds.ok) return bounds;
  const paging = pageArgs(input);
  if (!paging.ok) return paging;
  const filter = { accountId: loaded.account._id, observedAt: { $gte: bounds.from, $lte: bounds.to } };
  const total = await UgcAccountMetricSnapshot.countDocuments(filter);
  const snapshots = await UgcAccountMetricSnapshot.find(filter)
    .sort({ observedAt: -1 })
    .skip((paging.page - 1) * paging.pageSize)
    .limit(paging.pageSize)
    .select('observedAt followerCount followingCount contentCount')
    .lean();
  const syncs = await UgcSynchronization.find({
    accountId: loaded.account._id,
    startedAt: { $gte: bounds.from, $lte: bounds.to },
  }).sort({ startedAt: -1 }).limit(paging.pageSize)
    .select('status intent startedAt completedAt occurrenceWindow occurrenceIstDate error')
    .lean();
  return {
    ok: true,
    accountId: String(loaded.account._id),
    platform: loaded.account.platform,
    page: paging.page,
    pageSize: paging.pageSize,
    total,
    boundaries: {
      requestedFrom: bounds.from,
      requestedTo: bounds.to,
      from: snapshots.length ? snapshots[snapshots.length - 1].observedAt : null,
      to: snapshots.length ? snapshots[0].observedAt : null,
    },
    snapshots,
    synchronizations: syncs,
    timezone: 'Asia/Kolkata',
  };
}

async function readAccountContentPerformance(input = {}) {
  const changes = await readAccountChanges(input);
  if (!changes.ok || changes.withheld) return changes;
  const paging = pageArgs(input);
  if (!paging.ok) return paging;
  const rows = changes.content || [];
  const start = (paging.page - 1) * paging.pageSize;
  return {
    ok: true,
    accountId: changes.accountId,
    platform: changes.platform,
    page: paging.page,
    pageSize: paging.pageSize,
    total: rows.length,
    coverage: changes.coverage,
    content: rows.slice(start, start + paging.pageSize),
    timezone: 'Asia/Kolkata',
  };
}

async function readContentPerformance(input = {}) {
  if (!objectId(input.contentId)) return failure('invalid_query', 'A content id is required.');
  const content = await UgcContent.findById(input.contentId)
    .select('platform platformContentId publishedAt contentType contentTypeAvailability permalink')
    .lean();
  if (!content) return failure('content_unavailable', 'The content is not available.');
  const association = await UgcContentAssociation.findOne({ contentId: content._id, relationship: 'owned' })
    .select('accountId relationship')
    .lean()
    || await UgcContentAssociation.findOne({ contentId: content._id })
      .select('accountId relationship')
      .lean();
  if (!association) return failure('content_unavailable', 'The content is not available.');
  const account = await UgcCreatorAccount.findOne({ _id: association.accountId, deletionStatus: null }).select('platform status').lean();
  if (!account || account.status !== 'active') return failure('account_unavailable', 'The tracked account is not active.');
  if (account.platform === 'youtube' || content.platform === 'youtube') {
    return {
      ok: true,
      withheld: true,
      reason: 'derived_analytics_approval_pending',
      platform: 'youtube',
      contentId: String(content._id),
    };
  }
  const now = input.now instanceof Date ? input.now : new Date();
  const bounds = rangeArgs(input, now);
  if (!bounds.ok) return bounds;
  // The newest observations of the window, oldest first: previous and latest are the last two.
  const snapshots = (await UgcContentMetricSnapshot.find({
    contentId: content._id,
    observedAt: { $gte: bounds.from, $lte: bounds.to },
  }).sort({ observedAt: -1, _id: -1 }).limit(MAX_ACCOUNT_SNAPSHOTS)
    .select('observedAt likeCount commentCount viewCount')
    .lean()).reverse();
  const points = historyFor(snapshots);
  const viewPoints = snapshots
    .map((row) => ({ observedAt: row.observedAt, value: usable(row.viewCount) }))
    .filter((row) => row.value != null);
  const previous = snapshots.length >= 2 ? snapshots[snapshots.length - 2] : null;
  const latest = snapshots.length ? snapshots[snapshots.length - 1] : null;
  const viewVelocity = previous && latest && usable(previous.viewCount) != null && usable(latest.viewCount) != null
    ? velocity(usable(previous.viewCount), usable(latest.viewCount), previous.observedAt, latest.observedAt)
    : { status: 'unavailable', perHour: null };
  return {
    ok: true,
    contentId: String(content._id),
    platformContentId: content.platformContentId,
    platform: content.platform,
    relationship: association.relationship,
    owned: association.relationship === 'owned',
    publishedAt: content.publishedAt,
    series: snapshots.map((row) => ({
      observedAt: row.observedAt,
      likes: row.likeCount,
      comments: row.commentCount,
      views: row.viewCount,
    })),
    deltas: previous && latest ? {
      likes: delta(previous.likeCount, latest.likeCount),
      comments: delta(previous.commentCount, latest.commentCount),
      views: delta(previous.viewCount, latest.viewCount),
    } : null,
    viewVelocity,
    momentum: momentumFromPoints(viewPoints.length ? viewPoints : points),
    boundaries: {
      requestedFrom: bounds.from,
      requestedTo: bounds.to,
      from: snapshots.length ? snapshots[0].observedAt : null,
      to: snapshots.length ? snapshots[snapshots.length - 1].observedAt : null,
    },
    sampleSize: snapshots.length,
    timezone: 'Asia/Kolkata',
  };
}

async function readCreatorPerformance(input = {}) {
  if (!objectId(input.creatorId)) return failure('invalid_query', 'A creator id is required.');
  const creator = await UgcCreator.findById(input.creatorId).lean();
  if (!creator || creator.status !== 'active') return failure('creator_archived', 'The creator is not active.');
  const accounts = await UgcCreatorAccount.find({ creatorId: creator._id, status: 'active', deletionStatus: null })
    .sort({ platform: 1 })
    .limit(20)
    .select('platform handle status creatorId')
    .lean();
  // A few accounts at a time instead of one after another; results keep the account order.
  const performances = new Array(accounts.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(ACCOUNT_CONCURRENCY, accounts.length) }, async () => {
    while (next < accounts.length) {
      const index = next;
      next += 1;
      performances[index] = await buildAccountPerformance(accounts[index], { ...input, comparison: input.comparison || 'previous_latest' });
    }
  }));
  return {
    ok: true,
    creatorId: String(creator._id),
    displayName: creator.displayName,
    accounts: performances,
  };
}

module.exports = {
  readAccountChanges,
  readAccountHistory,
  readAccountContentPerformance,
  readContentPerformance,
  readCreatorPerformance,
};
