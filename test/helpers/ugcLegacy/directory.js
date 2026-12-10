'use strict';

// FROZEN COPY of services/ugc/analytics/directory.js at main eac27be (before the performance work), kept as a test
// oracle: the optimized code must return exactly what this returns. Only the require paths differ. Do not edit.

const UgcCreator = require('../../../models/UgcCreator');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcContentAssociation = require('../../../models/UgcContentAssociation');
const UgcAccountMetricSnapshot = require('../../../models/UgcAccountMetricSnapshot');
const UgcContentMetricSnapshot = require('../../../models/UgcContentMetricSnapshot');
const UgcSyncPolicy = require('../../../models/UgcSyncPolicy');
const creators = require('../../../services/ugc/creatorService');
const { usable } = require('../../../services/ugc/analytics/metrics');
const { readCreatorAnalytics } = require('../../../services/ugc/analytics/index');
const { publicPolicy, resolveCapabilities } = require('../../../services/ugc/policy/capabilities');
const { isExpired } = require('../../../services/ugc/policy/retention');

const ACCOUNT_COLLECTION_FALLBACK = 'ugc_creator_accounts';

function iso(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function directoryAccount(report) {
  const overview = report.accountOverview;
  const platform = overview.account.platform;
  const engagement = platform === 'instagram' ? report.engagement.followerBased : report.engagement.viewBased;
  const mean = engagement && engagement.meanOfIndividualRates;
  return {
    accountId: overview.account.id,
    platform,
    identityStatus: overview.account.identityStatus,
    profileUrl: overview.account.profileUrl,
    handle: overview.profile.handle,
    displayName: overview.profile.displayName,
    followers: overview.providerReported.followers,
    subscribers: overview.providerReported.subscribers,
    collected: overview.collected.tracked,
    owned: overview.collected.owned,
    collaboratorAssociated: overview.collected.collaboratorAssociated,
    providerReportedContentCount: overview.providerReported.contentCount,
    averageEngagement: {
      status: engagement && engagement.status === 'withheld' ? 'withheld' : (engagement ? engagement.status : 'insufficient_data'),
      kind: platform === 'instagram' ? 'follower_based' : 'view_based',
      label: platform === 'instagram' ? 'Mean of item follower-based rates' : 'Mean of item view-based rates',
      value: mean ? mean.value : null,
      contributingCount: mean ? mean.contributingCount : 0,
      definition: 'mean_of_individual_rates averages each item rate and gives every item equal weight. It is not the cumulative interaction ratio.',
    },
    lastObservedAt: overview.observation.latestObservedAt,
    partialCollection: report.dataQuality.partialCollection,
    truncated: report.dataQuality.truncated,
  };
}

async function readAccountAndTrackingStats() {
  const creatorCollection = UgcCreator.collection.collectionName;
  const policyCollection = UgcSyncPolicy.collection.collectionName;
  const rows = await UgcCreatorAccount.aggregate([
    { $match: { status: 'active', deletionStatus: null } },
    {
      $lookup: {
        from: creatorCollection,
        localField: 'creatorId',
        foreignField: '_id',
        as: 'creator',
        pipeline: [{ $match: { status: 'active' } }, { $project: { _id: 1 } }],
      },
    },
    { $match: { 'creator.0': { $exists: true } } },
    {
      $lookup: {
        from: policyCollection,
        localField: '_id',
        foreignField: 'accountId',
        as: 'policy',
        pipeline: [{ $match: { platform: 'instagram' } }, { $project: { enabled: 1, paused: 1 } }],
      },
    },
    { $unwind: { path: '$policy', preserveNullAndEmptyArrays: true } },
    {
      $addFields: {
        isIgEligible: {
          $and: [
            { $eq: ['$platform', 'instagram'] },
            { $eq: ['$identityStatus', 'verified'] },
            { $ne: [{ $ifNull: ['$platformAccountId', ''] }, ''] },
          ],
        },
      },
    },
    {
      $group: {
        _id: null,
        totalRegisteredAccounts: { $sum: 1 },
        instagramAccounts: { $sum: { $cond: [{ $eq: ['$platform', 'instagram'] }, 1, 0] } },
        youtubeAccounts: { $sum: { $cond: [{ $eq: ['$platform', 'youtube'] }, 1, 0] } },
        verifiedAccounts: { $sum: { $cond: [{ $eq: ['$identityStatus', 'verified'] }, 1, 0] } },
        pendingVerificationAccounts: { $sum: { $cond: [{ $eq: ['$identityStatus', 'pending_verification'] }, 1, 0] } },
        trackingEligible: { $sum: { $cond: ['$isIgEligible', 1, 0] } },
        trackingPaused: { $sum: { $cond: [{ $and: ['$isIgEligible', { $eq: ['$policy.paused', true] }] }, 1, 0] } },
        trackingEnabled: {
          $sum: {
            $cond: [
              { $and: ['$isIgEligible', { $ne: ['$policy.paused', true] }, { $eq: ['$policy.enabled', true] }] },
              1,
              0,
            ],
          },
        },
      },
    },
  ]).option({ allowDiskUse: true, maxTimeMS: 10000 });
  const stats = rows[0] || {};
  const trackingEligible = stats.trackingEligible || 0;
  const trackingPaused = stats.trackingPaused || 0;
  const trackingEnabled = stats.trackingEnabled || 0;
  return {
    totalRegisteredAccounts: stats.totalRegisteredAccounts || 0,
    instagramAccounts: stats.instagramAccounts || 0,
    youtubeAccounts: stats.youtubeAccounts || 0,
    verifiedAccounts: stats.verifiedAccounts || 0,
    pendingVerificationAccounts: stats.pendingVerificationAccounts || 0,
    trackingEligible,
    trackingPaused,
    trackingEnabled,
    trackingDisabled: Math.max(0, trackingEligible - trackingPaused - trackingEnabled),
  };
}

async function readCollectedContentStats() {
  const creatorCollection = UgcCreator.collection.collectionName;
  const accountCollection = UgcCreatorAccount.collection.collectionName || ACCOUNT_COLLECTION_FALLBACK;
  const rows = await UgcContentAssociation.aggregate([
    {
      $lookup: {
        from: accountCollection,
        localField: 'accountId',
        foreignField: '_id',
        as: 'acct',
        pipeline: [{ $match: { status: 'active', deletionStatus: null } }, { $project: { creatorId: 1, platform: 1 } }],
      },
    },
    { $unwind: '$acct' },
    {
      $lookup: {
        from: creatorCollection,
        localField: 'acct.creatorId',
        foreignField: '_id',
        as: 'creator',
        pipeline: [{ $match: { status: 'active' } }, { $project: { _id: 1 } }],
      },
    },
    { $match: { 'creator.0': { $exists: true } } },
    {
      $facet: {
        total: [{ $group: { _id: '$contentId' } }, { $count: 'count' }],
        byPlatform: [
          { $group: { _id: { platform: '$acct.platform', contentId: '$contentId' } } },
          { $group: { _id: '$_id.platform', count: { $sum: 1 } } },
        ],
      },
    },
  ]).option({ allowDiskUse: true, maxTimeMS: 10000 });
  const facet = rows[0] || {};
  const byPlat = new Map((facet.byPlatform || []).map((item) => [item._id, item.count]));
  return {
    collectedContent: facet.total && facet.total[0] ? facet.total[0].count : 0,
    collectedInstagram: byPlat.get('instagram') || 0,
    collectedYouTube: byPlat.get('youtube') || 0,
  };
}

async function readLatestSnapshotTime(Model) {
  const creatorCollection = UgcCreator.collection.collectionName;
  const accountCollection = UgcCreatorAccount.collection.collectionName || ACCOUNT_COLLECTION_FALLBACK;
  const rows = await Model.aggregate([
    { $sort: { observedAt: -1 } },
    {
      $lookup: {
        from: accountCollection,
        localField: 'accountId',
        foreignField: '_id',
        as: 'acct',
        pipeline: [{ $match: { status: 'active', deletionStatus: null } }, { $project: { creatorId: 1 } }],
      },
    },
    { $unwind: '$acct' },
    {
      $lookup: {
        from: creatorCollection,
        localField: 'acct.creatorId',
        foreignField: '_id',
        as: 'creator',
        pipeline: [{ $match: { status: 'active' } }, { $project: { _id: 1 } }],
      },
    },
    { $match: { 'creator.0': { $exists: true } } },
    { $limit: 1 },
    { $project: { observedAt: 1 } },
  ]).option({ allowDiskUse: true, maxTimeMS: 10000 });
  return rows[0] ? rows[0].observedAt : null;
}

async function readProviderReportedRows() {
  const creatorCollection = UgcCreator.collection.collectionName;
  const accountCollection = UgcCreatorAccount.collection.collectionName || ACCOUNT_COLLECTION_FALLBACK;
  return UgcAccountMetricSnapshot.aggregate([
    { $sort: { accountId: 1, observedAt: -1, _id: -1 } },
    { $group: { _id: '$accountId', contentCount: { $first: '$contentCount' }, observedAt: { $first: '$observedAt' } } },
    {
      $lookup: {
        from: accountCollection,
        localField: '_id',
        foreignField: '_id',
        as: 'acct',
        pipeline: [{ $match: { status: 'active', deletionStatus: null } }, { $project: { creatorId: 1, platform: 1 } }],
      },
    },
    { $unwind: '$acct' },
    {
      $lookup: {
        from: creatorCollection,
        localField: 'acct.creatorId',
        foreignField: '_id',
        as: 'creator',
        pipeline: [{ $match: { status: 'active' } }, { $project: { _id: 1 } }],
      },
    },
    { $match: { 'creator.0': { $exists: true } } },
    { $project: { _id: 1, platform: '$acct.platform', contentCount: 1, observedAt: 1 } },
  ]).option({ allowDiskUse: true, maxTimeMS: 10000 });
}

async function readAnalyticsOverview(input) {
  const [activeCreators, accountStats, collectedStats, latestAccountAt, latestContentAt, providerRows] = await Promise.all([
    creators.listCreators({ status: 'active', directory: 'true', limit: '1' }).then((result) => result.total),
    readAccountAndTrackingStats(),
    readCollectedContentStats(),
    readLatestSnapshotTime(UgcAccountMetricSnapshot),
    readLatestSnapshotTime(UgcContentMetricSnapshot),
    readProviderReportedRows(),
  ]);
  const now = input && input.now ? input.now() : new Date();
  const capabilities = input && input.operational === true ? resolveCapabilities({ approval: input.approval }) : null;
  let providerReported = 0;
  let providerAccounts = 0;
  let latestProviderAt = null;
  for (const row of providerRows) {
    if (capabilities && row.platform === 'youtube' && isExpired(row.observedAt, now, 'statistic', capabilities)) continue;
    const number = usable(row.contentCount);
    if (!number) continue;
    providerReported += number.value;
    providerAccounts += 1;
    if (!latestProviderAt || new Date(row.observedAt) > latestProviderAt) latestProviderAt = new Date(row.observedAt);
  }
  const { collectedContent, collectedInstagram, collectedYouTube } = collectedStats;
  const observationTimes = [latestAccountAt, latestContentAt]
    .filter(Boolean)
    .map((value) => new Date(value));
  const latestObservedAt = observationTimes.length ? new Date(Math.max(...observationTimes.map((date) => date.getTime()))) : null;
  return {
    ok: true,
    contractVersion: 1,
    overview: {
      activeCreators,
      totalRegisteredAccounts: accountStats.totalRegisteredAccounts,
      instagramAccounts: accountStats.instagramAccounts,
      youtubeAccounts: accountStats.youtubeAccounts,
      verifiedAccounts: accountStats.verifiedAccounts,
      pendingVerificationAccounts: accountStats.pendingVerificationAccounts,
      collectedContent,
      collectedByPlatform: {
        instagram: collectedInstagram,
        youtube: collectedYouTube,
      },
      automaticTracking: {
        enabled: accountStats.trackingEnabled,
        paused: accountStats.trackingPaused,
        disabled: accountStats.trackingDisabled,
        eligible: accountStats.trackingEligible,
      },
      providerReportedContent: providerAccounts > 0 ? providerReported : null,
      providerReportedAccounts: providerAccounts,
      latestObservedAt: iso(latestObservedAt),
      coverage: {
        status: providerAccounts > 0 ? 'present' : 'insufficient_data',
        collectedContent,
        providerReportedContent: providerAccounts > 0 ? providerReported : null,
        complete: providerAccounts > 0 && collectedContent >= providerReported,
        truncated: false,
        note: 'Collected content is the distinct content linked to active accounts. Provider-reported totals are lifetime counts and are not an audience total.',
      },
      audience: {
        followersAndSubscribersCombined: false,
        note: 'Followers and subscribers stay on each platform account.',
      },
      latestProviderObservedAt: iso(latestProviderAt),
    },
    youtubePolicy: input && input.operational === true ? publicPolicy() : undefined,
  };
}

async function readAnalyticsDirectory(input) {
  const listed = await creators.listCreators({
    q: input && input.q ? input.q : undefined,
    status: 'active',
    directory: 'true',
    platform: input && input.platform ? input.platform : undefined,
    page: String((input && input.page) || 1),
    limit: String((input && input.pageSize) || 10),
  });
  const rows = [];
  for (const creator of listed.creators) {
    const report = await readCreatorAnalytics({
      creatorId: creator.id,
      now: input && input.now,
      timezone: input && input.timezone,
      observedAt: input && input.observedAt,
      platform: input && input.platform,
      operational: input && input.operational === true,
      approval: input && input.approval,
    });
    if (!report.ok) continue;
    rows.push({
      creatorId: creator.id,
      displayName: creator.displayName,
      status: creator.status,
      accountCount: report.creatorOverview.accountCount,
      collected: report.creatorOverview.collected,
      truncated: report.creatorOverview.truncated,
      accounts: report.creatorOverview.accounts.map(directoryAccount),
    });
  }
  return {
    ok: true,
    contractVersion: 1,
    page: listed.page,
    pageSize: listed.limit,
    total: listed.total,
    creators: rows,
  };
}

module.exports = {
  readAnalyticsOverview,
  readAnalyticsDirectory,
};
