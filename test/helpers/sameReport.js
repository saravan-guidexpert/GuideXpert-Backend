'use strict';

// Deep equality for analytics reports, except that two numbers may differ in their last bits. MongoDB's $group emits
// groups in no particular order, so a mean of fractional rates summed in that order and the same mean summed in a
// fixed order can differ by an ulp or two. Everything else must match exactly: keys, types, strings, dates, ids.

const assert = require('node:assert/strict');

function same(actual, expected, path, failures) {
  if (failures.length > 5) return;
  if (typeof actual === 'number' && typeof expected === 'number') {
    const close = actual === expected || Math.abs(actual - expected) <= 1e-9 * Math.max(1, Math.abs(actual), Math.abs(expected));
    if (!close) failures.push(`${path}: ${actual} !== ${expected}`);
    return;
  }
  if (actual instanceof Date || expected instanceof Date) {
    if (!(actual instanceof Date && expected instanceof Date && actual.getTime() === expected.getTime())) failures.push(`${path}: ${actual} !== ${expected}`);
    return;
  }
  if (actual && expected && actual._bsontype && expected._bsontype) {
    if (actual._bsontype !== expected._bsontype || String(actual) !== String(expected)) failures.push(`${path}: ${actual} !== ${expected}`);
    return;
  }
  if (Array.isArray(actual) || Array.isArray(expected)) {
    if (!Array.isArray(actual) || !Array.isArray(expected) || actual.length !== expected.length) {
      failures.push(`${path}: array length ${actual?.length} !== ${expected?.length}`);
      return;
    }
    actual.forEach((item, index) => same(item, expected[index], `${path}[${index}]`, failures));
    return;
  }
  if (actual && expected && typeof actual === 'object' && typeof expected === 'object') {
    const keys = [...new Set([...Object.keys(actual), ...Object.keys(expected)])];
    for (const key of keys) {
      if (!Object.hasOwn(actual, key) || !Object.hasOwn(expected, key)) failures.push(`${path}.${key}: present only in ${Object.hasOwn(actual, key) ? 'actual' : 'expected'}`);
      else same(actual[key], expected[key], `${path}.${key}`, failures);
    }
    return;
  }
  if (!Object.is(actual, expected)) failures.push(`${path}: ${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`);
}

function assertSameReport(actual, expected, message) {
  const failures = [];
  same(actual, expected, '$', failures);
  assert.ok(failures.length === 0, `${message}\n${failures.join('\n')}`);
}

module.exports = { assertSameReport };
