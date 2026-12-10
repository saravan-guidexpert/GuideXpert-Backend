'use strict';

const UgcCreator = require('../../../models/UgcCreator');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcContentAssociation = require('../../../models/UgcContentAssociation');
const UgcAccountMetricSnapshot = require('../../../models/UgcAccountMetricSnapshot');
const UgcContentMetricSnapshot = require('../../../models/UgcContentMetricSnapshot');
const UgcSyncPolicy = require('../../../models/UgcSyncPolicy');
const creators = require('../creatorService');
const { usable } = require('./metrics');
const { readCreatorDirectoryReports } = require('./index');
const { publicPolicy, resolveCapabilities } = require('../policy/capabilities');
const { isExpired } = require('../policy/retention');

const QUERY_MS = 10000;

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

// The accounts that count on the overview: active, not deleted, and owned by an active creator. There is one row per
// tracked account, so they are resolved once and applied as id lists. Joining every association and snapshot row back
// to its account and creator (the earlier approach) cost two lookups per stored row and grew with the whole library.
async function readEligibleAccounts() {
  const [accounts, creatorRows] = await Promise.all([
    UgcCreatorAccount.find({ status: 'active', deletionStatus: null })
      .select('creatorId platform identityStatus platformAccountId').lean().maxTimeMS(QUERY_MS),
    UgcCreator.find({ status: 'active' }).select('_id').lean().maxTimeMS(QUERY_MS),
  ]);
  const activeCreators = new Set(creatorRows.map((row) => String(row._id)));
  return accounts.filter((account) => activeCreators.has(String(account.creatorId)));
}

function isTrackable(account) {
  return account.platform === 'instagram'
    && account.identityStatus === 'verified'
    && account.platformAccountId != null
    && account.platformAccountId !== '';
}

async function readAccountAndTrackingStats(accounts) {
  const trackable = accounts.filter(isTrackable);
  const policies = trackable.length
    ? await UgcSyncPolicy.find({ accountId: { $in: trackable.map((account) => account._id) }, platform: 'instagram' })
      .select('accountId enabled paused').lean().maxTimeMS(QUERY_MS)
    : [];
  const policyByAccount = new Map(policies.map((policy) => [String(policy.accountId), policy]));
  let trackingPaused = 0;
  let trackingEnabled = 0;
  for (const account of trackable) {
    const policy = policyByAccount.get(String(account._id));
    if (policy && policy.paused === true) trackingPaused += 1;
    else if (policy && policy.enabled === true) trackingEnabled += 1;
  }
  const trackingEligible = trackable.length;
  return {
    totalRegisteredAccounts: accounts.length,
    instagramAccounts: accounts.filter((account) => account.platform === 'instagram').length,
    youtubeAccounts: accounts.filter((account) => account.platform === 'youtube').length,
    verifiedAccounts: accounts.filter((account) => account.identityStatus === 'verified').length,
    pendingVerificationAccounts: accounts.filter((account) => account.identityStatus === 'pending_verification').length,
    trackingEligible,
    trackingPaused,
    trackingEnabled,
    trackingDisabled: Math.max(0, trackingEligible - trackingPaused - trackingEnabled),
  };
}

// Distinct content linked to the given accounts. The unique {accountId, contentId} index covers the scan, so no
// association document is read and nothing is joined.
async function countDistinctContent(accountIds) {
  if (!accountIds.length) return 0;
  const rows = await UgcContentAssociation.aggregate([
    { $match: { accountId: { $in: accountIds } } },
    { $group: { _id: '$contentId' } },
    { $count: 'count' },
  ]).option({ allowDiskUse: true, maxTimeMS: QUERY_MS });
  return rows[0] ? rows[0].count : 0;
}

async function readCollectedContentStats(accounts) {
  const idsOn = (platform) => accounts.filter((account) => account.platform === platform).map((account) => account._id);
  const [collectedContent, collectedInstagram, collectedYouTube] = await Promise.all([
    countDistinctContent(accounts.map((account) => account._id)),
    countDistinctContent(idsOn('instagram')),
    countDistinctContent(idsOn('youtube')),
  ]);
  return { collectedContent, collectedInstagram, collectedYouTube };
}

async function readLatestSnapshotTime(Model, accountIds) {
  if (!accountIds.length) return null;
  const rows = await Model.aggregate([
    { $match: { accountId: { $in: accountIds } } },
    { $group: { _id: null, observedAt: { $max: '$observedAt' } } },
  ]).option({ allowDiskUse: true, maxTimeMS: QUERY_MS });
  return rows[0] ? rows[0].observedAt : null;
}

async function readProviderReportedRows(accounts) {
  if (!accounts.length) return [];
  const platformById = new Map(accounts.map((account) => [String(account._id), account.platform]));
  const rows = await UgcAccountMetricSnapshot.aggregate([
    { $match: { accountId: { $in: accounts.map((account) => account._id) } } },
    { $sort: { accountId: 1, observedAt: -1, _id: -1 } },
    { $group: { _id: '$accountId', contentCount: { $first: '$contentCount' }, observedAt: { $first: '$observedAt' } } },
  ]).option({ allowDiskUse: true, maxTimeMS: QUERY_MS });
  return rows.map((row) => ({
    _id: row._id,
    platform: platformById.get(String(row._id)),
    contentCount: row.contentCount,
    observedAt: row.observedAt,
  }));
}

async function readAnalyticsOverview(input) {
  const [activeCreators, accountStats, collectedStats, latestAccountAt, latestContentAt, providerRows] = await Promise.all([
    creators.listCreators({ status: 'active', directory: 'true', limit: '1' }).then((result) => result.total),
    // The eligible accounts are read once; every figure below is then a direct read of its own collection.
    readEligibleAccounts().then(async (accounts) => {
      const ids = accounts.map((account) => account._id);
      return Promise.all([
        readAccountAndTrackingStats(accounts),
        readCollectedContentStats(accounts),
        readLatestSnapshotTime(UgcAccountMetricSnapshot, ids),
        readLatestSnapshotTime(UgcContentMetricSnapshot, ids),
        readProviderReportedRows(accounts),
      ]);
    }),
  ]).then(([total, [accountStats, collectedStats, latestAccountAt, latestContentAt, providerRows]]) => (
    [total, accountStats, collectedStats, latestAccountAt, latestContentAt, providerRows]
  ));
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
  // One batched read for the whole page. A creator that cannot be read is left out, as before.
  const reports = await readCreatorDirectoryReports(listed.creators, {
    now: input && input.now,
    timezone: input && input.timezone,
    observedAt: input && input.observedAt,
    platform: input && input.platform,
    operational: input && input.operational === true,
    approval: input && input.approval,
  });
  const rows = [];
  for (const creator of listed.creators) {
    const report = reports.get(String(creator.id));
    if (!report) continue;
    rows.push({
      creatorId: creator.id,
      displayName: creator.displayName,
      status: creator.status,
      accountCount: report.accountCount,
      collected: report.collected,
      truncated: report.truncated,
      accounts: report.accounts.map(directoryAccount),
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
  directoryAccount,
};
