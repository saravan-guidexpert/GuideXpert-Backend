'use strict';

const mongoose = require('mongoose');
const UgcCreator = require('../../../models/UgcCreator');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcContent = require('../../../models/UgcContent');
const UgcContentAssociation = require('../../../models/UgcContentAssociation');
const UgcContentMetricSnapshot = require('../../../models/UgcContentMetricSnapshot');
const UgcContentClassification = require('../../../models/UgcContentClassification');
const { readAccountAnalytics, readCreatorAnalytics, MAX_PAGE_SIZE, MAX_SAMPLE } = require('../analytics');
const { readGenreAnalytics, compareGenreCoverage } = require('../classification/analytics');
const {
  COMPARISON_CONTRACT_VERSION,
  DEFINITIONS,
  MAX_SUBJECTS,
  METRICS,
  MIN_SUBJECTS,
  difference,
  periodsOverlap,
} = require('./contract');

function failure(code, message, extra) {
  return { ok: false, code, message, ...extra };
}

function canonicalId(value) {
  if (value instanceof mongoose.Types.ObjectId) return String(value);
  if (typeof value !== 'string' || !mongoose.Types.ObjectId.isValid(value)) return null;
  try {
    return String(new mongoose.Types.ObjectId(value)) === value ? value : null;
  } catch {
    return null;
  }
}

function fieldStatus(metric) {
  if (!metric || metric.availability === 'missing' || metric.availability == null) return { status: 'missing', value: null };
  if (metric.availability === 'unsupported') return { status: 'unsupported', value: null };
  if (metric.availability === 'hidden') return { status: 'missing', value: null, availability: 'hidden' };
  if (metric.availability === 'zero') return { status: 'present', value: 0, availability: 'zero' };
  if (metric.availability === 'present' && Number.isFinite(metric.value)) return { status: 'present', value: metric.value, availability: 'present' };
  return { status: 'missing', value: null };
}

function withContext(metric, account) {
  return {
    ...metric,
    platform: account.platform,
    partialCollection: account.partialCollection,
    truncated: account.truncated,
    coverageRatio: account.coverageRatio,
    historyComplete: account.historyComplete,
    interval: account.interval || null,
    contributingCount: metric.contributingCount == null ? null : metric.contributingCount,
  };
}

function summaryMetric(summary, field, account) {
  if (!summary || summary.contributingCount === 0) {
    return withContext({ status: 'insufficient_data', value: null, contributingCount: 0, coverage: summary ? summary.coverage : null }, account);
  }
  return withContext({
    status: 'present',
    value: summary[field],
    contributingCount: summary.contributingCount,
    coverage: summary.coverage,
  }, account);
}

function engagementValue(block, which, account) {
  if (!block || block.status === 'unsupported') return withContext({ status: 'unsupported', value: null, contributingCount: 0 }, account);
  if (block.status === 'zero_denominator') return withContext({ status: 'insufficient_data', value: null, contributingCount: block.contributingCount || 0, reason: 'zero_denominator' }, account);
  if (block.status !== 'present') return withContext({ status: 'insufficient_data', value: null, contributingCount: block.contributingCount || 0 }, account);
  const source = which === 'mean' ? block.meanOfIndividualRates : block.aggregateRatio;
  if (!source || source.status !== 'present' || !Number.isFinite(source.value)) {
    return withContext({ status: 'insufficient_data', value: null, contributingCount: block.contributingCount || 0 }, account);
  }
  return withContext({ status: 'present', value: source.value, contributingCount: source.contributingCount || block.contributingCount }, account);
}

function growthValue(series, field, account) {
  if (!series || series.status !== 'present') {
    return withContext({ status: 'insufficient_data', value: null, contributingCount: series ? series.observations || 0 : 0 }, { ...account, interval: null });
  }
  const interval = series.from && series.to ? { from: series.from.observedAt, to: series.to.observedAt } : null;
  if (field === 'percentage' && series.percentageStatus !== 'present') {
    return withContext({
      status: series.percentageStatus === 'zero_base' ? 'insufficient_data' : 'insufficient_data',
      value: null,
      contributingCount: series.observations,
      reason: series.percentageStatus,
    }, { ...account, interval });
  }
  return withContext({
    status: 'present',
    value: series[field],
    contributingCount: series.observations,
  }, { ...account, interval });
}

