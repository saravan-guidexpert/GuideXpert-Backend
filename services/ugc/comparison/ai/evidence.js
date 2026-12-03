'use strict';

const { fingerprintResult } = require('../../ingestion/fingerprint');
const { sortedSubjects } = require('./fingerprint');

const MEDIA_URL_KEYS = new Set([
  'url', 'mediaUrl', 'videoUrl', 'imageUrl', 'thumbnailUrl', 'signedUrl', 'downloadUrl', 'cdnUrl', 'permalink',
]);

function scrub(value, depth = 0) {
  if (depth > 8 || value == null) return value == null ? null : value;
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => scrub(item, depth + 1));
  if (typeof value !== 'object') {
    if (typeof value === 'string') {
      if (/^https?:\/\//i.test(value)) return '[redacted_url]';
      return value.slice(0, 400);
    }
    return value;
  }
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (MEDIA_URL_KEYS.has(key)) continue;
    out[key] = scrub(item, depth + 1);
  }
  return out;
}

function metricSlice(metric, subjectKey, metricId) {
  if (!metric || typeof metric !== 'object') {
    return {
      id: `metric:${subjectKey}:${metricId}`,
      kind: 'metric',
      metricId,
      status: 'missing',
      value: null,
      contributingCount: null,
    };
  }
  return {
    id: `metric:${subjectKey}:${metricId}`,
    kind: 'metric',
    metricId,
    status: metric.status || metric.availability || 'missing',
    value: Number.isFinite(metric.value) ? metric.value : null,
    contributingCount: metric.contributingCount == null ? null : metric.contributingCount,
    platform: metric.platform || null,
  };
}

function accountMetrics(account, subjectKey) {
  const metrics = account && account.metrics ? account.metrics : {};
  return Object.keys(metrics).slice(0, 40).map((metricId) => metricSlice(metrics[metricId], subjectKey, metricId));
}

function topPosts(account, subjectKey) {
  const rows = Array.isArray(account && account.topContent) ? account.topContent : [];
  return rows.slice(0, 3).map((row, index) => {
    const contentId = String(row.contentId || row.id || `${subjectKey}:top:${index}`);
    return {
      id: `post:${contentId}`,
      kind: 'post',
      contentId,
      subjectKey,
      likes: row.likes == null ? null : row.likes,
      comments: row.comments == null ? null : row.comments,
      views: row.views == null ? null : row.views,
      captionExcerpt: typeof row.caption === 'string' ? row.caption.slice(0, 160) : (typeof row.title === 'string' ? row.title.slice(0, 160) : null),
      publishedAt: row.publishedAt || null,
    };
  });
}

function genreEvidence(subject, genresPayload) {
  const subjectKey = subject.key;
  const items = [];
  const coverage = genresPayload && genresPayload.subjects
    ? genresPayload.subjects.find((row) => row.subject === subjectKey || row.key === subjectKey)
    : null;
  const dominant = coverage && coverage.dominant && coverage.dominant.genre
    ? coverage.dominant.genre
    : null;
  if (dominant) {
    items.push({
      id: `genre:${subjectKey}:${dominant}`,
      kind: 'genre',
      subjectKey,
      genre: dominant,
      role: 'dominant',
    });
  }
  const secondary = coverage && Array.isArray(coverage.secondary)
    ? coverage.secondary
    : [];
  for (const row of secondary.slice(0, 5)) {
    const genre = row.genre || row;
    if (!genre) continue;
    items.push({
      id: `genre:${subjectKey}:${genre}`,
      kind: 'genre',
      subjectKey,
      genre,
      role: 'secondary',
    });
  }
  return items;
}

function sanitizeRequirements(requirements) {
  if (!requirements || typeof requirements !== 'object') return null;
  const out = {};
  if (typeof requirements.campaignDescription === 'string') {
    out.campaignDescription = `[untrusted] ${requirements.campaignDescription.trim().slice(0, 800)}`;
  }
  for (const key of ['desiredGenres', 'desiredTopics', 'constraints']) {
    if (Array.isArray(requirements[key])) {
      out[key] = requirements[key].map((item) => String(item).slice(0, 80)).filter(Boolean).slice(0, 12).sort();
    }
  }
  if (typeof requirements.desiredLanguage === 'string') out.desiredLanguage = requirements.desiredLanguage.trim().slice(0, 40);
  if (typeof requirements.preferredFormat === 'string') out.preferredFormat = requirements.preferredFormat.trim().slice(0, 40);
  if (typeof requirements.targetPerformance === 'string') out.targetPerformance = requirements.targetPerformance.trim().slice(0, 200);
  if (typeof requirements.budget === 'string' || typeof requirements.budget === 'number') {
    out.budget = String(requirements.budget).slice(0, 40);
  }
  return out;
}

