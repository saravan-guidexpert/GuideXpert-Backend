'use strict';

const COMPARISON_CONTRACT_VERSION = 'ugc-comparison-1';
const MAX_SUBJECTS = 5;
const MIN_SUBJECTS = 2;
const COMPARABILITY = ['comparable', 'limited_comparability', 'incompatible_metric', 'insufficient_data', 'unsupported', 'missing'];

const DEFINITIONS = {
  followers: { label: 'Followers', formula: 'latest provider-reported follower count', denominator: 'none', unit: 'followers' },
  following: { label: 'Following', formula: 'latest provider-reported following count', denominator: 'none', unit: 'accounts' },
  subscribers: { label: 'Subscribers', formula: 'latest provider-reported subscriber count', denominator: 'none', unit: 'subscribers' },
  providerContentCount: { label: 'Provider-reported content count', formula: 'latest provider-reported lifetime content count', denominator: 'none', unit: 'items' },
  lifetimeViews: { label: 'Lifetime channel views', formula: 'latest provider-reported lifetime view count', denominator: 'none', unit: 'views' },
  followerGrowthAbsolute: { label: 'Follower change', formula: 'latest follower observation minus earliest', denominator: 'none', unit: 'followers' },
  followerGrowthPercentage: { label: 'Follower change percentage', formula: 'absolute follower change / absolute baseline', denominator: 'earliest_followers', unit: 'percent' },
  subscriberGrowthAbsolute: { label: 'Subscriber change', formula: 'latest subscriber observation minus earliest', denominator: 'none', unit: 'subscribers' },
  subscriberGrowthPercentage: { label: 'Subscriber change percentage', formula: 'absolute subscriber change / absolute baseline', denominator: 'earliest_subscribers', unit: 'percent' },
  collectedCount: { label: 'Collected content count', formula: 'count of collected content in the selected sample', denominator: 'none', unit: 'items' },
  ownedCount: { label: 'Owned content count', formula: 'collected content with an owned association', denominator: 'none', unit: 'items' },
  collaboratorCount: { label: 'Collaborator-associated content count', formula: 'collected content that is not owned', denominator: 'none', unit: 'items' },
  likesTotal: { label: 'Total observed likes', formula: 'sum of usable like observations', denominator: 'content_items', unit: 'likes' },
  likesAverage: { label: 'Average observed likes', formula: 'mean of usable like observations', denominator: 'content_items', unit: 'likes' },
  likesMedian: { label: 'Median observed likes', formula: 'median of usable like observations', denominator: 'content_items', unit: 'likes' },
  commentsTotal: { label: 'Total observed comments', formula: 'sum of usable comment observations', denominator: 'content_items', unit: 'comments' },
  commentsAverage: { label: 'Average observed comments', formula: 'mean of usable comment observations', denominator: 'content_items', unit: 'comments' },
  commentsMedian: { label: 'Median observed comments', formula: 'median of usable comment observations', denominator: 'content_items', unit: 'comments' },
  viewsTotal: { label: 'Total observed views', formula: 'sum of usable view observations', denominator: 'content_items', unit: 'views' },
  viewsAverage: { label: 'Average observed views', formula: 'mean of usable view observations', denominator: 'content_items', unit: 'views' },
  viewsMedian: { label: 'Median observed views', formula: 'median of usable view observations', denominator: 'content_items', unit: 'views' },
  followerMeanEngagement: { label: 'Mean follower-based engagement', formula: '(likes + comments) / followers × 100', denominator: 'followers', unit: 'percent' },
  followerAggregateEngagement: { label: 'Cumulative follower interaction ratio', formula: 'sum(likes + comments) / followers × 100', denominator: 'followers', unit: 'percent' },
  viewMeanEngagement: { label: 'Mean view-based engagement', formula: 'mean of (likes + comments) / views × 100', denominator: 'views', unit: 'percent' },
  viewAggregateEngagement: { label: 'Aggregate view-based engagement', formula: 'sum(likes + comments) / sum(views) × 100', denominator: 'views', unit: 'percent' },
  subscriberMeanEngagement: { label: 'Mean subscriber-based interaction', formula: '(likes + comments) / subscribers × 100', denominator: 'subscribers', unit: 'percent' },
  subscriberAggregateEngagement: { label: 'Aggregate subscriber-based interaction', formula: 'sum(likes + comments) / subscribers × 100', denominator: 'subscribers', unit: 'percent' },
  postsInRange: { label: 'Collected publications in range', formula: 'count of collected items with a publication timestamp', denominator: 'none', unit: 'items' },
  postsPerDay: { label: 'Observed posting frequency', formula: 'dated items / observation span in days', denominator: 'observation_span', unit: 'posts_per_day' },
  averageIntervalMs: { label: 'Average interval between observed publications', formula: 'mean gap between consecutive publication timestamps', denominator: 'publication_gaps', unit: 'milliseconds' },
};

