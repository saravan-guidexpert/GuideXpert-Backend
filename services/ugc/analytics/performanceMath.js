'use strict';

const { istParts } = require('../sync/cadence');

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MOMENTUM_MATERIAL_RATIO = 0.1;
const MOMENTUM_MIN_OBSERVATIONS = 3;
const SAMPLE_LIMIT = 5;

const MOMENTUM_THRESHOLDS = Object.freeze({
  minimumObservations: MOMENTUM_MIN_OBSERVATIONS,
  materialRatio: MOMENTUM_MATERIAL_RATIO,
  accelerating: 'The latest velocity is at least 10 percent higher than the previous velocity, and the latest interval did not reduce the total.',
  slowing: 'Both interval velocities are positive and the latest is at least 10 percent lower. A slower positive gain is not a decline in the total.',
  declining: 'The latest interval reduced the total. Slower positive growth is not declining.',
  stable: 'Both velocities are available and the change is inside 10 percent.',
  insufficient_data: 'Fewer than three observations, or an interval has no elapsed time.',
});

const COMPARISONS = Object.freeze([
  'previous_latest',
  'morning_afternoon',
  'previous_afternoon_current_morning',
  'previous_day',
  'seven_days',
  'thirty_days',
  'custom',
]);

function metricState(metric) {
  if (!metric || typeof metric.availability !== 'string') return { status: 'missing', value: null };
  if (metric.availability === 'zero') return { status: 'zero', value: 0 };
  if (metric.availability === 'present' && typeof metric.value === 'number' && Number.isFinite(metric.value)) {
    return { status: 'present', value: metric.value };
  }
  return { status: metric.availability, value: null };
}

function usableNumber(state) {
  if (!state || (state.status !== 'present' && state.status !== 'zero')) return null;
  if (typeof state.value !== 'number' || !Number.isFinite(state.value)) return null;
  return state.value;
}

function delta(previousMetric, latestMetric) {
  const from = metricState(previousMetric);
  const to = metricState(latestMetric);
  const fromValue = usableNumber(from);
  const toValue = usableNumber(to);
  if (fromValue == null || toValue == null) {
    return {
      status: 'unavailable',
      change: null,
      absolute: null,
      percentage: null,
      percentageStatus: 'unavailable',
      from,
      to,
      reason: 'missing_endpoint',
    };
  }
  const absolute = toValue - fromValue;
  let change = 'unchanged';
  if (absolute > 0) change = 'increase';
  else if (absolute < 0) change = 'decrease';
  const percentageStatus = fromValue === 0 ? 'unavailable' : 'present';
  return {
    status: 'present',
    change,
    absolute,
    percentage: percentageStatus === 'present' ? (absolute / Math.abs(fromValue)) * 100 : null,
    percentageStatus,
    from,
    to,
  };
}

function elapsed(fromAt, toAt) {
  const from = new Date(fromAt);
  const to = new Date(toAt);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    return { status: 'unavailable', elapsedMs: null, elapsedHours: null };
  }
  const elapsedMs = to.getTime() - from.getTime();
  if (elapsedMs <= 0) return { status: 'unavailable', elapsedMs, elapsedHours: null };
  return { status: 'present', elapsedMs, elapsedHours: elapsedMs / HOUR_MS };
}

function velocity(fromValue, toValue, fromAt, toAt) {
  const span = elapsed(fromAt, toAt);
  if (span.status !== 'present' || !Number.isFinite(fromValue) || !Number.isFinite(toValue)) {
    return { status: 'unavailable', perHour: null, absolute: null, elapsedHours: span.elapsedHours, elapsedMs: span.elapsedMs };
  }
  const absolute = toValue - fromValue;
  return {
    status: 'present',
    absolute,
    perHour: absolute / span.elapsedHours,
    elapsedHours: span.elapsedHours,
    elapsedMs: span.elapsedMs,
  };
}

