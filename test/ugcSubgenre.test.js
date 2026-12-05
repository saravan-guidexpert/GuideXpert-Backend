'use strict';

const assert = require('node:assert/strict');
const { describe, test } = require('node:test');

const { PROMPT_VERSION, SYSTEM_PROMPT } = require('../services/ugc/classification/prompt');
const { OUTPUT_SCHEMA_VERSION, ACCEPTED_SCHEMA_VERSIONS, TAXONOMY_VERSION } = require('../services/ugc/classification/taxonomy');
const { buildEvidence } = require('../services/ugc/classification/evidence');
const { mockClassify } = require('../services/ugc/classification/gemini');
const { validateClassification, sanitizeClassification } = require('../services/ugc/classification/validate');
const UgcContentClassification = require('../models/UgcContentClassification');

function evidence() {
  return buildEvidence({ platform: 'instagram', platformContentId: 'sub-1', caption: 'A Python tutorial for beginners learning to code today' }).evidence;
}

describe('subgenre', () => {
  test('the prompt and schema versions moved and the taxonomy did not', () => {
    assert.equal(PROMPT_VERSION, 'ugc-genre-prompt-4');
    assert.equal(OUTPUT_SCHEMA_VERSION, 'ugc-classification-2');
    assert.equal(TAXONOMY_VERSION, 'ugc-genres-1');
    assert.match(SYSTEM_PROMPT, /subgenre/);
    assert.ok(ACCEPTED_SCHEMA_VERSIONS.includes('ugc-classification-1'), 'earlier payloads still validate');
  });

  test('a model output with a subgenre validates, and a version 1 payload without one still does', () => {
    const base = sanitizeClassification({ ...mockClassify(evidence()), subgenre: '  Python for beginners  ' });
    assert.equal(base.subgenre, 'Python for beginners');
    assert.equal(validateClassification(base, evidence()).ok, true);
    const legacy = { ...mockClassify(evidence()), schemaVersion: 'ugc-classification-1' };
    delete legacy.subgenre;
    assert.equal(validateClassification(sanitizeClassification(legacy), evidence()).ok, true);
    assert.equal(validateClassification(sanitizeClassification({ ...legacy, subgenre: null }), evidence()).ok, true);
  });

  test('an oversized, non-string or sensitive subgenre is rejected', () => {
    const output = mockClassify(evidence());
    for (const subgenre of ['x'.repeat(101), 42, { a: 1 }]) {
      const result = validateClassification(sanitizeClassification({ ...output, subgenre }), evidence());
      assert.equal(result.ok, false, JSON.stringify(subgenre).slice(0, 20));
    }
    const sensitive = validateClassification(sanitizeClassification({ ...output, subgenre: 'Hindu devotional songs' }), evidence());
    assert.equal(sensitive.ok, false);
  });

  test('stored rows keep working: the field defaults to null and nothing reclassifies old posts', () => {
    const row = new UgcContentClassification({});
    assert.equal(row.subgenre, null);
    assert.equal(row.detailedGenre, null);
  });
});
