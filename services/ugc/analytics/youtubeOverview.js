'use strict';

const Account = require('../../../models/UgcCreatorAccount');
const Creator = require('../../../models/UgcCreator');
const Association = require('../../../models/UgcContentAssociation');
const Content = require('../../../models/UgcContent');
const AccountSnapshot = require('../../../models/UgcAccountMetricSnapshot');
const ContentSnapshot = require('../../../models/UgcContentMetricSnapshot');
const { publicPolicy } = require('../policy/capabilities');
const { STANDARD_RETENTION_DAYS, addCalendarDays } = require('../policy/retention');
const { mapInChunks } = require('./chunks');

const QUERY_MS = 10000;

// A metric counts only when the provider reported a real number (including a reported zero).
function counted(metric) {
  return Boolean(metric)
    && (metric.availability === 'present' || metric.availability === 'zero')
    && typeof metric.value === 'number';
}

function later(current, candidate) {
  if (!candidate) return current;
  return !current || new Date(candidate) > new Date(current) ? candidate : current;
}

// Read as a set: the connected channels are a small list that is resolved once, and the video and snapshot rows are read
// by id in bounded batches. The earlier version joined every association row to its account, creator, video and
// snapshot with a correlated lookup (four per row), so it took seconds on a library of a few tens of thousands of videos.
async function readYouTubeOverview({ now = new Date() } = {}) {
  const cutoff = addCalendarDays(now, -STANDARD_RETENTION_DAYS);
  const [accounts, creatorRows] = await Promise.all([
    Account.find({ status: 'active', platform: 'youtube', deletionStatus: null })
      .select('creatorId identityStatus').lean().maxTimeMS(QUERY_MS),
    Creator.find({ status: 'active' }).select('_id').lean().maxTimeMS(QUERY_MS),
  ]);
  const activeCreators = new Set(creatorRows.map((row) => String(row._id)));
  const channels = accounts.filter((account) => activeCreators.has(String(account.creatorId)));
  const channelIds = channels.map((account) => account._id);

  const [accountSnapshots, links] = channelIds.length ? await Promise.all([
    AccountSnapshot.aggregate([
      { $match: { accountId: { $in: channelIds }, platform: 'youtube', observedAt: { $gt: cutoff, $lte: now } } },
      { $sort: { accountId: 1, observedAt: -1, _id: -1 } },
      { $group: { _id: '$accountId', observedAt: { $first: '$observedAt' }, contentCount: { $first: '$contentCount' } } },
    ]).option({ allowDiskUse: true, maxTimeMS: QUERY_MS }),
    Association.find({ platform: 'youtube', accountId: { $in: channelIds } })
      .select({ accountId: 1, contentId: 1, _id: 0 }).lean().maxTimeMS(QUERY_MS),
  ]) : [[], []];

  const latestByChannel = new Map(accountSnapshots.map((row) => [String(row._id), row]));
  let reportedVideos = 0;
  let reportingChannels = 0;
  let accountLatest = null;
  for (const channel of channels) {
    const snapshot = latestByChannel.get(String(channel._id));
    if (!snapshot) continue;
    accountLatest = later(accountLatest, snapshot.observedAt);
    if (counted(snapshot.contentCount)) {
      reportedVideos += snapshot.contentCount.value;
      reportingChannels += 1;
    }
  }

  const channelsByContent = new Map();
  const contentObjectIds = new Map();
  for (const link of links) {
    const key = String(link.contentId);
    if (!channelsByContent.has(key)) channelsByContent.set(key, new Set());
    channelsByContent.get(key).add(String(link.accountId));
    contentObjectIds.set(key, link.contentId);
  }
  const videos = await mapInChunks([...contentObjectIds.values()], (ids) => Content.find({
    _id: { $in: ids },
    platform: 'youtube',
    lastObservedAt: { $gt: cutoff, $lte: now },
    $or: [{ publishedAt: null }, { publishedAt: { $lte: now } }],
  }).select('publishedAt').lean().maxTimeMS(QUERY_MS));
  const publishedAt = new Map(videos.map((row) => [String(row._id), row.publishedAt]));
  const snapshots = await mapInChunks(videos.map((row) => row._id), (ids) => ContentSnapshot.aggregate([
    { $match: { contentId: { $in: ids }, observedAt: { $gt: cutoff, $lte: now } } },
    { $sort: { contentId: 1, observedAt: -1, _id: -1 } },
    { $group: { _id: '$contentId', observedAt: { $first: '$observedAt' }, viewCount: { $first: '$viewCount' } } },
  ]).option({ allowDiskUse: true, maxTimeMS: QUERY_MS }));

  let collectedVideos = 0;
  let videosWithViews = 0;
  let sampleLatest = null;
  let latestPublishedAt = null;
  const channelHasViews = new Map();
  for (const snapshot of snapshots) {
    const hasViews = counted(snapshot.viewCount);
    collectedVideos += 1;
    if (hasViews) videosWithViews += 1;
    sampleLatest = later(sampleLatest, snapshot.observedAt);
    latestPublishedAt = later(latestPublishedAt, publishedAt.get(String(snapshot._id)));
    for (const channel of channelsByContent.get(String(snapshot._id)) || []) {
      channelHasViews.set(channel, Boolean(channelHasViews.get(channel)) || hasViews);
    }
  }

  const latestObservedAt = [accountLatest, sampleLatest].filter(Boolean).sort((a, b) => b - a)[0] || null;
  return {
    ok: true,
    contractVersion: 1,
    youtubeOverview: {
      connectedChannels: channels.length,
      verifiedChannels: channels.filter((account) => account.identityStatus === 'verified').length,
      reportedVideos: reportingChannels ? reportedVideos : null,
      reportingChannels,
      collectedVideos,
      videosWithViews,
      channelsWithSamples: channelHasViews.size,
      channelsWithViews: [...channelHasViews.values()].filter(Boolean).length,
      latestObservedAt,
      latestPublishedAt: latestPublishedAt || null,
    },
    youtubePolicy: publicPolicy(),
  };
}

module.exports = { readYouTubeOverview };
