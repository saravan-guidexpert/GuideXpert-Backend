'use strict';

const AVAILABILITY = ['present', 'zero', 'missing', 'hidden', 'unsupported'];
const CONTRACT_VERSION = 1;
const MAX_PAGE_SIZE = 25;
const MAX_SAMPLE = 500;
const DEFAULT_TIMEZONE = 'Asia/Kolkata';
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function emptyCoverage() {
  return { present: 0, zero: 0, missing: 0, hidden: 0, unsupported: 0, usable: 0 };
}

function usable(metric) {
  if (!metric || !AVAILABILITY.includes(metric.availability)) return null;
  if (metric.availability !== 'present' && metric.availability !== 'zero') return null;
  if (typeof metric.value !== 'number' || !Number.isFinite(metric.value)) return null;
  return { value: metric.value, availability: metric.availability };
}

function collect(metrics) {
  const coverage = emptyCoverage();
  const values = [];
  for (const metric of metrics) {
    const availability = metric && AVAILABILITY.includes(metric.availability) ? metric.availability : 'missing';
    coverage[availability] += 1;
    const number = usable(metric);
    if (number) {
      coverage.usable += 1;
      values.push(number.value);
    }
  }
  return { values, coverage };
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

function summarize(metrics) {
  const { values, coverage } = collect(metrics);
  if (values.length === 0) {
    return {
      status: 'insufficient_data',
      sum: null,
      average: null,
      median: null,
      min: null,
      max: null,
      contributingCount: 0,
      coverage,
    };
  }
  const sum = values.reduce((total, value) => total + value, 0);
  return {
    status: 'present',
    sum,
    average: sum / values.length,
    median: median(values),
    min: values.reduce((lowest, value) => Math.min(lowest, value), values[0]),
    max: values.reduce((highest, value) => Math.max(highest, value), values[0]),
    contributingCount: values.length,
    coverage,
  };
}

function interactions(snapshot) {
  if (!snapshot) return null;
  const likes = usable(snapshot.likeCount);
  const comments = usable(snapshot.commentCount);
  if (!likes || !comments) return null;
  return likes.value + comments.value;
}

function rate(numerator, denominator) {
  if (!Number.isFinite(denominator) || denominator === 0) {
    return { status: 'zero_denominator', value: null, numerator, denominator, contributingCount: 0 };
  }
  if (!Number.isFinite(numerator)) {
    return { status: 'insufficient_data', value: null, numerator: null, denominator, contributingCount: 0 };
  }
  return { status: 'present', value: (numerator / denominator) * 100, numerator, denominator, contributingCount: null };
}

function engagement(items, denominatorMetric, kind) {
  if (!denominatorMetric || denominatorMetric.availability === 'unsupported') {
    return { status: 'unsupported', kind, aggregateRatio: null, meanOfIndividualRates: null, contributingCount: 0 };
  }
  if (denominatorMetric.availability === 'hidden') {
    return { status: 'hidden', kind, aggregateRatio: null, meanOfIndividualRates: null, contributingCount: 0 };
  }
  if (denominatorMetric.availability === 'missing' || !usable(denominatorMetric)) {
    return { status: 'insufficient_data', kind, aggregateRatio: null, meanOfIndividualRates: null, contributingCount: 0 };
  }
  const denominator = usable(denominatorMetric).value;
  const included = [];
  for (const item of items) {
    const value = interactions(item.snapshot);
    if (value == null) continue;
    included.push(value);
  }
  if (denominator === 0) {
    return {
      status: 'zero_denominator',
      kind,
      aggregateRatio: rate(included.reduce((sum, value) => sum + value, 0), 0),
      meanOfIndividualRates: null,
      contributingCount: included.length,
    };
  }
  if (included.length === 0) {
    return { status: 'insufficient_data', kind, aggregateRatio: null, meanOfIndividualRates: null, contributingCount: 0 };
  }
  const numerator = included.reduce((sum, value) => sum + value, 0);
  const aggregate = rate(numerator, denominator);
  aggregate.contributingCount = included.length;
  const mean = included.reduce((sum, value) => sum + (value / denominator) * 100, 0) / included.length;
  return {
    status: 'present',
    kind,
    aggregateRatio: aggregate,
    meanOfIndividualRates: { status: 'present', value: mean, contributingCount: included.length },
    contributingCount: included.length,
    definition: kind === 'mean_differs_from_aggregate'
      ? 'mean_of_rates weights each content item equally. aggregate_ratio divides the summed interactions by one denominator.'
      : 'mean_of_rates weights each content item equally. aggregate_ratio divides the summed interactions by one denominator.',
  };
}

function viewEngagement(items) {
  const rates = [];
  let numerator = 0;
  let denominator = 0;
  let zeroDenominators = 0;
  for (const item of items) {
    const value = interactions(item.snapshot);
    const views = item.snapshot ? usable(item.snapshot.viewCount) : null;
    if (value == null || !views) continue;
    if (views.value === 0) {
      zeroDenominators += 1;
      continue;
    }
    numerator += value;
    denominator += views.value;
    rates.push((value / views.value) * 100);
  }
  if (rates.length === 0) {
    return {
      status: zeroDenominators > 0 ? 'zero_denominator' : 'insufficient_data',
      kind: 'view_based',
      aggregateRatio: null,
      meanOfIndividualRates: null,
      contributingCount: 0,
      zeroDenominatorCount: zeroDenominators,
    };
  }
  return {
    status: 'present',
    kind: 'view_based',
    aggregateRatio: { ...rate(numerator, denominator), contributingCount: rates.length },
    meanOfIndividualRates: {
      status: 'present',
      value: rates.reduce((sum, value) => sum + value, 0) / rates.length,
      contributingCount: rates.length,
    },
    contributingCount: rates.length,
    zeroDenominatorCount: zeroDenominators,
    definition: 'mean_of_rates weights each content item equally. aggregate_ratio divides summed interactions by summed views.',
  };
}

function growth(points) {
  const series = (points || [])
    .filter((point) => point && Number.isFinite(point.value) && point.observedAt)
    .map((point) => ({ observedAt: point.observedAt, value: point.value }))
    .sort((left, right) => new Date(left.observedAt) - new Date(right.observedAt));
  if (series.length < 2) {
    return { status: 'insufficient_data', observations: series.length, series, absolute: null, percentage: null, percentageStatus: 'insufficient_data' };
  }
  const from = series[0];
  const to = series[series.length - 1];
  const absolute = to.value - from.value;
  if (from.value === 0) {
    return {
      status: 'present',
      observations: series.length,
      series,
      from,
      to,
      absolute,
      percentage: null,
      percentageStatus: 'zero_base',
      intervalMs: new Date(to.observedAt) - new Date(from.observedAt),
    };
  }
  return {
    status: 'present',
    observations: series.length,
    series,
    from,
    to,
    absolute,
    percentage: (absolute / Math.abs(from.value)) * 100,
    percentageStatus: 'present',
    intervalMs: new Date(to.observedAt) - new Date(from.observedAt),
  };
}

function metricPoints(snapshots, field) {
  return (snapshots || []).map((snapshot) => {
    const number = usable(snapshot[field]);
    return number ? { observedAt: snapshot.observedAt, value: number.value } : null;
  }).filter(Boolean);
}

module.exports = {
  AVAILABILITY,
  CONTRACT_VERSION,
  MAX_PAGE_SIZE,
  MAX_SAMPLE,
  DEFAULT_TIMEZONE,
  WEEKDAYS,
  emptyCoverage,
  usable,
  collect,
  summarize,
  engagement,
  viewEngagement,
  growth,
  metricPoints,
};