function momentumFromPoints(points) {
  const series = (points || [])
    .filter((point) => point && point.observedAt && Number.isFinite(point.value))
    .map((point) => ({ observedAt: new Date(point.observedAt), value: point.value }))
    .filter((point) => !Number.isNaN(point.observedAt.getTime()))
    .sort((left, right) => left.observedAt - right.observedAt);
  if (series.length < MOMENTUM_MIN_OBSERVATIONS) {
    return { state: 'insufficient_data', reason: 'fewer_than_three_observations', thresholds: MOMENTUM_THRESHOLDS, velocities: [] };
  }
  const first = series[series.length - 3];
  const middle = series[series.length - 2];
  const last = series[series.length - 1];
  const previous = velocity(first.value, middle.value, first.observedAt, middle.observedAt);
  const latest = velocity(middle.value, last.value, middle.observedAt, last.observedAt);
  if (previous.status !== 'present' || latest.status !== 'present') {
    return { state: 'insufficient_data', reason: 'missing_interval', thresholds: MOMENTUM_THRESHOLDS, velocities: [previous, latest] };
  }
  let state = 'stable';
  if (latest.absolute < 0) state = 'declining';
  else if (previous.perHour === 0) state = latest.perHour > 0 ? 'accelerating' : 'stable';
  else {
    const ratio = (latest.perHour - previous.perHour) / Math.abs(previous.perHour);
    if (latest.perHour > 0 && previous.perHour > 0 && ratio <= -MOMENTUM_MATERIAL_RATIO) state = 'slowing';
    else if (ratio >= MOMENTUM_MATERIAL_RATIO) state = 'accelerating';
    else state = 'stable';
  }
  return { state, thresholds: MOMENTUM_THRESHOLDS, velocities: [previous, latest], observations: series.length };
}

function byTime(rows) {
  return [...(rows || [])]
    .filter((row) => row && row.observedAt && !Number.isNaN(new Date(row.observedAt).getTime()))
    .sort((left, right) => new Date(left.observedAt) - new Date(right.observedAt));
}

function hourBand(date) {
  const hour = istParts(new Date(date)).hour;
  if (hour >= 6 && hour < 12) return 'morning';
  if (hour >= 12 && hour < 22) return 'afternoon';
  return null;
}

function selectAccountPair(snapshots, comparison, range = {}) {
  const ordered = byTime(snapshots);
  if (!COMPARISONS.includes(comparison)) return { status: 'unavailable', reason: 'unknown_comparison' };
  if (comparison === 'previous_latest') {
    if (ordered.length < 2) return { status: 'unavailable', reason: 'fewer_than_two_observations' };
    return { status: 'present', from: ordered[ordered.length - 2], to: ordered[ordered.length - 1] };
  }
  if (comparison === 'morning_afternoon') {
    const groups = new Map();
    for (const row of ordered) {
      const band = hourBand(row.observedAt);
      if (!band) continue;
      const date = istParts(new Date(row.observedAt)).isoDate;
      const group = groups.get(date) || {};
      group[band] = row;
      groups.set(date, group);
    }
    const dates = [...groups.keys()].sort();
    for (let index = dates.length - 1; index >= 0; index -= 1) {
      const group = groups.get(dates[index]);
      if (group.morning && group.afternoon) return { status: 'present', from: group.morning, to: group.afternoon };
    }
    return { status: 'unavailable', reason: 'morning_afternoon_pair_missing' };
  }
  if (comparison === 'previous_afternoon_current_morning') {
    const mornings = ordered.filter((row) => hourBand(row.observedAt) === 'morning');
    if (mornings.length === 0) return { status: 'unavailable', reason: 'morning_missing' };
    const morning = mornings[mornings.length - 1];
    const morningDate = istParts(new Date(morning.observedAt)).isoDate;
    const afternoon = [...ordered].reverse().find((row) => {
      if (hourBand(row.observedAt) !== 'afternoon') return false;
      return istParts(new Date(row.observedAt)).isoDate < morningDate;
    });
    if (!afternoon) return { status: 'unavailable', reason: 'previous_afternoon_missing' };
    return { status: 'present', from: afternoon, to: morning };
  }
  if (comparison === 'previous_day') {
    const byDate = new Map();
    for (const row of ordered) {
      byDate.set(istParts(new Date(row.observedAt)).isoDate, row);
    }
    const dates = [...byDate.keys()].sort();
    if (dates.length < 2) return { status: 'unavailable', reason: 'previous_day_missing' };
    return { status: 'present', from: byDate.get(dates[dates.length - 2]), to: byDate.get(dates[dates.length - 1]) };
  }
  if (comparison === 'seven_days' || comparison === 'thirty_days') {
    if (ordered.length < 2) return { status: 'unavailable', reason: 'fewer_than_two_observations' };
    const latest = ordered[ordered.length - 1];
    const days = comparison === 'seven_days' ? 7 : 30;
    const cutoff = new Date(latest.observedAt).getTime() - (days * DAY_MS);
    const prior = [...ordered].reverse().find((row) => new Date(row.observedAt).getTime() <= cutoff);
    if (!prior) return { status: 'unavailable', reason: 'interval_missing' };
    return { status: 'present', from: prior, to: latest };
  }
  const fromAt = range.from ? new Date(range.from) : null;
  const toAt = range.to ? new Date(range.to) : null;
  if (!fromAt || !toAt || Number.isNaN(fromAt.getTime()) || Number.isNaN(toAt.getTime()) || fromAt >= toAt) {
    return { status: 'unavailable', reason: 'custom_range_missing' };
  }
  const inside = ordered.filter((row) => {
    const at = new Date(row.observedAt);
    return at >= fromAt && at <= toAt;
  });
  if (inside.length < 2) return { status: 'unavailable', reason: 'custom_range_missing' };
  return { status: 'present', from: inside[0], to: inside[inside.length - 1] };
}

