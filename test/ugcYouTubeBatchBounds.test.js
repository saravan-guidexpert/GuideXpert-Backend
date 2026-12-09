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

test('the dedicated YouTube genre run does nothing unless dispatch is explicitly enabled, and spends nothing', async () => {
  const { handleYouTubeGenreRequest } = require('../services/ugc/sync/scheduledHttp');
  const result = await handleYouTubeGenreRequest({ env: { NODE_ENV: 'production' } });
  assert.ok(result.body.processed === undefined || result.body.processed === 0);
  assert.notEqual(result.body.code, 'classified');
});

test('the cron is registered once, with its own path, and the dispatcher does not also classify YouTube', () => {
  const vercel = JSON.parse(fs.readFileSync(path.join(__dirname, '../vercel.json'), 'utf8'));
  const youtube = vercel.crons.filter((cron) => cron.path === '/api/cron/ugc-youtube-genres');
  assert.equal(youtube.length, 1);
  const dispatcher = fs.readFileSync(path.join(__dirname, '../services/ugc/sync/scheduledHttp.js'), 'utf8');
  const dispatchBody = dispatcher.slice(dispatcher.indexOf('async function runDispatchRequest'));
  assert.equal(dispatchBody.includes('runYouTubeClassification'), false, 'one scheduling architecture only');
});