function countValue(value, account, limited) {
  if (!Number.isFinite(value)) return withContext({ status: 'missing', value: null, contributingCount: 0 }, account);
  return withContext({ status: limited ? 'present' : 'present', value, contributingCount: value, sampleLimited: Boolean(limited) }, account);
}

function accountBlock(report) {
  const overview = report.accountOverview;
  const quality = report.dataQuality;
  const posting = report.posting;
  const growth = report.growth.account;
  const account = {
    platform: overview.account.platform,
    partialCollection: Boolean(quality.partialCollection),
    truncated: Boolean(quality.truncated),
    coverageRatio: quality.sampleCoverage ? quality.sampleCoverage.ratio : null,
    historyComplete: Boolean(posting.historyComplete),
  };
  const followerSeries = growth.followers;
  const subscriberSeries = growth.subscribers;
  const metrics = {
    followers: withContext(fieldStatus(overview.providerReported.followers), account),
    following: withContext(fieldStatus(overview.providerReported.following), account),
    subscribers: withContext(fieldStatus(overview.providerReported.subscribers), account),
    providerContentCount: withContext(fieldStatus(overview.providerReported.contentCount), account),
    lifetimeViews: withContext(fieldStatus(overview.providerReported.totalViews), account),
    followerGrowthAbsolute: growthValue(followerSeries, 'absolute', account),
    followerGrowthPercentage: growthValue(followerSeries, 'percentage', account),
    subscriberGrowthAbsolute: growthValue(subscriberSeries, 'absolute', account),
    subscriberGrowthPercentage: growthValue(subscriberSeries, 'percentage', account),
    collectedCount: countValue(overview.collected.tracked, account),
    ownedCount: countValue(overview.collected.owned, account),
    collaboratorCount: countValue(overview.collected.collaboratorAssociated, account),
    likesTotal: summaryMetric(report.performance.likes, 'sum', account),
    likesAverage: summaryMetric(report.performance.likes, 'average', account),
    likesMedian: summaryMetric(report.performance.likes, 'median', account),
    commentsTotal: summaryMetric(report.performance.comments, 'sum', account),
    commentsAverage: summaryMetric(report.performance.comments, 'average', account),
    commentsMedian: summaryMetric(report.performance.comments, 'median', account),
    viewsTotal: summaryMetric(report.performance.views, 'sum', account),
    viewsAverage: summaryMetric(report.performance.views, 'average', account),
    viewsMedian: summaryMetric(report.performance.views, 'median', account),
    followerMeanEngagement: engagementValue(report.engagement.followerBased, 'mean', account),
    followerAggregateEngagement: engagementValue(report.engagement.followerBased, 'aggregate', account),
    viewMeanEngagement: engagementValue(report.engagement.viewBased, 'mean', account),
    viewAggregateEngagement: engagementValue(report.engagement.viewBased, 'aggregate', account),
    subscriberMeanEngagement: engagementValue(report.engagement.subscriberBased, 'mean', account),
    subscriberAggregateEngagement: engagementValue(report.engagement.subscriberBased, 'aggregate', account),
    postsInRange: countValue(posting.countInRange, account, !posting.historyComplete),
    postsPerDay: posting.frequency && posting.frequency.status === 'present'
      ? withContext({ status: 'present', value: posting.frequency.postsPerDay, contributingCount: posting.countInRange, sampleLimited: !posting.historyComplete }, account)
      : withContext({ status: 'insufficient_data', value: null, contributingCount: posting.countInRange || 0 }, account),
    averageIntervalMs: posting.frequency && posting.frequency.status === 'present'
      ? withContext({ status: 'present', value: posting.frequency.averageIntervalMs, contributingCount: Math.max(0, (posting.countInRange || 0) - 1), sampleLimited: !posting.historyComplete }, account)
      : withContext({ status: 'insufficient_data', value: null, contributingCount: 0 }, account),
  };
  const top = report.performance.topPerforming && report.performance.topPerforming.items[0];
  return {
    id: overview.account.id,
    platform: overview.account.platform,
    handle: overview.profile.handle,
    observedAt: overview.providerReported.observedAt,
    freshness: overview.freshness,
    metrics,
    formats: (report.formats.items || []).map((row) => ({ format: row.format, count: row.count, percentage: row.percentage })),
    duration: report.performance.durationSeconds,
    topContent: top ? {
      contentId: top.contentId,
      platformContentId: top.platformContentId,
      platform: top.platform,
      format: top.format,
      permalink: top.permalink,
      thumbnail: top.thumbnail,
      publishedAt: top.publishedAt,
      likes: top.likes,
      comments: top.comments,
      views: top.views,
    } : null,
    posting: {
      latestPublishedAt: posting.latestPublishedAt,
      earliestPublishedAt: posting.earliestPublishedAt,
      countInRange: posting.countInRange,
      undatedCount: posting.undatedCount,
      frequency: posting.frequency,
      weekdayDistribution: posting.weekdayDistribution,
      hourDistribution: posting.hourDistribution,
      historyComplete: posting.historyComplete,
      label: posting.label,
    },
    coverage: quality.sampleCoverage,
    contentIds: (report.content.items || []).map((item) => item.contentId),
    contentTotal: report.content.total,
  };
}