function interactions(item) {
  if (!item) return null;
  const likes = usableNumber(metricState(item.likes));
  const comments = usableNumber(metricState(item.comments));
  if (likes == null || comments == null) return null;
  return likes + comments;
}

function meanRate(items, denominatorFor) {
  const eligible = [];
  for (const item of items || []) {
    const numerator = interactions(item);
    const denominator = denominatorFor(item);
    if (numerator == null || denominator == null || denominator === 0) continue;
    eligible.push({ id: String(item.contentId), rate: (numerator / denominator) * 100 });
  }
  if (eligible.length === 0) return { status: 'insufficient_data', mean: null, ids: [], contributingCount: 0 };
  const mean = eligible.reduce((sum, item) => sum + item.rate, 0) / eligible.length;
  return {
    status: 'present',
    mean,
    ids: eligible.map((item) => item.id).sort(),
    contributingCount: eligible.length,
  };
}

function followerEngagement(items, followersMetric) {
  const followers = usableNumber(metricState(followersMetric));
  if (followers == null) return { status: 'unavailable', mean: null, ids: [], contributingCount: 0, reason: 'followers_missing' };
  if (followers === 0) return { status: 'unavailable', mean: null, ids: [], contributingCount: 0, reason: 'followers_zero' };
  const scored = meanRate(items, () => followers);
  return { ...scored, denominator: followers };
}

function viewEngagement(items) {
  return meanRate(items, (item) => usableNumber(metricState(item.views)));
}

function engagementTrend(previous, latest) {
  if (!previous || !latest || previous.status !== 'present' || latest.status !== 'present') {
    return { status: 'insufficient_data', percentagePoints: null };
  }
  const same = previous.ids.length === latest.ids.length && previous.ids.every((id, index) => id === latest.ids[index]);
  if (!same) return { status: 'insufficient_comparable_data', percentagePoints: null, reason: 'samples_differ' };
  return { status: 'present', percentagePoints: latest.mean - previous.mean, sampleSize: latest.ids.length };
}

function classifyDiscovery(item, previousObservedAt) {
  if (item.inPrevious && item.inLatest) return { classification: 'matched', recentlyPublished: false, deleted: false };
  if (item.inPrevious && !item.inLatest) {
    return { classification: 'absent_from_latest_sample', recentlyPublished: false, deleted: false, monitored: false };
  }
  if (!item.publishedAt) return { classification: 'discovered_publish_time_unknown', recentlyPublished: false, deleted: false };
  if (previousObservedAt && new Date(item.publishedAt).getTime() > new Date(previousObservedAt).getTime()) {
    return { classification: 'recently_published', recentlyPublished: true, deleted: false };
  }
  return { classification: 'previously_published_newly_sampled', recentlyPublished: false, deleted: false };
}

