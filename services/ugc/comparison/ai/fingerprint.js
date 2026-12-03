'use strict';

const { fingerprintResult } = require('../../ingestion/fingerprint');
const { PROMPT_VERSION } = require('./prompt');
const { SCHEMA_VERSION } = require('./schema');

function sortedSubjects(subjects) {
  return (subjects || [])
    .map((row) => ({ type: row.type, id: String(row.id) }))
    .sort((a, b) => `${a.type}:${a.id}`.localeCompare(`${b.type}:${b.id}`));
}

function buildComparisonFingerprint(parts = {}) {
  return fingerprintResult({
    subjects: sortedSubjects(parts.subjects),
    scope: parts.scope || 'operational',
    objective: parts.objective || null,
    requirements: parts.requirements == null ? null : parts.requirements,
    period: parts.period || null,
    metricsDigest: parts.metricsDigest || null,
    evidenceDigest: parts.evidenceDigest || null,
    promptVersion: parts.promptVersion || PROMPT_VERSION,
    schemaVersion: parts.schemaVersion || SCHEMA_VERSION,
  });
}

module.exports = {
  sortedSubjects,
  buildComparisonFingerprint,
};
