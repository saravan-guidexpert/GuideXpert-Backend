'use strict';

const mongoose = require('mongoose');
const UgcContent = require('../../../models/UgcContent');
const UgcContentAssociation = require('../../../models/UgcContentAssociation');
const UgcContentMetricSnapshot = require('../../../models/UgcContentMetricSnapshot');
const UgcAccountMetricSnapshot = require('../../../models/UgcAccountMetricSnapshot');
const { formatName } = require('./present');
const { isExpired } = require('../policy/retention');
const { loadThumbnails } = require('../classification/reviewPreview');
const { mapInChunks } = require('./chunks');

const HISTORY_PER_CONTENT = 50;
const RELATIONSHIPS = {
  owned: ['owned'],
  collaborator: ['collaborator', 'appeared'],
  associated: null,
};

function snapshotFields(row) {
  return {
    observedAt: row.observedAt,
    likeCount: row.likeCount,
    commentCount: row.commentCount,
    viewCount: row.viewCount,
    playCount: row.playCount,
  };
}

async function latestSnapshots(contentIds, cutoff) {
  if (contentIds.length === 0) return new Map();
  const rows = await UgcContentMetricSnapshot.aggregate([
    { $match: { contentId: { $in: contentIds }, observedAt: { $lte: cutoff } } },
    { $sort: { contentId: 1, observedAt: -1, _id: -1 } },
    { $group: {
      _id: '$contentId',
      observedAt: { $first: '$observedAt' },
      likeCount: { $first: '$likeCount' },
      commentCount: { $first: '$commentCount' },
      viewCount: { $first: '$viewCount' },
      playCount: { $first: '$playCount' },
      saveCount: { $first: '$saveCount' },
      shareCount: { $first: '$shareCount' },
      repostCount: { $first: '$repostCount' },
    } },
  ]);
  return new Map(rows.map((row) => [String(row._id), row]));
}

async function historyByContent(contentIds, cutoff) {
  if (contentIds.length === 0) return new Map();
  const rows = await UgcContentMetricSnapshot.aggregate([
    { $match: { contentId: { $in: contentIds }, observedAt: { $lte: cutoff } } },
    { $sort: { contentId: 1, observedAt: 1, _id: 1 } },
    { $group: { _id: '$contentId', snapshots: { $push: '$$ROOT' } } },
    { $project: { snapshots: { $slice: ['$snapshots', -HISTORY_PER_CONTENT] } } },
  ]);
  return new Map(rows.map((row) => [String(row._id), row.snapshots.map(snapshotFields)]));
}

function associationFilter(accounts, query) {
  const relationships = RELATIONSHIPS[query.ownership];
  const filter = { accountId: { $in: accounts.map((account) => account._id) } };
  if (relationships) filter.relationship = { $in: relationships };
  if (query.publishedFrom || query.publishedTo) {
    filter.publishedAt = {};
    if (query.publishedFrom) filter.publishedAt.$gte = query.publishedFrom;
    if (query.publishedTo) filter.publishedAt.$lte = query.publishedTo;
  }
  return filter;
}

function inContentScope(content, query) {
  return content
    && !(content.publishedAt && new Date(content.publishedAt) > query.observedAt)
    && (!query.format || formatName(content) === query.format);
}

function outsideYouTubeRetention(content, snapshot, query) {
  return (snapshot && isExpired(snapshot.observedAt, query.now, 'statistic', query.capabilities))
    || isExpired(content.lastObservedAt, query.now, 'metadata', query.capabilities);
}