function subjectFromAccount(report) {
  const block = accountBlock(report);
  return {
    key: `account:${block.id}`,
    type: 'account',
    creator: report.accountOverview.creator,
    platform: block.platform,
    combinedAudience: null,
    accounts: [block],
    collected: report.accountOverview.collected,
  };
}

function subjectFromCreator(report) {
  const accounts = report.creatorOverview.accounts.map((entry) => accountBlock(entry));
  const platforms = [...new Set(accounts.map((account) => account.platform))];
  return {
    key: `creator:${report.creatorOverview.creator.id}`,
    type: 'creator',
    creator: report.creatorOverview.creator,
    platform: platforms.length === 1 ? platforms[0] : 'mixed',
    combinedAudience: null,
    accounts,
    collected: report.creatorOverview.collected,
  };
}

function singleMetric(subject, metricId) {
  if (subject.accounts.length !== 1) {
    return {
      status: 'limited_comparability',
      value: null,
      platform: subject.platform,
      reason: 'multiple_accounts_are_not_combined',
      contributingCount: null,
    };
  }
  return subject.accounts[0].metrics[metricId];
}

function pairStatus(left, right, spec, shared) {
  const reasons = [];
  if (!left || !right) return { status: 'missing', reasons: ['metric_absent'] };
  if (left.reason === 'multiple_accounts_are_not_combined' || right.reason === 'multiple_accounts_are_not_combined') {
    return { status: 'limited_comparability', reasons: ['multiple_accounts_are_not_combined'] };
  }
  if (left.status === 'unsupported' || right.status === 'unsupported' || (spec.platforms && (!spec.platforms.includes(left.platform) || !spec.platforms.includes(right.platform)))) {
    return { status: 'unsupported', reasons: ['platform_does_not_define_this_metric'] };
  }
  if (left.status === 'missing' || right.status === 'missing') return { status: 'missing', reasons: ['value_missing'] };
  if (left.status !== 'present' || right.status !== 'present') return { status: 'insufficient_data', reasons: [left.reason || right.reason || 'observation_unavailable'] };
  if (spec.growth && !periodsOverlap(left.interval, right.interval)) {
    return { status: 'incompatible_metric', reasons: ['observation_periods_do_not_overlap'] };
  }
  let status = 'comparable';
  if (left.platform !== right.platform) {
    if (spec.crossPlatform === 'unsupported') return { status: 'incompatible_metric', reasons: ['platform_semantics_differ'] };
    status = 'limited_comparability';
    reasons.push('same_formula_different_platform_definitions');
  }
  if (left.partialCollection || right.partialCollection) {
    status = 'limited_comparability';
    reasons.push('partial_collected_sample');
  }
  if (left.truncated || right.truncated) {
    status = 'limited_comparability';
    reasons.push('sample_truncated');
  }
  if (left.sampleLimited || right.sampleLimited || spec.schedule) {
    if (spec.schedule && (!left.historyComplete || !right.historyComplete)) {
      status = 'limited_comparability';
      reasons.push('observed_sample_is_not_a_posting_schedule');
    }
  }
  if (shared && spec.overlap) {
    status = 'limited_comparability';
    reasons.push('shared_content');
  }
  if ((left.coverageRatio != null && left.coverageRatio < 1) || (right.coverageRatio != null && right.coverageRatio < 1)) {
    if (!reasons.includes('partial_collected_sample') && spec.overlap) {
      status = 'limited_comparability';
      reasons.push('collection_coverage_differs');
    }
  }
  return { status, reasons };
}

