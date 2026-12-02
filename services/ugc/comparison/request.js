'use strict';

const { UgcError } = require('../errors');

const FILTERS = ['ownership', 'timezone', 'platform', 'format', 'publishedFrom', 'publishedTo', 'observedAt'];

function tokens(value) {
  if (Array.isArray(value)) return value.flatMap(tokens);
  if (typeof value !== 'string') throw new UgcError('invalid_request', 400, 'The comparison query is not valid.');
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

function parseComparisonQuery(query) {
  const input = {};
  const subjects = [];
  for (const [key, value] of Object.entries(query || {})) {
    if (key === 'subjects') {
      subjects.push(...tokens(value).map(subjectToken));
      continue;
    }
    if (!FILTERS.includes(key)) {
      throw new UgcError('invalid_request', 400, 'The comparison query is not valid.');
    }
    if (typeof value !== 'string' || value.trim() === '') {
      throw new UgcError('invalid_request', 400, 'The comparison query is not valid.');
    }
    input[key] = value.trim();
  }
  return { ...input, subjects };
}

module.exports = { parseComparisonQuery };
