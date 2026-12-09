'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { boundedInt, DEFAULT_BATCH, MAX_BATCH, runYouTubeClassification } = require('../services/ugc/classification/youtubeQueue');

test('batch size is configurable but always bounded and falls back safely', () => {
  assert.equal(boundedInt(undefined, DEFAULT_BATCH, MAX_BATCH), DEFAULT_BATCH);
  assert.equal(boundedInt('3', DEFAULT_BATCH, MAX_BATCH), 3);
  assert.equal(boundedInt('9999', DEFAULT_BATCH, MAX_BATCH), MAX_BATCH);
  assert.equal(boundedInt('0', DEFAULT_BATCH, MAX_BATCH), DEFAULT_BATCH);
  assert.equal(boundedInt('-4', DEFAULT_BATCH, MAX_BATCH), DEFAULT_BATCH);
  assert.equal(boundedInt('abc', DEFAULT_BATCH, MAX_BATCH), DEFAULT_BATCH);
});

test('an unapproved environment queues and processes nothing, whatever the batch setting', async () => {
  const result = await runYouTubeClassification({ env: { UGC_YOUTUBE_GENRE_BATCH: '4' }, limit: 4 });
  assert.equal(result.processed, 0);
  assert.equal(result.queued, 0);
  assert.equal(result.code, 'youtube_categorization_unavailable');
});

test('the dispatcher no longer alternates YouTube with another slot and does not skip Instagram when YouTube ran', () => {
  const source = fs.readFileSync(path.join(__dirname, '../services/ugc/sync/scheduledHttp.js'), 'utf8');
  assert.equal(source.includes('% 2 === 0'), false);
  assert.equal(source.includes('!youtubeGenre?.processed'), false);
});