function coverageAssessment(input) {
  const reportedPostDelta = input.reportedPostDelta;
  const warning = (Number.isFinite(reportedPostDelta) && reportedPostDelta > SAMPLE_LIMIT)
    || (input.newlyDiscovered >= SAMPLE_LIMIT && Number.isFinite(reportedPostDelta) && reportedPostDelta > 0);
  const completeness = warning || input.absentFromLatest > 0 ? 'partial' : 'complete';
  return {
    matchedCount: input.matchedCount,
    newlyDiscovered: input.newlyDiscovered,
    absentFromLatestSample: input.absentFromLatest,
    latestSampleCount: input.latestCount,
    previousSampleCount: input.previousCount,
    completeness,
    warning,
    warningReason: warning ? 'post_growth_exceeds_five_item_sample' : null,
    sampleLimit: SAMPLE_LIMIT,
    note: 'Items that leave the latest five-item sample are not deleted and are not still monitored. Collaborator content is not owned.',
  };
}

function contentRow(previousItem, latestItem, previousAt, latestAt) {
  const source = latestItem || previousItem;
  const discovery = classifyDiscovery({
    inPrevious: Boolean(previousItem),
    inLatest: Boolean(latestItem),
    publishedAt: source.publishedAt,
  }, previousAt);
  const relationship = source.relationship || 'unknown';
  const owned = relationship === 'owned';
  const likes = previousItem && latestItem ? delta(previousItem.likes, latestItem.likes) : { status: 'unavailable', change: null, absolute: null, percentage: null, percentageStatus: 'unavailable' };
  const comments = previousItem && latestItem ? delta(previousItem.comments, latestItem.comments) : { status: 'unavailable', change: null, absolute: null, percentage: null, percentageStatus: 'unavailable' };
  const views = previousItem && latestItem ? delta(previousItem.views, latestItem.views) : { status: 'unavailable', change: null, absolute: null, percentage: null, percentageStatus: 'unavailable' };
  let interactionDelta = { status: 'unavailable', absolute: null };
  let viewVelocity = { status: 'unavailable', perHour: null };
  let interactionVelocity = { status: 'unavailable', perHour: null };
  if (previousItem && latestItem && likes.status === 'present' && comments.status === 'present') {
    const fromInteractions = usableNumber(metricState(previousItem.likes)) + usableNumber(metricState(previousItem.comments));
    const toInteractions = usableNumber(metricState(latestItem.likes)) + usableNumber(metricState(latestItem.comments));
    interactionDelta = { status: 'present', absolute: toInteractions - fromInteractions, change: toInteractions === fromInteractions ? 'unchanged' : toInteractions > fromInteractions ? 'increase' : 'decrease' };
    interactionVelocity = velocity(fromInteractions, toInteractions, previousAt, latestAt);
  }
  if (previousItem && latestItem && views.status === 'present') {
    viewVelocity = velocity(views.from.value, views.to.value, previousAt, latestAt);
  }
  const momentumPoints = source.history || [];
  return {
    contentId: String(source.contentId),
    platformContentId: source.platformContentId || null,
    platform: source.platform || null,
    format: source.format || null,
    permalink: source.permalink || { value: null, availability: 'missing' },
    relationship,
    owned,
    collaborator: relationship === 'collaborator',
    publishedAt: source.publishedAt || null,
    discovery,
    stale: discovery.classification === 'absent_from_latest_sample',
    monitored: discovery.classification !== 'absent_from_latest_sample',
    likes,
    comments,
    views,
    interactions: interactionDelta,
    viewVelocity,
    interactionVelocity,
    momentum: momentumFromPoints(momentumPoints),
  };
}

function compareContent(previousItems, latestItems, previousAt, latestAt, reportedPostDelta) {
  const previousById = new Map((previousItems || []).map((item) => [String(item.contentId), item]));
  const latestById = new Map((latestItems || []).map((item) => [String(item.contentId), item]));
  const ids = new Set([...previousById.keys(), ...latestById.keys()]);
  const rows = [...ids].map((id) => contentRow(previousById.get(id), latestById.get(id), previousAt, latestAt));
  const matched = rows.filter((row) => row.discovery.classification === 'matched');
  const validMatched = matched.filter((row) => row.likes.status === 'present' && row.comments.status === 'present');
  const newlyDiscovered = rows.filter((row) => row.discovery.classification !== 'matched' && row.discovery.classification !== 'absent_from_latest_sample').length;
  const absentFromLatest = rows.filter((row) => row.discovery.classification === 'absent_from_latest_sample').length;
  return {
    rows,
    matchedRows: validMatched,
    coverage: coverageAssessment({
      matchedCount: validMatched.length,
      newlyDiscovered,
      absentFromLatest,
      latestCount: latestById.size,
      previousCount: previousById.size,
      reportedPostDelta,
    }),
  };
}

