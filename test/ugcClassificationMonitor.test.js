'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { summarizeClassification } = require('../services/ugc/historical/classificationMonitor');

describe('classification monitor counts', () => {
  it('counts distinct posts and drops a failed attempt after a stored classification', () => {
    const summary = summarizeClassification({
      eligible: 4,
      authorizationStatus: 'not_authorized',
      classifications: [
        { contentId: 'a', status: 'classified', reviewRequired: false },
        { contentId: 'b', status: 'review_required', reviewRequired: true },
        { contentId: 'c', status: 'insufficient_evidence', reviewRequired: false },
      ],
      attempts: [
        { contentId: 'a', status: 'failed' },
        { contentId: 'd', status: 'processing' },
      ],
    });
    assert.equal(summary.classified, 1);
    assert.equal(summary.reviewRequired, 1);
    assert.equal(summary.insufficientEvidence, 1);
    assert.equal(summary.failed, 0);
    assert.equal(summary.processing, 1);
    assert.equal(summary.unclassified, 0);
    assert.equal(summary.percent, null);
  });

  it('reports a processed percentage only when classification is authorized', () => {
    const summary = summarizeClassification({
      eligible: 2,
      authorizationStatus: 'authorized',
      classifications: [{ contentId: 'a', status: 'classified' }],
      attempts: [{ contentId: 'b', status: 'failed' }],
    });
    assert.equal(summary.processed, 2);
    assert.equal(summary.percent, 100);
    assert.equal(summary.classified, 1);
    assert.equal(summary.failed, 1);
  });
});
