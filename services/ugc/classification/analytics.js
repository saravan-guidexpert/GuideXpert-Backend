'use strict';

const { summarize, viewEngagement } = require('../analytics/metrics');
const { emptyActivity, validTimeZone, zonedParts } = require('../analytics/time');
const { UNCLASSIFIED, isAssignableGenre } = require('./taxonomy');

const MIN_DOMINANT_SAMPLE = 5;

function metric(availability, value = null) {
  return { value, availability };
}

function dedupe(items) {
  const byContent = new Map();
  for (const item of items || []) {
    const id = String(item.contentId);
    const current = byContent.get(id);
    if (!current || (item.classification && item.classification.active && !current.classification?.active)) byContent.set(id, item);
  }
  return [...byContent.values()];
}

function genreOf(item) {
  const classification = item.classification;
  if (!classification || classification.reviewStatus === 'rejected' || classification.active === false) return null;
  if (classification.status === 'insufficient_evidence' || classification.primaryGenre === UNCLASSIFIED.id) return UNCLASSIFIED.id;
  return isAssignableGenre(classification.primaryGenre) ? classification.primaryGenre : null;
}

function distribution(counts, denominator) {
  return Object.entries(counts).map(([genre, count]) => ({
    genre,
    count,
    percentage: denominator === 0 ? null : (count / denominator) * 100,
  })).sort((left, right) => right.count - left.count || left.genre.localeCompare(right.genre));
}

function posting(items, timeZone) {
  const activity = emptyActivity();
  const stamps = [];
  for (const item of items) {
    if (!item.publishedAt) continue;
    const parts = zonedParts(item.publishedAt, timeZone);
    const day = activity.weekdays.find((row) => row.weekday === parts.weekday);
    const hour = activity.hours.find((row) => row.hour === parts.hour);
    if (day) day.count += 1;
    if (hour) hour.count += 1;
    stamps.push(new Date(item.publishedAt));
  }
  stamps.sort((left, right) => left - right);
  return {
    count: stamps.length,
    earliest: stamps[0] ? stamps[0].toISOString() : null,
    latest: stamps.length ? stamps[stamps.length - 1].toISOString() : null,
    weekdays: activity.weekdays,
    hours: activity.hours,
  };
}

function performance(items) {
  const likes = [];
  const comments = [];
  const views = [];
  for (const item of items) {
    const snapshot = item.snapshot || {};
    likes.push(snapshot.likeCount || metric('missing'));
    comments.push(snapshot.commentCount || metric('missing'));
    views.push(snapshot.viewCount || metric('missing'));
  }
  return {
    likes: summarize(likes),
    comments: summarize(comments),
    views: summarize(views),
    engagement: viewEngagement(items.map((item) => ({ snapshot: item.snapshot }))),
  };
}