// Turns the stored rows of one creator or account into report items. Pure: no database access, so the single-account
// reads and the batched directory read share exactly the same rules for dates, retention and missing observations.
function assembleItems({ selected, accounts, contentById, history, latest, query }) {
  const cutoff = new Date(query.observedAt);
  const accountById = new Map(accounts.map((account) => [String(account._id), account]));
  const items = [];
  const scoped = [];
  const matchedCountByAccount = {};
  const excludedWithoutObservationByAccount = {};
  let matchedCount = 0;
  let excludedWithoutObservation = 0;
  for (const association of selected) {
    const content = contentById.get(String(association.contentId));
    if (!content) continue;
    if (content.publishedAt && new Date(content.publishedAt) > cutoff) continue;
    const accountKey = String(association.accountId);
    matchedCountByAccount[accountKey] = (matchedCountByAccount[accountKey] || 0) + 1;
    matchedCount += 1;
    if (!inContentScope(content, query)) continue;
    const account = accountById.get(accountKey);
    const snapshot = latest.get(String(content._id)) || null;
    let snapshots = history.get(String(content._id)) || [];
    if (query.operational && account && account.platform === 'youtube') {
      if (outsideYouTubeRetention(content, snapshot, query)) {
        excludedWithoutObservation += 1;
        excludedWithoutObservationByAccount[accountKey] = (excludedWithoutObservationByAccount[accountKey] || 0) + 1;
        continue;
      }
      snapshots = snapshots.filter((row) => !isExpired(row.observedAt, query.now, 'statistic', query.capabilities));
    }
    // Keep every filtered association, including posts with no metric observation.
    // Genre classification coverage must describe the whole collected sample, while
    // performance deliberately stays missing for posts without observations.
    scoped.push({ content, association, snapshot });
    if (!snapshot) {
      excludedWithoutObservation += 1;
      excludedWithoutObservationByAccount[accountKey] = (excludedWithoutObservationByAccount[accountKey] || 0) + 1;
      continue;
    }
    items.push({ content, association, snapshot, snapshots });
  }
  return { items, scoped, matchedCount, matchedCountByAccount, excludedWithoutObservation, excludedWithoutObservationByAccount };
}

async function loadItems(accounts, query) {
  const associations = await UgcContentAssociation.find(associationFilter(accounts, query))
    .sort({ publishedAt: -1, contentId: 1 })
    .limit(query.sampleLimit + 1)
    .lean();
  const truncated = associations.length > query.sampleLimit;
  const selected = truncated ? associations.slice(0, query.sampleLimit) : associations;
  const contentIds = selected.map((association) => association.contentId);
  const [contentRows, history, latest] = await Promise.all([
    contentIds.length ? UgcContent.find({ _id: { $in: contentIds } }).lean() : [],
    historyByContent(contentIds, query.observedAt),
    latestSnapshots(contentIds, query.observedAt),
  ]);
  const contentById = new Map(contentRows.map((row) => [String(row._id), row]));
  const assembled = assembleItems({ selected, accounts, contentById, history, latest, query });
  // Stored thumbnails come from the persisted provider execution. Read only.
  const thumbnails = await loadThumbnails(assembled.items.map((item) => item.content), query.now || new Date());
  for (const item of assembled.items) item.thumbnail = thumbnails.get(String(item.content._id)) || null;
  return { ...assembled, truncated };
}

// Newest observations per account, oldest first. A creator with several accounts and a frequent schedule passes a
// fixed total quickly, so the cap is per account: reading the oldest rows instead would freeze the latest audience.
const ACCOUNT_SNAPSHOT_BUDGET = 200;
const MIN_ACCOUNT_SNAPSHOTS = 30;

function accountSnapshotLimit(accountCount) {
  return Math.min(ACCOUNT_SNAPSHOT_BUDGET, Math.max(MIN_ACCOUNT_SNAPSHOTS, Math.floor(ACCOUNT_SNAPSHOT_BUDGET / Math.max(1, accountCount))));
}

async function readAccountSnapshots(accountIds, cutoff, perAccount) {
  if (!accountIds.length) return [];
  const rows = await UgcAccountMetricSnapshot.aggregate([
    { $match: { accountId: { $in: accountIds }, observedAt: { $lte: cutoff } } },
    { $group: { _id: '$accountId', rows: { $topN: { n: perAccount, sortBy: { observedAt: -1, _id: -1 }, output: '$$ROOT' } } } },
  ]).option({ allowDiskUse: true, maxTimeMS: 15000 });
  return rows.flatMap((row) => row.rows).sort((left, right) => new Date(left.observedAt) - new Date(right.observedAt)
    || String(left._id).localeCompare(String(right._id)));
}

