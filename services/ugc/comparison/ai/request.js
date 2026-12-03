'use strict';

const { UgcError } = require('../../errors');

const OBJECTIVES = [
  'overall_performance',
  'content_genre_relevance',
  'engagement_growth',
  'brand_awareness',
  'product_promotion',
  'educational_campaigns',
  'engineering_admissions',
  'collaboration_suitability',
  'custom',
];

const BODY_KEYS = new Set([
  'subjects',
  'objective',
  'requirements',
  'ownership',
  'timezone',
  'platform',
  'format',
  'publishedFrom',
  'publishedTo',
  'observedAt',
]);

const REQUIREMENT_KEYS = new Set([
  'campaignDescription',
  'desiredGenres',
  'desiredTopics',
  'desiredLanguage',
  'preferredFormat',
  'targetPerformance',
  'constraints',
  'budget',
]);

function tokens(value) {
  if (Array.isArray(value)) return value.flatMap(tokens);
  if (typeof value !== 'string') throw new UgcError('invalid_request', 400, 'The comparison request is not valid.');
  return value.split(',').map((item) => item.trim()).filter(Boolean);
}

function subjectToken(token) {
  const divider = token.indexOf(':');
  const type = divider === -1 ? '' : token.slice(0, divider);
  const id = divider === -1 ? '' : token.slice(divider + 1);
  if ((type !== 'creator' && type !== 'account') || !id || id.includes(':')) {
    throw new UgcError('invalid_request', 400, 'Each comparison subject must be a creator or account id.');
  }
  return { type, id };
}

function normalizeRequirements(requirements) {
  if (requirements == null) return null;
  if (typeof requirements !== 'object' || Array.isArray(requirements)) {
    throw new UgcError('invalid_request', 400, 'Campaign requirements must be an object.');
  }
  const out = {};
  for (const key of Object.keys(requirements)) {
    if (!REQUIREMENT_KEYS.has(key)) {
      throw new UgcError('invalid_request', 400, 'The comparison request contains a field that cannot be written.');
    }
    const value = requirements[key];
    if (value == null || value === '') continue;
    if (Array.isArray(value)) {
      out[key] = value.map((item) => String(item).trim()).filter(Boolean).slice(0, 12).sort();
      continue;
    }
    if (typeof value === 'number') {
      out[key] = value;
      continue;
    }
    if (typeof value !== 'string') {
      throw new UgcError('invalid_request', 400, 'The comparison request is not valid.');
    }
    out[key] = value.trim().slice(0, key === 'campaignDescription' ? 800 : 200);
  }
  return Object.keys(out).length ? out : null;
}

function parseAiComparisonBody(body) {
  const input = body || {};
  for (const key of Object.keys(input)) {
    if (!BODY_KEYS.has(key)) {
      throw new UgcError('invalid_request', 400, 'The comparison request contains a field that cannot be written.');
    }
  }
  if (input.provider || input.model || input.budgetCeiling || input.live || input.enabled) {
    throw new UgcError('invalid_request', 400, 'Client provider, model, and budget fields cannot bypass server policy.');
  }
  if (!OBJECTIVES.includes(input.objective)) {
    throw new UgcError('invalid_request', 400, 'A supported comparison objective is required.');
  }
  const subjects = [];
  if (Array.isArray(input.subjects)) {
    for (const row of input.subjects) {
      if (row && typeof row === 'object' && row.type && row.id) {
        subjects.push(subjectToken(`${row.type}:${row.id}`));
      } else if (typeof row === 'string') {
        subjects.push(subjectToken(row));
      } else {
        throw new UgcError('invalid_request', 400, 'Each comparison subject must be a creator or account id.');
      }
    }
  } else if (typeof input.subjects === 'string') {
    subjects.push(...tokens(input.subjects).map(subjectToken));
  } else {
    throw new UgcError('invalid_request', 400, 'Comparison subjects are required.');
  }
  const filters = {};
  for (const key of ['ownership', 'timezone', 'platform', 'format', 'publishedFrom', 'publishedTo', 'observedAt']) {
    if (typeof input[key] === 'string' && input[key].trim()) filters[key] = input[key].trim();
  }
  return {
    subjects,
    objective: input.objective,
    requirements: normalizeRequirements(input.requirements),
    ...filters,
  };
}

module.exports = {
  OBJECTIVES,
  normalizeRequirements,
  parseAiComparisonBody,
};