function withholdYouTubeDerived(subjects, pairs) {
  const youtube = new Set(subjects
    .filter((subject) => subject.platform === 'youtube' || (subject.accounts || []).some((account) => account.platform === 'youtube'))
    .map((subject) => subject.key));
  if (youtube.size === 0) return pairs;
  const raw = new Set(['followers', 'following', 'subscribers', 'providerContentCount', 'lifetimeViews']);
  return pairs.map((pair) => {
    if (!youtube.has(pair.left.subject) && !youtube.has(pair.right.subject)) return pair;
    if (raw.has(pair.metricId)) {
      return { ...pair, difference: null, comparability: 'withheld', reasons: ['derived_analytics_approval_pending'] };
    }
    return {
      ...pair,
      difference: null,
      comparability: 'withheld',
      reasons: ['derived_analytics_approval_pending'],
      left: { ...pair.left, value: null },
      right: { ...pair.right, value: null },
    };
  });
}

function buildPairs(subjects, shared) {
  const pairs = [];
  for (let leftIndex = 0; leftIndex < subjects.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < subjects.length; rightIndex += 1) {
      const left = subjects[leftIndex];
      const right = subjects[rightIndex];
      const overlap = shared.between.some((row) => row.left === left.key && row.right === right.key && row.contentIds.length > 0);
      for (const [metricId, spec] of Object.entries(METRICS)) {
        const leftMetric = singleMetric(left, metricId);
        const rightMetric = singleMetric(right, metricId);
        const comparability = pairStatus(leftMetric, rightMetric, spec, overlap);
        pairs.push({
          metricId,
          definition: DEFINITIONS[metricId],
          left: { subject: left.key, value: leftMetric.value, contributingCount: leftMetric.contributingCount, platform: leftMetric.platform },
          right: { subject: right.key, value: rightMetric.value, contributingCount: rightMetric.contributingCount, platform: rightMetric.platform },
          difference: difference(leftMetric.value, rightMetric.value),
          comparability: comparability.status,
          reasons: comparability.reasons,
          observationPeriod: { left: leftMetric.interval || null, right: rightMetric.interval || null },
        });
      }
    }
  }
  return pairs;
}

function rankMetric(subjects, metricId, pairs) {
  const related = pairs.filter((pair) => pair.metricId === metricId);
  if (related.some((pair) => pair.comparability !== 'comparable')) {
    return { metricId, status: related.some((pair) => pair.comparability === 'insufficient_data' || pair.comparability === 'missing') && related.every((pair) => pair.comparability !== 'comparable') ? 'insufficient_data' : 'unavailable', reason: 'The metric is not comparable for every subject.', order: null };
  }
  const rows = subjects.map((subject) => ({ subject: subject.key, name: subject.creator.displayName, value: singleMetric(subject, metricId).value }));
  rows.sort((left, right) => right.value - left.value || left.subject.localeCompare(right.subject));
  let rank = 0;
  let previous = null;
  const order = rows.map((row, index) => {
    if (previous == null || row.value !== previous) rank = index + 1;
    previous = row.value;
    return { ...row, rank };
  });
  return { metricId, status: 'present', reason: null, order };
}

