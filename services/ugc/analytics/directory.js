'use strict';

const UgcCreator = require('../../../models/UgcCreator');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcContentAssociation = require('../../../models/UgcContentAssociation');
const UgcAccountMetricSnapshot = require('../../../models/UgcAccountMetricSnapshot');
const UgcContentMetricSnapshot = require('../../../models/UgcContentMetricSnapshot');
const UgcSyncPolicy = require('../../../models/UgcSyncPolicy');
const creators = require('../creatorService');
const { usable } = require('./metrics');
const { readCreatorAnalytics } = require('./index');
const { publicPolicy, resolveCapabilities } = require('../policy/capabilities');
const { isExpired } = require('../policy/retention');

const ACCOUNT_CAP = 500;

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

async function accessibleAccounts() {
  const accounts = await UgcCreatorAccount.find({ status: 'active' }).select('_id creatorId platform identityStatus platformAccountId').limit(ACCOUNT_CAP + 1).lean();
  const truncated = accounts.length > ACCOUNT_CAP;
  const page = accounts.slice(0, ACCOUNT_CAP);
  const creatorIds = [...new Set(page.map((account) => String(account.creatorId)))];
  const activeCreators = creatorIds.length
    ? await UgcCreator.find({ _id: { $in: creatorIds }, status: 'active' }).select('_id').lean()
    : [];
  const activeCreatorIds = new Set(activeCreators.map((creator) => String(creator._id)));
  return {
    truncated,
    accounts: page.filter((account) => activeCreatorIds.has(String(account.creatorId))),
  };
}

async function readAnalyticsOverview(input) {
  const [activeCreators, scope] = await Promise.all([
    UgcCreator.countDocuments({ status: 'active' }),
    accessibleAccounts(),
  ]);
  const accounts = scope.accounts;
  const igAccounts = accounts.filter((account) => account.platform === 'instagram');
  const ytAccounts = accounts.filter((account) => account.platform === 'youtube');
  const instagramAccounts = igAccounts.length;
  const youtubeAccounts = ytAccounts.length;
  const totalRegisteredAccounts = instagramAccounts + youtubeAccounts;
  const verifiedAccounts = accounts.filter((account) => account.identityStatus === 'verified').length;
  const pendingVerificationAccounts = accounts.filter((account) => account.identityStatus === 'pending_verification').length;
  const accountIds = accounts.map((account) => account._id);
  const igAccountIds = igAccounts.map((account) => account._id);
  const ytAccountIds = ytAccounts.map((account) => account._id);
  const eligibleIgAccounts = igAccounts.filter((account) => account.identityStatus === 'verified' && Boolean(account.platformAccountId));
  const eligibleIgIds = eligibleIgAccounts.map((account) => account._id);
  const [collectedRows, igCollectedRows, ytCollectedRows, syncPolicies, latestAccount, latestContent, providerRows] = await Promise.all([
    accountIds.length ? UgcContentAssociation.aggregate([
      { $match: { accountId: { $in: accountIds } } },
      { $group: { _id: '$contentId' } },
      { $count: 'count' },
    ]) : [],
    igAccountIds.length ? UgcContentAssociation.aggregate([
      { $match: { accountId: { $in: igAccountIds } } },
      { $group: { _id: '$contentId' } },
      { $count: 'count' },
    ]) : [],
    ytAccountIds.length ? UgcContentAssociation.aggregate([
      { $match: { accountId: { $in: ytAccountIds } } },
      { $group: { _id: '$contentId' } },
      { $count: 'count' },
    ]) : [],
    eligibleIgIds.length ? UgcSyncPolicy.find({ accountId: { $in: eligibleIgIds }, platform: 'instagram' }).select('accountId enabled paused').lean() : [],
    accountIds.length ? UgcAccountMetricSnapshot.find({ accountId: { $in: accountIds } }).sort({ observedAt: -1 }).limit(1).select('observedAt').lean() : [],
    accountIds.length ? UgcContentMetricSnapshot.find({ accountId: { $in: accountIds } }).sort({ observedAt: -1 }).limit(1).select('observedAt').lean() : [],
    accountIds.length ? UgcAccountMetricSnapshot.aggregate([
      { $match: { accountId: { $in: accountIds } } },
      { $sort: { accountId: 1, observedAt: -1, _id: -1 } },
      { $group: { _id: '$accountId', contentCount: { $first: '$contentCount' }, observedAt: { $first: '$observedAt' } } },
    ]) : [],
  ]);
  const policyByAccount = new Map(syncPolicies.map((policy) => [String(policy.accountId), policy]));
  let trackingEnabled = 0;
  let trackingPaused = 0;
  let trackingDisabled = 0;
  for (const account of eligibleIgAccounts) {
    const policy = policyByAccount.get(String(account._id));
    if (policy && policy.paused === true) trackingPaused += 1;
    else if (policy && policy.enabled === true) trackingEnabled += 1;
    else trackingDisabled += 1;
  }
  const now = input && input.now ? input.now() : new Date();
  const capabilities = input && input.operational === true ? resolveCapabilities({ approval: input.approval }) : null;
  const platformById = new Map(accounts.map((account) => [String(account._id), account.platform]));
  let providerReported = 0;
  let providerAccounts = 0;
  let latestProviderAt = null;
  for (const row of providerRows) {
    const platform = platformById.get(String(row._id));
    if (capabilities && platform === 'youtube' && isExpired(row.observedAt, now, 'statistic', capabilities)) continue;
    const number = usable(row.contentCount);
    if (!number) continue;
    providerReported += number.value;
    providerAccounts += 1;
    if (!latestProviderAt || new Date(row.observedAt) > latestProviderAt) latestProviderAt = new Date(row.observedAt);
  }
  const collectedContent = collectedRows[0] ? collectedRows[0].count : 0;
  const collectedInstagram = igCollectedRows[0] ? igCollectedRows[0].count : 0;
  const collectedYouTube = ytCollectedRows[0] ? ytCollectedRows[0].count : 0;
  const observationTimes = [latestAccount[0] && latestAccount[0].observedAt, latestContent[0] && latestContent[0].observedAt]
    .filter(Boolean)
    .map((value) => new Date(value));
  const latestObservedAt = observationTimes.length ? new Date(Math.max(...observationTimes.map((date) => date.getTime()))) : null;
  return {
    ok: true,
    contractVersion: 1,
    overview: {
      activeCreators,
      totalRegisteredAccounts,
      instagramAccounts,
      youtubeAccounts,
      verifiedAccounts,
      pendingVerificationAccounts,
      collectedContent,
      collectedByPlatform: {
        instagram: collectedInstagram,
        youtube: collectedYouTube,
      },
      automaticTracking: {
        enabled: trackingEnabled,
        paused: trackingPaused,
        disabled: trackingDisabled,
        eligible: eligibleIgAccounts.length,
      },
      providerReportedContent: providerAccounts > 0 ? providerReported : null,
      providerReportedAccounts: providerAccounts,
      latestObservedAt: iso(latestObservedAt),
      coverage: {
        status: providerAccounts > 0 ? 'present' : 'insufficient_data',
        collectedContent,
        providerReportedContent: providerAccounts > 0 ? providerReported : null,
        complete: providerAccounts > 0 && !scope.truncated && collectedContent >= providerReported,
        truncated: scope.truncated,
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
