'use strict';

function publicField(metric, options = {}) {
  if (!metric) {
    return { value: null, availability: 'missing' };
  }
  if (metric.availability === 'hidden') return { value: null, availability: 'hidden' };
  if (metric.availability === 'unsupported') return { value: null, availability: 'unsupported' };
  if (metric.availability === 'invalid') return { value: null, availability: 'missing' };
  if (metric.availability === 'unavailable') return { value: null, availability: 'missing' };
  if (metric.value === 0 && (metric.availability === 'present' || options.zero)) {
    return { value: 0, availability: 'zero' };
  }
  if (metric.value == null || metric.availability === 'missing' || metric.availability === 'null_from_provider') {
    return { value: null, availability: 'missing' };
  }
  return { value: metric.value, availability: 'present' };
}

function stringId(metric) {
  const field = publicField(metric);
  if (field.value == null) return field;
  if (typeof field.value === 'number') {
    if (!Number.isSafeInteger(field.value)) return { value: null, availability: 'missing' };
    return { value: String(field.value), availability: 'present' };
  }
  return { value: String(field.value), availability: field.availability };
}

module.exports = { publicField, stringId };