function insightsFor(subjects, pairs) {
  const insights = [];
  const names = new Map(subjects.map((subject) => {
    const duplicate = subjects.filter((row) => row.creator.displayName === subject.creator.displayName).length > 1;
    const platform = subject.platform === 'mixed' ? 'multiple platforms' : subject.platform;
    return [subject.key, duplicate ? `${subject.creator.displayName} (${platform})` : subject.creator.displayName];
  }));
  for (const likes of pairs.filter((pair) => pair.metricId === 'likesAverage' && pair.left.value != null && pair.right.value != null)) {
    if (['unsupported', 'missing', 'insufficient_data'].includes(likes.comparability) || likes.left.value === likes.right.value) continue;
    const higher = likes.left.value > likes.right.value ? likes.left.subject : likes.right.subject;
    const lower = higher === likes.left.subject ? likes.right.subject : likes.left.subject;
    insights.push({
      id: `higher-average-likes:${higher}:${lower}`,
      source: 'deterministic',
      statement: `${names.get(higher)} has a higher average observed like count than ${names.get(lower)} within the selected sample.`,
      metricIds: ['likesAverage'],
    });
  }
  for (const views of pairs.filter((pair) => pair.metricId === 'viewsTotal')) {
    if (views.left.contributingCount == null || views.right.contributingCount == null || views.left.contributingCount === views.right.contributingCount) continue;
    const higher = views.left.contributingCount > views.right.contributingCount ? views.left.subject : views.right.subject;
    insights.push({
      id: `more-view-observations:${higher}`,
      source: 'deterministic',
      statement: `${names.get(higher)} has more available view observations in the selected sample.`,
      metricIds: ['viewsTotal'],
    });
  }
  if (pairs.some((pair) => pair.metricId === 'followerGrowthAbsolute' && pair.comparability === 'insufficient_data')) {
    insights.push({
      id: 'audience-growth-unavailable',
      source: 'deterministic',
      statement: 'Historical audience growth cannot be compared because a compatible pair of account observations is not available.',
      metricIds: ['followerGrowthAbsolute', 'subscriberGrowthAbsolute'],
    });
  }
  const follower = pairs.some((pair) => pair.metricId === 'followerMeanEngagement' && pair.left.value != null);
  const view = pairs.some((pair) => pair.metricId === 'viewMeanEngagement' && (pair.left.value != null || pair.right.value != null));
  if (follower && view) {
    insights.push({
      id: 'engagement-denominators',
      source: 'deterministic',
      statement: 'Follower-based engagement and view-based engagement use different denominators and cannot be directly ranked.',
      metricIds: ['followerMeanEngagement', 'viewMeanEngagement'],
    });
  }
  if (pairs.some((pair) => pair.reasons.includes('shared_content'))) {
    insights.push({
      id: 'shared-content',
      source: 'deterministic',
      statement: 'Some content is associated with more than one comparison subject, so those items are not independent performance evidence.',
      metricIds: ['likesTotal', 'collectedCount'],
    });
  }
  if (pairs.some((pair) => pair.reasons.includes('observed_sample_is_not_a_posting_schedule'))) {
    insights.push({
      id: 'posting-sample',
      source: 'deterministic',
      statement: 'Observed publication times describe the collected sample. They are not a complete posting schedule and do not identify an optimal posting time.',
      metricIds: ['postsPerDay', 'averageIntervalMs'],
    });
  }
  return insights;
}