function assembleComparisonEvidence(input = {}) {
  const report = input.comparisonReport || {};
  const subjects = Array.isArray(report.subjects) ? report.subjects : [];
  const evidenceSubjects = [];
  const evidenceItems = [];
  const metricsDigest = [];

  const orderedSubjects = subjects.slice().sort((left, right) => String(left.key || '').localeCompare(String(right.key || '')));
  for (const subject of orderedSubjects) {
    const subjectKey = subject.key;
    const accounts = Array.isArray(subject.accounts) ? subject.accounts : [];
    const account = accounts[0] || {};
    const metrics = accountMetrics(account, subjectKey);
    const posts = topPosts(account, subjectKey);
    const genres = genreEvidence(subject, report.genres);
    metricsDigest.push({
      subjectKey,
      metrics: metrics.map((row) => ({
        metricId: row.metricId,
        status: row.status,
        value: row.value,
        contributingCount: row.contributingCount,
      })),
    });
    evidenceItems.push(...metrics, ...posts, ...genres);
    evidenceSubjects.push({
      subjectKey,
      type: subject.type,
      creatorId: subject.creator && subject.creator.id ? String(subject.creator.id) : null,
      displayName: subject.creator && subject.creator.displayName ? String(subject.creator.displayName).slice(0, 80) : null,
      platform: subject.platform || (account.platform || null),
      accountId: account.id || null,
      handle: account.handle && account.handle.value ? String(account.handle.value).slice(0, 80) : null,
      observedAt: account.observedAt || null,
      classificationCoverage: account.coverage || (report.genres && report.genres.availability) || null,
      postingLabel: account.posting && account.posting.label ? account.posting.label : null,
      formats: Array.isArray(account.formats) ? account.formats.slice(0, 8) : [],
      missingNotes: [
        report.genres && report.genres.availability !== 'present' ? 'content_intelligence_missing_or_incomplete' : null,
        account.metrics && account.metrics.followers && account.metrics.followers.status === 'missing' ? 'followers_missing' : null,
      ].filter(Boolean),
    });
  }

  const requirements = sanitizeRequirements(input.requirements);
  const packageBody = {
    objective: input.objective,
    requirements,
    period: {
      publishedFrom: report.filters && report.filters.publishedFrom || null,
      publishedTo: report.filters && report.filters.publishedTo || null,
      observedAt: report.filters && report.filters.observedAt || null,
    },
    subjects: evidenceSubjects,
    evidence: evidenceItems.slice(0, 120),
    sharedContentIds: report.sharedContent && Array.isArray(report.sharedContent.contentIds)
      ? report.sharedContent.contentIds.slice(0, 10).map(String)
      : [],
    warnings: Array.isArray(report.warnings) ? report.warnings.slice(0, 12).map((row) => ({
      code: row.code || null,
      message: String(row.message || '').slice(0, 200),
    })) : [],
    dataFreshness: report.comparedAt || null,
    sampleNote: 'Evidence uses the stored collected sample only. Zero is distinct from missing.',
    youtubePolicyNote: report.youtubePolicy ? 'YouTube derived analytics may be withheld.' : null,
    noMediaDownload: true,
    noTranscription: true,
    noReclassification: true,
  };

  return {
    package: scrub(packageBody),
    metricsDigest,
    evidenceDigest: fingerprintResult({
      subjects: sortedSubjects(input.subjects || subjects.map((row) => {
        const [type, id] = String(row.key || '').split(':');
        return { type, id };
      })),
      metrics: metricsDigest,
      evidenceIds: evidenceItems.map((row) => row.id).sort(),
    }),
    evidenceIds: evidenceItems.map((row) => row.id),
    subjectKeys: evidenceSubjects.map((row) => row.subjectKey),
  };
}

function listEvidenceIds(pkg) {
  if (pkg && Array.isArray(pkg.evidenceIds)) return pkg.evidenceIds;
  if (pkg && pkg.package && Array.isArray(pkg.package.evidence)) {
    return pkg.package.evidence.map((row) => row.id);
  }
  return [];
}

function authoritativeMetrics(pkg) {
  return (pkg && pkg.metricsDigest) || [];
}

module.exports = {
  assembleComparisonEvidence,
  listEvidenceIds,
  authoritativeMetrics,
  sanitizeRequirements,
};
