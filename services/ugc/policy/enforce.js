'use strict';

const { publicPolicy } = require('./capabilities');

function withheld(reason = 'derived_analytics_approval_pending') {
  return {
    status: 'withheld',
    reason,
    value: null,
    source: 'independently_calculated',
  };
}

function withheldEngagement() {
  return {
    status: 'withheld',
    reason: 'derived_analytics_approval_pending',
    meanOfIndividualRates: { status: 'withheld', value: null },
    aggregateRatio: { status: 'withheld', value: null, numerator: null, denominator: null },
  };
}

function withheldSummary() {
  return {
    status: 'withheld',
    reason: 'derived_analytics_approval_pending',
    sum: null,
    average: null,
    median: null,
    contributingCount: 0,
  };
}

function restrictYouTubeReport(report, capabilities) {
  const policy = {
    ...publicPolicy(capabilities),
    derivedAnalytics: capabilities && capabilities.derivedAnalytics ? 'approved' : 'approval_pending',
    extendedRetention: capabilities && capabilities.extendedRetention ? 'approved' : 'approval_pending',
  };
  if (!report || !report.accountOverview || report.accountOverview.account.platform !== 'youtube') {
    return report;
  }
  if (capabilities && capabilities.derivedAnalytics) {
    return { ...report, policy };
  }
  return {
    ...report,
    policy,
    performance: {
      ...report.performance,
      likes: withheldSummary(),
      comments: withheldSummary(),
      views: withheldSummary(),
      durationSeconds: { status: 'withheld', average: null, reason: 'derived_analytics_approval_pending' },
      topPerforming: { status: 'withheld', reason: 'derived_analytics_approval_pending', items: [] },
    },
    engagement: {
      ...report.engagement,
      viewBased: withheldEngagement(),
      subscriberBased: withheldEngagement(),
      denominatorAlignment: { aligned: null, status: 'withheld' },
    },
    growth: {
      status: 'withheld',
      reason: 'derived_analytics_approval_pending',
      account: {
        followers: { status: 'withheld', series: [] },
        subscribers: { status: 'withheld', series: [] },
      },
      content: { status: 'withheld', items: [] },
    },
    posting: {
      status: 'withheld',
      reason: 'derived_analytics_approval_pending',
      label: 'withheld',
      latestPublishedAt: report.posting ? report.posting.latestPublishedAt : null,
      weekdayDistribution: [],
      hourDistribution: [],
    },
    formats: {
      ...report.formats,
      items: (report.formats && report.formats.items ? report.formats.items : []).map((item) => ({
        ...item,
        percentage: null,
        likes: { status: 'withheld', average: null },
        views: { status: 'withheld', average: null },
      })),
    },
  };
}

function restrictYouTubeIdentity(report) {
  if (!report || !report.accountOverview || report.accountOverview.account.platform !== 'youtube') return report;
  const reported = report.accountOverview.providerReported;
  const dated = reported && reported.observedAt;
  if (dated) return report;
  const missing = { availability: 'missing', value: null };
  return {
    ...report,
    accountOverview: {
      ...report.accountOverview,
      account: {
        ...report.accountOverview.account,
        platformAccountId: null,
        profileUrl: null,
        providerIdentity: 'withheld_expired_or_undated',
      },
      profile: {
        displayName: missing,
        handle: missing,
        biography: missing,
        description: missing,
      },
    },
  };
}

function restrictLibraryItem(card) {
  if (!card || !card.account || card.account.platform !== 'youtube' || !card.engagement) return card;
  return {
    ...card,
    engagement: {
      followerBased: card.engagement.followerBased,
      viewBased: withheldEngagement(),
      subscriberBased: withheldEngagement(),
    },
  };
}

module.exports = {
  restrictLibraryItem,
  restrictYouTubeIdentity,
  restrictYouTubeReport,
  withheld,
};