async function sharedContent(subjects, query) {
  const accountIds = subjects.flatMap((subject) => subject.accounts.map((account) => account.id));
  if (accountIds.length === 0) return { contentIds: [], between: [], detection: 'complete' };
  const filter = { accountId: { $in: accountIds } };
  if (query.ownership === 'owned') filter.relationship = 'owned';
  if (query.ownership === 'collaborator') filter.relationship = { $in: ['collaborator', 'appeared'] };
  if (query.publishedFrom || query.publishedTo) {
    filter.publishedAt = {};
    if (query.publishedFrom) filter.publishedAt.$gte = new Date(query.publishedFrom);
    if (query.publishedTo) filter.publishedAt.$lte = new Date(query.publishedTo);
  }
  const associations = await UgcContentAssociation.find(filter)
    .sort({ publishedAt: -1, contentId: 1 })
    .limit((query.sampleLimit * accountIds.length) + 1)
    .select('accountId contentId')
    .lean();
  const truncated = associations.length > query.sampleLimit * accountIds.length;
  const kept = truncated ? associations.slice(0, query.sampleLimit * accountIds.length) : associations;
  const perAccount = new Map();
  for (const row of kept) {
    const key = String(row.accountId);
    if (!perAccount.has(key)) perAccount.set(key, []);
    const list = perAccount.get(key);
    if (list.length < query.sampleLimit) list.push(String(row.contentId));
  }
  const candidateIds = [...new Set([...perAccount.values()].flat())];
  const objectIds = candidateIds.map((id) => new mongoose.Types.ObjectId(id));
  const [contentRows, snapshots] = await Promise.all([
    objectIds.length ? UgcContent.find({ _id: { $in: objectIds } }).select('contentType contentTypeAvailability publishedAt').lean() : [],
    objectIds.length ? UgcContentMetricSnapshot.find({ contentId: { $in: objectIds }, observedAt: { $lte: query.observedAt } }).select('contentId').lean() : [],
  ]);
  const observed = new Set(snapshots.map((row) => String(row.contentId)));
  const contentById = new Map(contentRows.map((row) => [String(row._id), row]));
  function usableId(id) {
    const content = contentById.get(id);
    if (!content || !observed.has(id)) return false;
    if (content.publishedAt && new Date(content.publishedAt) > new Date(query.observedAt)) return false;
    if (query.format) {
      const format = content.contentTypeAvailability === 'present' && content.contentType ? content.contentType : 'unknown';
      if (format !== query.format) return false;
    }
    return true;
  }
  const idsForAccount = new Map();
  for (const [accountId, ids] of perAccount) idsForAccount.set(accountId, [...new Set(ids.filter(usableId))]);
  const idsForSubject = new Map(subjects.map((subject) => [subject.key, [...new Set(subject.accounts.flatMap((account) => idsForAccount.get(account.id) || []))]]));
  const between = [];
  for (let leftIndex = 0; leftIndex < subjects.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < subjects.length; rightIndex += 1) {
      const leftIds = new Set(idsForSubject.get(subjects[leftIndex].key));
      const contentIds = idsForSubject.get(subjects[rightIndex].key).filter((id) => leftIds.has(id));
      between.push({ left: subjects[leftIndex].key, right: subjects[rightIndex].key, contentIds, count: contentIds.length });
    }
  }
  return {
    contentIds: [...new Set(between.flatMap((row) => row.contentIds))],
    between,
    detection: truncated ? 'limited_comparability' : 'complete',
  };
}

async function genreSection(subjects, fixtures) {
  function withComparison(payload) {
    return {
      ...payload,
      comparison: payload.availability === 'present' ? compareGenreCoverage(payload.subjects) : null,
      overallWinner: null,
    };
  }
  if (fixtures) {
    return withComparison({
      availability: 'present',
      source: 'fixture',
      subjects: subjects.map((subject) => ({
        subject: subject.key,
        report: readGenreAnalytics({ items: fixtures[subject.key] || [] }),
      })),
    });
  }
  const contentIds = [...new Set(subjects.flatMap((subject) => subject.accounts.flatMap((account) => account.contentIds)))];
  if (contentIds.length === 0) return withComparison({ availability: 'unavailable', reason: 'no_collected_content', subjects: [] });
  const rows = await UgcContentClassification.find({ contentId: { $in: contentIds }, active: true }).select('contentId primaryGenre secondaryGenres status reviewStatus active').lean();
  if (rows.length === 0) return withComparison({ availability: 'unavailable', reason: 'no_classifications', subjects: [] });
  const byContent = new Map(rows.map((row) => [String(row.contentId), row]));
  return withComparison({
    availability: 'present',
    source: 'stored_classifications',
    subjects: subjects.map((subject) => ({
      subject: subject.key,
      report: readGenreAnalytics({
        items: [...new Set(subject.accounts.flatMap((account) => account.contentIds).map(String))].map((contentId) => ({
          contentId,
          classification: byContent.get(contentId) || null,
        })),
      }),
    })),
  });
}