function readGenreAnalytics(input = {}) {
  const timeZone = input.timeZone || 'Asia/Kolkata';
  if (!validTimeZone(timeZone)) return { ok: false, code: 'invalid_timezone' };
  const items = dedupe(input.items);
  const accepted = items.filter((item) => genreOf(item));
  const classified = accepted.filter((item) => genreOf(item) !== UNCLASSIFIED.id);
  const unclassified = accepted.filter((item) => genreOf(item) === UNCLASSIFIED.id);
  const rejected = items.filter((item) => item.classification && item.classification.reviewStatus === 'rejected').length;
  const reviewed = accepted.filter((item) => item.classification.reviewStatus && item.classification.reviewStatus !== 'unreviewed').length;
  const primaryCounts = {};
  const secondaryCounts = {};
  for (const item of classified) {
    primaryCounts[item.classification.primaryGenre] = (primaryCounts[item.classification.primaryGenre] || 0) + 1;
    for (const genre of item.classification.secondaryGenres || []) {
      if (isAssignableGenre(genre)) secondaryCounts[genre] = (secondaryCounts[genre] || 0) + 1;
    }
  }
  const leading = distribution(primaryCounts, classified.length)[0] || null;
  const groups = new Map();
  for (const item of classified) {
    const genre = item.classification.primaryGenre;
    if (!groups.has(genre)) groups.set(genre, []);
    groups.get(genre).push(item);
  }
  return {
    ok: true,
    contractVersion: 1,
    scope: 'canonical_content',
    coverage: {
      content: items.length,
      classified: classified.length,
      unclassified: unclassified.length,
      rejected,
      reviewed,
      unreviewed: accepted.length - reviewed,
    },
    primaryDistribution: distribution(primaryCounts, classified.length),
    secondaryDistribution: {
      overlap: true,
      note: 'Secondary percentages use classified content as the denominator and can sum above 100 percent.',
      items: distribution(secondaryCounts, classified.length),
    },
    dominant: leading ? {
      genre: leading.genre,
      count: leading.count,
      percentage: leading.percentage,
      status: classified.length >= (input.minSample || MIN_DOMINANT_SAMPLE) ? 'present' : 'insufficient_sample',
      classifiedCount: classified.length,
      minimumSample: input.minSample || MIN_DOMINANT_SAMPLE,
    } : {
      genre: null,
      count: 0,
      percentage: null,
      status: 'insufficient_sample',
      classifiedCount: 0,
      minimumSample: input.minSample || MIN_DOMINANT_SAMPLE,
    },
    genres: [...groups.entries()].map(([genre, rows]) => ({
      genre,
      content: rows.length,
      performance: performance(rows),
      posting: posting(rows, timeZone),
    })),
  };
}

function postingFrequency(posting) {
  if (!posting || posting.count < 2 || !posting.earliest || !posting.latest) {
    return { status: 'insufficient_data', postsPerWeek: null, sample: posting ? posting.count : 0 };
  }
  const span = new Date(posting.latest).getTime() - new Date(posting.earliest).getTime();
  const weeks = Math.max(span / (7 * 24 * 60 * 60 * 1000), 1 / 7);
  return { status: 'present', postsPerWeek: posting.count / weeks, sample: posting.count };
}

function compareGenreCoverage(rows) {
  const prepared = (rows || []).map((row) => {
    const report = row.report || row;
    const genres = (report.primaryDistribution || [])
      .map((item) => item.genre)
      .filter((genre) => genre && genre !== UNCLASSIFIED.id);
    return { subject: row.subject || null, genres, report };
  });
  const shared = prepared.reduce((intersection, row, index) => {
    const set = new Set(row.genres);
    if (index === 0) return set;
    return new Set([...intersection].filter((genre) => set.has(genre)));
  }, new Set());
  return {
    sharedGenres: [...shared].sort(),
    distinctGenres: prepared.map((row) => ({
      subject: row.subject,
      genres: row.genres.filter((genre) => !shared.has(genre)).sort(),
    })),
    coverage: prepared.map((row) => ({
      subject: row.subject,
      content: row.report.coverage ? row.report.coverage.content : 0,
      classified: row.report.coverage ? row.report.coverage.classified : 0,
      status: row.report.dominant ? row.report.dominant.status : 'insufficient_sample',
    })),
    comparablePerformance: [...shared].sort().map((genre) => ({
      genre,
      winner: null,
      subjects: prepared.map((row) => {
        const match = (row.report.genres || []).find((item) => item.genre === genre);
        const content = match ? match.content : 0;
        return {
          subject: row.subject,
          content,
          sampleStatus: content >= MIN_DOMINANT_SAMPLE ? 'comparable' : 'insufficient_sample',
        };
      }),
    })),
    overallWinner: null,
    sampleNote: 'No overall winner is calculated from unequal samples.',
  };
}

module.exports = { readGenreAnalytics, MIN_DOMINANT_SAMPLE, postingFrequency, compareGenreCoverage };
