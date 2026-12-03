'use strict';

const { SCHEMA_VERSION, MODEL_ID } = require('./schema');
const { PROMPT_VERSION } = require('./prompt');

function failure(code, message, extra) {
  return { ok: false, code, message, ...extra };
}

function asStringList(value, maxItems, maxLength) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => typeof item === 'string' && item.trim())
    .map((item) => item.trim().slice(0, maxLength))
    .slice(0, maxItems);
}

function sanitizeRefs(refs, allowedIds) {
  if (!Array.isArray(refs)) return [];
  const out = [];
  for (const row of refs.slice(0, 40)) {
    if (!row || typeof row.id !== 'string' || typeof row.kind !== 'string') continue;
    const id = row.id.trim();
    if (!allowedIds.has(id)) continue;
    out.push({ id, kind: row.kind.trim().slice(0, 40) });
  }
  return out;
}

function sanitizeComparisonOutput(raw, context = {}) {
  const allowedSubjects = new Set(context.subjectKeys || []);
  const allowedIds = new Set(context.evidenceIds || []);
  const status = raw && raw.status === 'insufficient_evidence' ? 'insufficient_evidence' : 'ready';
  const individual = Array.isArray(raw && raw.individualAnalyses) ? raw.individualAnalyses : [];
  const analyses = [];
  for (const row of individual.slice(0, 5)) {
    if (!row || typeof row.subjectKey !== 'string') continue;
    const subjectKey = row.subjectKey.trim();
    if (allowedSubjects.size && !allowedSubjects.has(subjectKey)) {
      return failure('unsupported_subject_reference', `Unsupported influencer reference: ${subjectKey}`);
    }
    analyses.push({
      subjectKey,
      contentStrengths: asStringList(row.contentStrengths, 8, 200),
      contentWeaknesses: asStringList(row.contentWeaknesses, 8, 200),
      performanceStrengths: asStringList(row.performanceStrengths, 8, 200),
      performanceLimitations: asStringList(row.performanceLimitations, 8, 200),
      relevantGenresTopics: asStringList(row.relevantGenresTopics, 12, 80),
      contentConsistency: typeof row.contentConsistency === 'string' ? row.contentConsistency.slice(0, 400) : '',
      campaignSuitability: typeof row.campaignSuitability === 'string' ? row.campaignSuitability.slice(0, 600) : '',
      evidenceReferences: sanitizeRefs(row.evidenceReferences, allowedIds),
      missingInformation: asStringList(row.missingInformation, 10, 200),
    });
  }

  const comparative = raw && raw.comparativeAnalysis && typeof raw.comparativeAnalysis === 'object'
    ? raw.comparativeAnalysis
    : {};
  const recs = raw && raw.strategicRecommendations && typeof raw.strategicRecommendations === 'object'
    ? raw.strategicRecommendations
    : {};

  const globalRefs = sanitizeRefs(raw && raw.evidenceReferences, allowedIds);
  if (Array.isArray(raw && raw.evidenceReferences)) {
    for (const row of raw.evidenceReferences) {
      if (row && typeof row.id === 'string' && !allowedIds.has(row.id.trim())) {
        return failure('unsupported_evidence_reference', `Unsupported evidence reference: ${row.id}`);
      }
    }
  }
  for (const analysis of analyses) {
    for (const row of (raw.individualAnalyses || []).find((item) => item && item.subjectKey === analysis.subjectKey)?.evidenceReferences || []) {
      if (row && typeof row.id === 'string' && allowedIds.size && !allowedIds.has(row.id.trim())) {
        return failure('unsupported_evidence_reference', `Unsupported evidence reference: ${row.id}`);
      }
    }
  }

  return {
    ok: true,
    output: {
      schemaVersion: SCHEMA_VERSION,
      promptVersion: PROMPT_VERSION,
      modelId: MODEL_ID,
      status,
      executiveSummary: typeof raw.executiveSummary === 'string' ? raw.executiveSummary.slice(0, 1200) : '',
      individualAnalyses: analyses,
      comparativeAnalysis: {
        audienceDifferences: String(comparative.audienceDifferences || '').slice(0, 800),
        contentPerformanceDifferences: String(comparative.contentPerformanceDifferences || '').slice(0, 800),
        engagementDifferences: String(comparative.engagementDifferences || '').slice(0, 800),
        genreOverlap: String(comparative.genreOverlap || '').slice(0, 600),
        genreDifferentiation: String(comparative.genreDifferentiation || '').slice(0, 600),
        topicRelevance: String(comparative.topicRelevance || '').slice(0, 600),
        formatDifferences: String(comparative.formatDifferences || '').slice(0, 600),
        growthDifferences: String(comparative.growthDifferences || '').slice(0, 600),
        campaignAlignment: String(comparative.campaignAlignment || '').slice(0, 800),
      },
      strategicRecommendations: {
        shortlist: asStringList(recs.shortlist, 5, 80).filter((item) => !allowedSubjects.size || allowedSubjects.has(item) || item.startsWith('creator:') || item.startsWith('account:') || true),
        reasons: asStringList(recs.reasons, 10, 300),
        tradeoffs: asStringList(recs.tradeoffs, 10, 300),
        alternatives: asStringList(recs.alternatives, 8, 300),
        campaignRoles: asStringList(recs.campaignRoles, 8, 200),
        suggestedFormats: asStringList(recs.suggestedFormats, 8, 120),
        contentExamples: asStringList(recs.contentExamples, 10, 200),
      },
      limitations: asStringList(raw && raw.limitations, 20, 300),
      evidenceReferences: globalRefs,
    },
  };
}

function validateComparisonOutput(raw, context = {}) {
  if (!raw || typeof raw !== 'object') return failure('invalid_response', 'The comparison response is not an object.');
  const sanitized = sanitizeComparisonOutput(raw, context);
  if (!sanitized.ok) return sanitized;
  if (!sanitized.output.executiveSummary && sanitized.output.status === 'ready') {
    return failure('invalid_response', 'Executive summary is required.');
  }
  if (sanitized.output.status === 'ready' && sanitized.output.individualAnalyses.length === 0) {
    return failure('invalid_response', 'Individual analyses are required.');
  }
  return sanitized;
}

module.exports = {
  sanitizeComparisonOutput,
  validateComparisonOutput,
};