function warningsFor(subjects, pairs, shared, genres) {
  const warnings = [];
  if (subjects.some((subject) => subject.accounts.some((account) => account.coverage && account.coverage.complete === false))) {
    warnings.push({ code: 'partial_sample', message: 'Collected content is a sample. It is not a lifetime total.' });
  }
  if (pairs.some((pair) => pair.reasons.includes('sample_truncated'))) {
    warnings.push({ code: 'sample_truncated', message: 'The comparison sample reached its configured cap.' });
  }
  if (shared.contentIds.length > 0) {
    warnings.push({ code: 'shared_content', message: 'Shared content is identified and is not treated as independent evidence.' });
  }
  if (genres.availability !== 'present') {
    warnings.push({ code: 'genres_unavailable', message: 'Genre classification is not available for this comparison.' });
  }
  warnings.push({ code: 'posting_time', message: 'Publication hour counts are descriptive. They are not an optimal posting recommendation.' });
  warnings.push({ code: 'no_overall_score', message: 'No overall influencer ranking or campaign score is calculated.' });
  return warnings;
}

function publicSubject(subject) {
  return {
    key: subject.key,
    type: subject.type,
    creator: subject.creator,
    platform: subject.platform,
    combinedAudience: null,
    collected: subject.collected,
    accounts: subject.accounts.map((account) => ({
      id: account.id,
      platform: account.platform,
      handle: account.handle,
      observedAt: account.observedAt,
      freshness: account.freshness,
      metrics: account.metrics,
      formats: account.formats,
      duration: account.duration,
      topContent: account.topContent,
      posting: account.posting,
      coverage: account.coverage,
    })),
  };
}