const METRICS = {
  followers: { platforms: ['instagram'], overlap: false, crossPlatform: 'unsupported' },
  following: { platforms: ['instagram'], overlap: false, crossPlatform: 'unsupported' },
  subscribers: { platforms: ['youtube'], overlap: false, crossPlatform: 'unsupported' },
  providerContentCount: { platforms: ['instagram', 'youtube'], overlap: false, crossPlatform: 'limited' },
  lifetimeViews: { platforms: ['youtube'], overlap: false, crossPlatform: 'unsupported' },
  followerGrowthAbsolute: { platforms: ['instagram'], overlap: false, crossPlatform: 'unsupported', growth: true },
  followerGrowthPercentage: { platforms: ['instagram'], overlap: false, crossPlatform: 'unsupported', growth: true },
  subscriberGrowthAbsolute: { platforms: ['youtube'], overlap: false, crossPlatform: 'unsupported', growth: true },
  subscriberGrowthPercentage: { platforms: ['youtube'], overlap: false, crossPlatform: 'unsupported', growth: true },
  collectedCount: { platforms: ['instagram', 'youtube'], overlap: true, crossPlatform: 'limited' },
  ownedCount: { platforms: ['instagram', 'youtube'], overlap: true, crossPlatform: 'limited' },
  collaboratorCount: { platforms: ['instagram', 'youtube'], overlap: true, crossPlatform: 'limited' },
  likesTotal: { platforms: ['instagram', 'youtube'], overlap: true, crossPlatform: 'limited' },
  likesAverage: { platforms: ['instagram', 'youtube'], overlap: true, crossPlatform: 'limited' },
  likesMedian: { platforms: ['instagram', 'youtube'], overlap: true, crossPlatform: 'limited' },
  commentsTotal: { platforms: ['instagram', 'youtube'], overlap: true, crossPlatform: 'limited' },
  commentsAverage: { platforms: ['instagram', 'youtube'], overlap: true, crossPlatform: 'limited' },
  commentsMedian: { platforms: ['instagram', 'youtube'], overlap: true, crossPlatform: 'limited' },
  viewsTotal: { platforms: ['instagram', 'youtube'], overlap: true, crossPlatform: 'limited' },
  viewsAverage: { platforms: ['instagram', 'youtube'], overlap: true, crossPlatform: 'limited' },
  viewsMedian: { platforms: ['instagram', 'youtube'], overlap: true, crossPlatform: 'limited' },
  followerMeanEngagement: { platforms: ['instagram'], overlap: true, crossPlatform: 'unsupported' },
  followerAggregateEngagement: { platforms: ['instagram'], overlap: true, crossPlatform: 'unsupported' },
  viewMeanEngagement: { platforms: ['instagram', 'youtube'], overlap: true, crossPlatform: 'limited' },
  viewAggregateEngagement: { platforms: ['instagram', 'youtube'], overlap: true, crossPlatform: 'limited' },
  subscriberMeanEngagement: { platforms: ['youtube'], overlap: true, crossPlatform: 'unsupported' },
  subscriberAggregateEngagement: { platforms: ['youtube'], overlap: true, crossPlatform: 'unsupported' },
  postsInRange: { platforms: ['instagram', 'youtube'], overlap: true, crossPlatform: 'limited', schedule: true },
  postsPerDay: { platforms: ['instagram', 'youtube'], overlap: true, crossPlatform: 'limited', schedule: true },
  averageIntervalMs: { platforms: ['instagram', 'youtube'], overlap: true, crossPlatform: 'limited', schedule: true },
};

function difference(left, right) {
  if (!Number.isFinite(left) || !Number.isFinite(right)) {
    return { absolute: null, relative: null, relativeStatus: 'insufficient_data' };
  }
  const absolute = right - left;
  if (left === 0) return { absolute, relative: null, relativeStatus: 'zero_base' };
  return { absolute, relative: (absolute / Math.abs(left)) * 100, relativeStatus: 'present' };
}

function periodsOverlap(left, right) {
  if (!left || !right || !left.from || !left.to || !right.from || !right.to) return false;
  return new Date(left.from) <= new Date(right.to) && new Date(right.from) <= new Date(left.to);
}

module.exports = {
  COMPARABILITY,
  COMPARISON_CONTRACT_VERSION,
  DEFINITIONS,
  MAX_SUBJECTS,
  METRICS,
  MIN_SUBJECTS,
  difference,
  periodsOverlap,
};
