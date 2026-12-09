'use strict';

// FROZEN COPY of services/ugc/analytics/load.js at main eac27be (before the performance work), kept as a test oracle: the optimized
// code must return exactly what this returns. Only the require paths differ. Do not edit.

const UgcContent = require('../../../models/UgcContent');
const UgcContentAssociation = require('../../../models/UgcContentAssociation');
const UgcContentMetricSnapshot = require('../../../models/UgcContentMetricSnapshot');
const UgcAccountMetricSnapshot = require('../../../models/UgcAccountMetricSnapshot');
const { formatName } = require('../../../services/ugc/analytics/present');
const { isExpired } = require('../../../services/ugc/policy/retention');
const { loadThumbnails } = require('../../../services/ugc/classification/reviewPreview');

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

async function loadItems(accounts, query) {
  const associations = await UgcContentAssociation.find(associationFilter(accounts, query))
    .sort({ publishedAt: -1, contentId: 1 })
    .limit(query.sampleLimit + 1)
    .lean();
  const truncated = associations.length > query.sampleLimit;
  const kept = truncated ? associations.slice(0, query.sampleLimit) : associations;
  const selected = kept;
  const contentIds = selected.map((association) => association.contentId);
  const [contentRows, history, latest] = await Promise.all([
    contentIds.length ? UgcContent.find({ _id: { $in: contentIds } }).lean() : [],
    historyByContent(contentIds, query.observedAt),
    latestSnapshots(contentIds, query.observedAt),
  ]);
  const contentById = new Map(contentRows.map((row) => [String(row._id), row]));
  const cutoff = new Date(query.observedAt);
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
    const account = accounts.find((row) => String(row._id) === String(association.accountId));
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
  // Stored thumbnails come from the persisted provider execution. Read only.
  const thumbnails = await loadThumbnails(items.map((item) => item.content), query.now || new Date());
  for (const item of items) item.thumbnail = thumbnails.get(String(item.content._id)) || null;
  return {
    items,
    scoped,
    truncated,
    matchedCount,
    matchedCountByAccount,
    excludedWithoutObservation,
    excludedWithoutObservationByAccount,
  };
}

async function loadBundle(accounts, creator, query) {
  const accountIds = accounts.map((account) => account._id);
  const [accountSnapshots, loaded] = await Promise.all([
    UgcAccountMetricSnapshot.find({ accountId: { $in: accountIds }, observedAt: { $lte: query.observedAt } }).sort({ observedAt: 1 }).limit(200).lean()
      .then((rows) => rows.filter((row) => {
        const account = accounts.find((item) => String(item._id) === String(row.accountId));
        if (!query.operational || !account || account.platform !== 'youtube') return true;
        return !isExpired(row.observedAt, query.now, 'statistic', query.capabilities);
      })),
    loadItems(accounts, query),
  ]);
  return {
    creator,
    account: accounts.length === 1 ? accounts[0] : null,
    accounts,
    accountSnapshots,
    ...loaded,
  };
}

module.exports = {
  HISTORY_PER_CONTENT,
  RELATIONSHIPS,
  loadBundle,
  associationFilter,
  inContentScope,
  latestSnapshots,
  outsideYouTubeRetention,
};