function visibleAccountSnapshots(rows, accounts, query) {
  const byId = new Map(accounts.map((account) => [String(account._id), account]));
  return rows.filter((row) => {
    const account = byId.get(String(row.accountId));
    if (!query.operational || !account || account.platform !== 'youtube') return true;
    return !isExpired(row.observedAt, query.now, 'statistic', query.capabilities);
  });
}

// latestAccountSnapshotOnly: the caller uses each account's newest observation only (not its history), so only that
// one is read per account.
async function loadBundle(accounts, creator, query, { latestAccountSnapshotOnly = false } = {}) {
  const accountIds = accounts.map((account) => account._id);
  const [accountRows, loaded] = await Promise.all([
    readAccountSnapshots(accountIds, query.observedAt, latestAccountSnapshotOnly ? 1 : accountSnapshotLimit(accounts.length)),
    loadItems(accounts, query),
  ]);
  return {
    creator,
    account: accounts.length === 1 ? accounts[0] : null,
    accounts,
    accountSnapshots: visibleAccountSnapshots(accountRows, accounts, query),
    ...loaded,
  };
}

// Directory read for a page of creators at once: a handful of set-based queries instead of a full read per creator.
// Only what a directory row shows is loaded (latest account observation and each post's latest metrics): no history,
// classification coverage or thumbnails. Rules for what counts as a post are shared through assembleItems.
function publishedNewestFirst(left, right) {
  const leftTime = left.publishedAt ? new Date(left.publishedAt).getTime() : -Infinity;
  const rightTime = right.publishedAt ? new Date(right.publishedAt).getTime() : -Infinity;
  if (leftTime !== rightTime) return rightTime > leftTime ? 1 : -1;
  const leftId = String(left.contentId);
  const rightId = String(right.contentId);
  if (leftId === rightId) return 0;
  return leftId < rightId ? -1 : 1;
}

function emptyBundle(group) {
  return {
    creator: group.creator,
    accounts: group.accounts,
    accountSnapshots: [],
    items: [],
    scoped: [],
    truncated: false,
    matchedCount: 0,
    matchedCountByAccount: {},
    excludedWithoutObservation: 0,
    excludedWithoutObservationByAccount: {},
  };
}

