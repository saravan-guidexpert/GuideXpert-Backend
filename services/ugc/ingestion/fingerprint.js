'use strict';

const crypto = require('crypto');

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value == null ? null : value);
}

function fingerprintResult(result) {
  return crypto.createHash('sha256').update(stable(result == null ? null : result)).digest('hex');
}

module.exports = { fingerprintResult };
