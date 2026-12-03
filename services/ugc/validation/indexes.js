'use strict';

const { INDEXES: CREATOR_INDEXES } = require('../../../scripts/ensureUgcCreatorIndexes');
const { INDEXES: EXECUTION_INDEXES } = require('../../../scripts/ensureUgcExecutionIndexes');
const { INDEXES: CONTENT_INDEXES } = require('../../../scripts/ensureUgcContentIndexes');
const { INDEXES: SYNC_INDEXES } = require('../../../scripts/ensureUgcSyncIndexes');

const REQUIRED = CREATOR_INDEXES.concat(EXECUTION_INDEXES, CONTENT_INDEXES, SYNC_INDEXES);

function sameKey(left, right) {
  const leftNames = Object.keys(left || {});
  const rightNames = Object.keys(right || {});
  if (leftNames.length !== rightNames.length) return false;
  return leftNames.every((name, index) => name === rightNames[index] && Number(left[name]) === Number(right[name]));
}

function sameSet(left, right) {
  const a = Array.isArray(left) ? left : [];
  const b = Array.isArray(right) ? right : [];
  return a.length === b.length && a.every((value) => b.includes(value));
}

function partialMatches(actual, expected) {
  if (!expected) return !actual;
  if (!actual) return false;
  if (expected.providerRunId) return Boolean(actual.providerRunId && actual.providerRunId.$type === 'string');
  if (expected.identityStatus) {
    return actual.identityStatus === 'verified'
      && actual.platformAccountId
      && actual.platformAccountId.$type === 'string';
  }
  const expectedStatuses = expected.status && expected.status.$in;
  const actualStatuses = actual.status && actual.status.$in;
  return sameSet(actualStatuses, expectedStatuses);
}

function matches(existing, spec) {
  if (!existing || existing.name !== spec.name || !sameKey(existing.key, spec.keys)) return false;
  if ((spec.options.unique === true) !== (existing.unique === true)) return false;
  return partialMatches(existing.partialFilterExpression, spec.options.partialFilterExpression);
}

async function verifyRequiredIndexes(db) {
  const missing = [];
  const names = [];
  for (const spec of REQUIRED) {
    const found = await db.listCollections({ name: spec.collection }).toArray();
    const indexes = found.length === 0 ? [] : await db.collection(spec.collection).indexes();
    const existing = indexes.find((index) => index.name === spec.name);
    if (!matches(existing, spec)) missing.push(spec.name);
    else names.push(spec.name);
  }
  return { ok: missing.length === 0, names, missing };
}

module.exports = { verifyRequiredIndexes, REQUIRED };