function accountChange(fromSnapshot, toSnapshot) {
  const span = elapsed(fromSnapshot.observedAt, toSnapshot.observedAt);
  return {
    from: fromSnapshot.observedAt,
    to: toSnapshot.observedAt,
    elapsed: span,
    followers: delta(fromSnapshot.followerCount, toSnapshot.followerCount),
    following: delta(fromSnapshot.followingCount, toSnapshot.followingCount),
    posts: delta(fromSnapshot.contentCount, toSnapshot.contentCount),
  };
}

function buildInsights(input) {
  const insights = [];
  const account = input.account;
  if (account && account.followers && account.followers.status === 'present' && account.elapsed && account.elapsed.status === 'present') {
    const percentage = account.followers.percentageStatus === 'present'
      ? `${account.followers.percentage} percent`
      : 'unavailable';
    insights.push({
      id: 'followers',
      text: `Stored followers moved by ${account.followers.absolute} (${account.followers.from.value} to ${account.followers.to.value}) from ${account.from} to ${account.to} over ${account.elapsed.elapsedHours} hours. The percentage is ${percentage}. This uses 2 stored account observations.`,
      from: account.from,
      to: account.to,
      elapsedHours: account.elapsed.elapsedHours,
      sampleSize: 2,
      coverage: input.coverage || null,
    });
  }
  const slowing = (input.rows || []).find((row) => row.momentum && row.momentum.state === 'slowing' && row.viewVelocity && row.viewVelocity.status === 'present');
  if (slowing) {
    const [previous, latest] = slowing.momentum.velocities;
    insights.push({
      id: `views-${slowing.contentId}`,
      text: `Stored views on content ${slowing.contentId} gained ${previous.absolute} in ${previous.elapsedHours} hours (${previous.perHour} per hour) and then ${latest.absolute} in ${latest.elapsedHours} hours (${latest.perHour} per hour). The later velocity is slower. The total did not fall. Sample size is ${slowing.momentum.observations} stored observations.`,
      from: input.account ? input.account.from : null,
      to: input.account ? input.account.to : null,
      elapsedHours: latest.elapsedHours,
      sampleSize: slowing.momentum.observations,
      coverage: input.coverage || null,
    });
  }
  if (input.coverage && input.coverage.warning) {
    insights.push({
      id: 'coverage',
      text: `Provider-reported post growth or the five-item sample order suggests more new posts than this collection holds. Matched items: ${input.coverage.matchedCount}. Newly discovered: ${input.coverage.newlyDiscovered}. No extra collection was requested.`,
      sampleSize: input.coverage.latestSampleCount,
      coverage: input.coverage,
    });
  }
  return insights;
}

function latestSuccessfulSync(syncs) {
  const rows = (syncs || []).filter((row) => row && row.startedAt);
  const attempts = [...rows].sort((left, right) => new Date(right.startedAt) - new Date(left.startedAt));
  const success = attempts.find((row) => row.status === 'completed') || null;
  return {
    latestAttempt: attempts[0] || null,
    latestSuccess: success,
    failedAttemptKeptHistory: Boolean(attempts[0] && attempts[0].status !== 'completed' && success),
  };
}

module.exports = {
  MOMENTUM_THRESHOLDS,
  COMPARISONS,
  SAMPLE_LIMIT,
  metricState,
  delta,
  elapsed,
  velocity,
  momentumFromPoints,
  selectAccountPair,
  followerEngagement,
  viewEngagement,
  engagementTrend,
  classifyDiscovery,
  coverageAssessment,
  compareContent,
  accountChange,
  buildInsights,
  latestSuccessfulSync,
};