async function loadDirectoryBundles(groups, query) {
  const accountIds = groups.flatMap((group) => group.accounts.map((account) => account._id));
  const result = new Map();
  if (!accountIds.length) {
    for (const group of groups) result.set(String(group.creator._id), emptyBundle(group));
    return result;
  }
  const filter = associationFilter(accountIds.map((_id) => ({ _id })), query);
  const [snapshotRows, perAccount] = await Promise.all([
    UgcAccountMetricSnapshot.aggregate([
      { $match: { accountId: { $in: accountIds }, observedAt: { $lte: query.observedAt } } },
      { $group: { _id: '$accountId', row: { $topN: { n: 1, sortBy: { observedAt: -1, _id: -1 }, output: '$$ROOT' } } } },
    ]).option({ maxTimeMS: 15000 }),
    // Newest posts of every account. A creator's newest posts are among its accounts' newest posts, so merging the
    // per-account lists reproduces the creator-wide newest-first sample without a per-row join to the creator.
    UgcContentAssociation.aggregate([
      { $match: filter },
      { $group: { _id: '$accountId', rows: { $topN: { n: query.sampleLimit + 1, sortBy: { publishedAt: -1, contentId: 1 },
        output: { accountId: '$accountId', contentId: '$contentId', relationship: '$relationship', publishedAt: '$publishedAt' } } } } },
    ]).option({ allowDiskUse: true, maxTimeMS: 20000 }),
  ]);
  const rowsByAccount = new Map(perAccount.map((row) => [String(row._id), row.rows]));
  const sampleByCreator = new Map();
  const wanted = new Map();
  for (const group of groups) {
    const merged = group.accounts.flatMap((account) => rowsByAccount.get(String(account._id)) || [])
      .sort(publishedNewestFirst)
      .slice(0, query.sampleLimit + 1);
    sampleByCreator.set(String(group.creator._id), merged);
    for (const row of merged.slice(0, query.sampleLimit)) wanted.set(String(row.contentId), row.contentId);
  }
  const contentIds = [...wanted.values()];
  const [contentRows, latestRows] = await Promise.all([
    mapInChunks(contentIds, (ids) => UgcContent.find({ _id: { $in: ids } })
      .select('platform platformContentId contentType contentTypeAvailability publishedAt lastObservedAt').lean()),
    mapInChunks(contentIds, (ids) => latestSnapshots(ids, query.observedAt).then((map) => [...map.values()])),
  ]);
  const contentById = new Map(contentRows.map((row) => [String(row._id), row]));
  const latest = new Map(latestRows.map((row) => [String(row._id), row]));
  const snapshotByAccount = new Map(snapshotRows.map((row) => [String(row._id), row.row[0]]));
  for (const group of groups) {
    const rows = sampleByCreator.get(String(group.creator._id)) || [];
    const truncated = rows.length > query.sampleLimit;
    const selected = truncated ? rows.slice(0, query.sampleLimit) : rows;
    const assembled = assembleItems({ selected, accounts: group.accounts, contentById, history: new Map(), latest, query });
    const accountSnapshots = visibleAccountSnapshots(
      group.accounts.map((account) => snapshotByAccount.get(String(account._id))).filter(Boolean),
      group.accounts,
      query,
    ).sort((left, right) => new Date(left.observedAt) - new Date(right.observedAt));
    result.set(String(group.creator._id), { creator: group.creator, accounts: group.accounts, accountSnapshots, truncated, ...assembled });
  }
  return result;
}

// How many posts each account really has, under the same inclusion rules as the report items but over every stored
// post, not the newest sample. Reads only the fields those rules look at.
async function countCollected(accounts, query) {
  const counts = new Map(accounts.map((account) => [String(account._id), { tracked: 0, owned: 0, collaboratorAssociated: 0 }]));
  const associations = await UgcContentAssociation.find(associationFilter(accounts, query))
    .select('accountId contentId relationship').lean();
  const ids = [...new Map(associations.map((row) => [String(row.contentId), row.contentId])).values()];
  const [contentRows, latestRows] = await Promise.all([
    mapInChunks(ids, (part) => UgcContent.find({ _id: { $in: part } })
      .select('platform publishedAt lastObservedAt contentType contentTypeAvailability').lean()),
    mapInChunks(ids, (part) => UgcContentMetricSnapshot.aggregate([
      { $match: { contentId: { $in: part }, observedAt: { $lte: query.observedAt } } },
      { $group: { _id: '$contentId', observedAt: { $max: '$observedAt' } } },
    ])),
  ]);
  const { items } = assembleItems({
    selected: associations,
    accounts,
    contentById: new Map(contentRows.map((row) => [String(row._id), row])),
    history: new Map(),
    latest: new Map(latestRows.map((row) => [String(row._id), row])),
    query,
  });
  for (const item of items) {
    const entry = counts.get(String(item.association.accountId));
    entry.tracked += 1;
    if (item.association.relationship === 'owned') entry.owned += 1;
    else entry.collaboratorAssociated += 1;
  }
  return counts;
}

module.exports = {
  countCollected,
  HISTORY_PER_CONTENT,
  RELATIONSHIPS,
  loadBundle,
  loadDirectoryBundles,
  assembleItems,
  accountSnapshotLimit,
  associationFilter,
  inContentScope,
  latestSnapshots,
  outsideYouTubeRetention,
};
