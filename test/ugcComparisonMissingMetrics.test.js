'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { assembleComparisonEvidence } = require('../services/ugc/comparison/ai/evidence');

function build(metrics, topContent = []) {
  return assembleComparisonEvidence({
    comparisonReport: {
      subjects: [{ key: 's1', accounts: [{ id: 'a1', platform: 'instagram', metrics, topContent }] }],
      filters: {},
      comparedAt: '2026-12-04T00:00:00.000Z',
    },
    objective: 'compare',
    subjects: [{ type: 'creator', id: 'abc' }],
  });
}

const slice = (result, metricId) => result.package.evidence.find((row) => row.id === `metric:s1:${metricId}`);

test('missing, undefined, NaN and absent metrics are null in evidence, never zero', () => {
  const result = build({
    engagement: { status: 'insufficient_data', value: null, contributingCount: 0 },
    avgViews: { status: 'unavailable' },
    growth: { status: 'present', value: Number.NaN },
    reach: undefined,
  });
  for (const id of ['engagement', 'avgViews', 'growth', 'reach']) {
    const row = slice(result, id);
    assert.ok(row, id);
    assert.equal(row.value, null, `${id} must stay null`);
    assert.notEqual(row.value, 0);
  }
  assert.equal(slice(result, 'reach').status, 'missing');
});

test('a genuine zero stays zero and is distinguishable from missing', () => {
  const result = build({ likes: { status: 'present', value: 0, contributingCount: 3 }, views: { status: 'unavailable' } });
  assert.equal(slice(result, 'likes').value, 0);
  assert.equal(slice(result, 'views').value, null);
});

test('post counts missing from a snapshot stay null', () => {
  const result = build({}, [{ contentId: 'c1', likes: 0, comments: undefined, views: null }]);
  const post = result.package.evidence.find((row) => row.kind === 'post');
  assert.equal(post.likes, 0);
  assert.equal(post.comments, null);
  assert.equal(post.views, null);
});