async function compareSubjects(input = {}) {
  const requested = Array.isArray(input.subjects) ? input.subjects : [];
  if (requested.length < MIN_SUBJECTS || requested.length > Math.min(MAX_SUBJECTS, input.maxSubjects || MAX_SUBJECTS)) {
    return failure('subject_count', `A comparison requires ${MIN_SUBJECTS} to ${MAX_SUBJECTS} subjects.`);
  }
  const maxSubjects = Math.min(MAX_SUBJECTS, input.maxSubjects || MAX_SUBJECTS);
  if (requested.length > maxSubjects) return failure('subject_count', `A comparison accepts at most ${maxSubjects} subjects.`);
  const normalized = [];
  const seen = new Set();
  for (const subject of requested) {
    const type = subject && (subject.type === 'creator' || subject.type === 'account') ? subject.type : null;
    const id = canonicalId(subject && subject.id);
    if (!type || !id) return failure('invalid_subject', 'Each subject needs a creator or account id.');
    const key = `${type}:${id}`;
    if (seen.has(key)) return failure('duplicate_subject', 'The same subject was requested more than once.', { subject: key });
    seen.add(key);
    normalized.push({ type, id, key });
  }
  const creatorIds = normalized.filter((subject) => subject.type === 'creator').map((subject) => subject.id);
  const accountIds = normalized.filter((subject) => subject.type === 'account').map((subject) => subject.id);
  const [creators, accounts] = await Promise.all([
    creatorIds.length ? UgcCreator.find({ _id: { $in: creatorIds } }).select('displayName status').lean() : [],
    accountIds.length ? UgcCreatorAccount.find({ _id: { $in: accountIds }, deletionStatus: null }).select('creatorId status platform').lean() : [],
  ]);
  const creatorById = new Map(creators.map((row) => [String(row._id), row]));
  const accountById = new Map(accounts.map((row) => [String(row._id), row]));
  // Preferred: validate the few requested creators directly. The legacy id list is still honoured when supplied.
  let allowed = Array.isArray(input.allowedCreatorIds) ? new Set(input.allowedCreatorIds.map(String)) : null;
  if (typeof input.authorizeCreators === 'function') {
    const requested = [...creatorIds, ...accounts.map((row) => String(row.creatorId))];
    allowed = await input.authorizeCreators(requested);
  }
  for (const subject of normalized) {
    if (subject.type === 'creator') {
      const creator = creatorById.get(subject.id);
      if (!creator) return failure('invalid_subject', 'The creator was not found.', { subject: subject.key });
      if (creator.status !== 'active') return failure('archived_subject', 'The creator is not active.', { subject: subject.key });
      if (allowed && !allowed.has(subject.id)) return failure('unauthorized_subject', 'The creator is outside the authorized scope.', { subject: subject.key });
    } else {
      const account = accountById.get(subject.id);
      if (!account) return failure('invalid_subject', 'The account was not found.', { subject: subject.key });
      if (account.status !== 'active') return failure('archived_subject', 'The account is not active.', { subject: subject.key });
      if (creatorIds.includes(String(account.creatorId))) return failure('duplicate_subject', 'An account and its creator were both requested.', { subject: subject.key });
      if (allowed && !allowed.has(String(account.creatorId))) return failure('unauthorized_subject', 'The account is outside the authorized scope.', { subject: subject.key });
    }
  }
  const sampleLimit = Math.min(MAX_SAMPLE, Number.isInteger(input.sampleLimit) && input.sampleLimit > 0 ? input.sampleLimit : MAX_SAMPLE);
  const query = {
    timezone: input.timezone,
    ownership: input.ownership,
    platform: input.platform || null,
    format: input.format || null,
    publishedFrom: input.publishedFrom,
    publishedTo: input.publishedTo,
    observedAt: input.observedAt,
    now: input.now,
    sampleLimit,
    page: 1,
    pageSize: MAX_PAGE_SIZE,
    operational: input.operational === true,
    approval: input.approval,
  };
  const loaded = await Promise.all(normalized.map(async (subject) => {
    const report = subject.type === 'account'
      ? await readAccountAnalytics({ ...query, accountId: subject.id })
      : await readCreatorAnalytics({ ...query, creatorId: subject.id });
    if (!report.ok) return report;
    return { ok: true, subject: subject.type === 'account' ? subjectFromAccount(report) : subjectFromCreator(report) };
  }));
  const failed = loaded.find((row) => !row.ok);
  if (failed) return failed;
  const subjects = loaded.map((row) => row.subject);
  const shared = await sharedContent(subjects, { ...query, observedAt: input.observedAt || new Date('9999-12-31T00:00:00.000Z') });
  const pairs = input.operational === true
    ? withholdYouTubeDerived(subjects, buildPairs(subjects, shared))
    : buildPairs(subjects, shared);
  const genres = await genreSection(subjects, input.genreFixtures || null);
  const ignoredClaims = ['demographics', 'authenticity', 'conversionRate', 'roi', 'sponsorshipPrice', 'predictedReach', 'guaranteedEngagement'].filter((key) => input[key] != null || (input.filters && input.filters[key] != null));
  const genreFilter = input.genre || (input.filters && input.filters.genre) || null;
  return {
    ok: true,
    contractVersion: COMPARISON_CONTRACT_VERSION,
    comparedAt: (input.now ? input.now() : new Date()).toISOString(),
    filters: {
      platform: input.platform || null,
      genre: genreFilter ? { requested: genreFilter, status: genres.availability === 'present' ? 'available' : 'unsupported' } : null,
      publishedFrom: input.publishedFrom || null,
      publishedTo: input.publishedTo || null,
      format: input.format || null,
      ownership: input.ownership || 'associated',
      timezone: input.timezone || 'Asia/Kolkata',
      sampleLimit,
      observedAt: input.observedAt || null,
    },
    subjects: subjects.map(publicSubject),
    pairs,
    sharedContent: shared,
    rankings: {
      overall: { status: 'unsupported', reason: 'No overall influencer ranking is calculated.' },
      metrics: ['likesAverage', 'viewMeanEngagement', 'followerMeanEngagement'].map((metricId) => rankMetric(subjects, metricId, pairs)),
    },
    warnings: [
      ...warningsFor(subjects, pairs, shared, genres),
      ...ignoredClaims.map((key) => ({ code: 'unsupported_campaign_claim', message: `${key} is not calculated.` })),
      ...(genreFilter && genres.availability !== 'present' ? [{ code: 'genre_filter_unsupported', message: 'A genre filter was requested, and no classifications are available.' }] : []),
    ],
    insights: insightsFor(subjects, pairs),
    genres,
    aiInsights: { available: false, reason: 'This comparison is deterministic and does not call a language model.' },
    youtubePolicy: input.operational === true ? require('../policy/capabilities').publicPolicy() : undefined,
  };
}

module.exports = { compareSubjects };
