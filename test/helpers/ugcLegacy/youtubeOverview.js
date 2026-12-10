'use strict';

// FROZEN COPY of services/ugc/analytics/youtubeOverview.js at main eac27be (before the performance work), kept as a test
// oracle: the optimized code must return exactly what this returns. Only the require paths differ. Do not edit.

const Account = require('../../../models/UgcCreatorAccount');
const Creator = require('../../../models/UgcCreator');
const Association = require('../../../models/UgcContentAssociation');
const Content = require('../../../models/UgcContent');
const AccountSnapshot = require('../../../models/UgcAccountMetricSnapshot');
const ContentSnapshot = require('../../../models/UgcContentMetricSnapshot');
const { publicPolicy } = require('../../../services/ugc/policy/capabilities');
const { STANDARD_RETENTION_DAYS, addCalendarDays } = require('../../../services/ugc/policy/retention');

function lookup(model, localField, foreignField, as, pipeline) {
  return { $lookup: { from: model.collection.name, localField, foreignField, as, pipeline } };
}

const numericMetric = (field) => ({
  $and: [{ $in: ['$' + field + '.availability', ['present', 'zero']] }, { $isNumber: '$' + field + '.value' }],
});

function snapshotLookup(model, localField, foreignField, cutoff, now, fields, match = {}) {
  return lookup(model, localField, foreignField, 'snapshot', [
    { $match: { observedAt: { $gt: cutoff, $lte: now }, ...match } },
    { $sort: { observedAt: -1, _id: -1 } },
    { $limit: 1 },
    { $project: { observedAt: 1, ...fields } },
  ]);
}

async function readYouTubeOverview({ now = new Date() } = {}) {
  const cutoff = addCalendarDays(now, -STANDARD_RETENTION_DAYS);
  const options = { maxTimeMS: 10000, allowDiskUse: true };
  const [accountRows, sampleRows] = await Promise.all([
    Account.aggregate([
      { $match: { status: 'active', platform: 'youtube', deletionStatus: null } },
      lookup(Creator, 'creatorId', '_id', 'creator', [{ $match: { status: 'active' } }, { $project: { _id: 1 } }]),
      { $match: { 'creator.0': { $exists: true } } },
      snapshotLookup(AccountSnapshot, '_id', 'accountId', cutoff, now, { contentCount: 1 }, { platform: 'youtube' }),
      { $unwind: { path: '$snapshot', preserveNullAndEmptyArrays: true } },
      { $set: { hasReported: numericMetric('snapshot.contentCount') } },
      { $group: {
        _id: null,
        connectedChannels: { $sum: 1 },
        verifiedChannels: { $sum: { $cond: [{ $eq: ['$identityStatus', 'verified'] }, 1, 0] } },
        reportedVideos: { $sum: { $cond: ['$hasReported', '$snapshot.contentCount.value', 0] } },
        reportingChannels: { $sum: { $cond: ['$hasReported', 1, 0] } },
        latestObservedAt: { $max: '$snapshot.observedAt' },
      } },
    ]).option(options),
    Association.aggregate([
      { $match: { platform: 'youtube' } },
      lookup(Account, 'accountId', '_id', 'account', [{ $match: { platform: 'youtube', status: 'active', deletionStatus: null } }, { $project: { creatorId: 1 } }]),
      { $unwind: '$account' },
      lookup(Creator, 'account.creatorId', '_id', 'creator', [{ $match: { status: 'active' } }, { $project: { _id: 1 } }]),
      { $match: { 'creator.0': { $exists: true } } },
      { $group: { _id: '$contentId', channels: { $addToSet: '$accountId' } } },
      lookup(Content, '_id', '_id', 'content', [{ $match: {
        platform: 'youtube', lastObservedAt: { $gt: cutoff, $lte: now },
        $or: [{ publishedAt: null }, { publishedAt: { $lte: now } }],
      } }, { $project: { publishedAt: 1 } }]),
      { $unwind: '$content' },
      snapshotLookup(ContentSnapshot, '_id', 'contentId', cutoff, now, { viewCount: 1 }),
      { $unwind: '$snapshot' },
      { $set: { hasViews: numericMetric('snapshot.viewCount') } },
      { $facet: {
        counts: [{ $group: {
          _id: null, collectedVideos: { $sum: 1 }, videosWithViews: { $sum: { $cond: ['$hasViews', 1, 0] } },
          latestObservedAt: { $max: '$snapshot.observedAt' }, latestPublishedAt: { $max: '$content.publishedAt' },
        } }],
        channels: [
          { $unwind: '$channels' },
          { $group: { _id: '$channels', hasViews: { $max: { $cond: ['$hasViews', 1, 0] } } } },
          { $group: { _id: null, channelsWithSamples: { $sum: 1 }, channelsWithViews: { $sum: '$hasViews' } } },
        ],
      } },
    ]).option(options),
  ]);
  const accounts = accountRows[0] || {};
  const sample = sampleRows[0]?.counts[0] || {};
  const coverage = sampleRows[0]?.channels[0] || {};
  const latestObservedAt = [accounts.latestObservedAt, sample.latestObservedAt].filter(Boolean).sort((a, b) => b - a)[0] || null;
  return {
    ok: true,
    contractVersion: 1,
    youtubeOverview: {
      connectedChannels: accounts.connectedChannels || 0,
      verifiedChannels: accounts.verifiedChannels || 0,
      reportedVideos: accounts.reportingChannels ? accounts.reportedVideos : null,
      reportingChannels: accounts.reportingChannels || 0,
      collectedVideos: sample.collectedVideos || 0,
      videosWithViews: sample.videosWithViews || 0,
      channelsWithSamples: coverage.channelsWithSamples || 0,
      channelsWithViews: coverage.channelsWithViews || 0,
      latestObservedAt,
      latestPublishedAt: sample.latestPublishedAt || null,
    },
    youtubePolicy: publicPolicy(),
  };
}

module.exports = { readYouTubeOverview };
