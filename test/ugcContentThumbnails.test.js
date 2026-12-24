'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const sharp = require('sharp');
const { MongoMemoryServer } = require('mongodb-memory-server');
const UgcContentThumbnail = require('../models/UgcContentThumbnail');
const { captureThumbnails, signedThumbnailPath, validSignature } = require('../services/ugc/media/thumbnailStore');
const { loadThumbnails } = require('../services/ugc/classification/reviewPreview');

const NOW = new Date('2026-12-24T12:00Z');
const expiredLink = `https://scontent.cdninstagram.com/a.jpg?oe=${Math.floor((NOW.getTime() - 86400000) / 1000).toString(16)}`;
const freshLink = `https://scontent.cdninstagram.com/a.jpg?oe=${Math.floor((NOW.getTime() + 86400000) / 1000).toString(16)}`;

test('a post image is saved while its link works and shown after the link expires', async (t) => {
  const previous = process.env.ADMIN_JWT_SECRET;
  process.env.ADMIN_JWT_SECRET = 'thumbnail-test-secret';
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { dbName: 'ugc_thumbnails' });
  t.after(async () => {
    await mongoose.disconnect(); await mongo.stop();
    if (previous === undefined) delete process.env.ADMIN_JWT_SECRET; else process.env.ADMIN_JWT_SECRET = previous;
  });
  const content = { _id: new mongoose.Types.ObjectId(), lastSourceExecutionId: new mongoose.Types.ObjectId(), platformContentId: 'post1' };
  await mongoose.connection.db.collection('ugc_content').insertOne({ ...content, platform: 'instagram' });
  await mongoose.connection.db.collection('ugc_provider_executions').insertOne({ _id: content.lastSourceExecutionId,
    result: { content: [{ platformContentId: 'post1', thumbnailUrl: expiredLink }] } });
  const source = await sharp({ create: { width: 1080, height: 1350, channels: 3, background: '#336699' } }).jpeg().toBuffer();
  const calls = [];
  const fetchImage = async (url, options) => {
    calls.push([url, options.redirect]);
    return new Response(source, { headers: { 'content-type': 'image/jpeg' } });
  };
  const read = async () => (await loadThumbnails([content], NOW)).get(String(content._id));

  assert.deepEqual(await read(), { url: null, availability: 'expired' });
  const items = [{ platformContentId: 'post1', thumbnailUrl: freshLink }];
  assert.deepEqual(await captureThumbnails(items, { fetchImage, now: NOW }), { stored: 1 });
  assert.deepEqual(await captureThumbnails(items, { fetchImage, now: NOW }), { stored: 0 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1], 'error');
  const image = await UgcContentThumbnail.findById(content._id);
  assert.equal((await sharp(image.data).metadata()).width, 480);

  const shown = await read();
  assert.equal(shown.availability, 'present');
  const parsed = new URL(shown.url, 'https://app.invalid');
  const id = parsed.pathname.split('/').pop();
  assert.equal(validSignature(id, parsed.searchParams.get('e'), parsed.searchParams.get('s'), NOW), true);
  assert.equal(validSignature(String(new mongoose.Types.ObjectId()), parsed.searchParams.get('e'), parsed.searchParams.get('s'), NOW), false);
  assert.equal(validSignature(id, parsed.searchParams.get('e'), parsed.searchParams.get('s'), new Date(NOW.getTime() + (3 * 86400000))), false);
  assert.equal(signedThumbnailPath(id, NOW, {}), null);

  // The signed address serves the image with no admin token; a changed signature serves nothing.
  const enabled = process.env.UGC_ENABLED;
  process.env.UGC_ENABLED = 'true';
  const app = require('express')();
  app.use('/api/admin/ugc', require('../routes/ugcAdminRoutes'));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  t.after(() => {
    server.close();
    if (enabled === undefined) delete process.env.UGC_ENABLED; else process.env.UGC_ENABLED = enabled;
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const path = signedThumbnailPath(id, new Date());
  const served = await fetch(`${base}${path}`);
  assert.equal(served.status, 200);
  assert.equal(served.headers.get('content-type'), 'image/webp');
  assert.equal(Buffer.from(await served.arrayBuffer()).equals(image.data), true);
  assert.equal((await fetch(`${base}${path.slice(0, -1)}${path.endsWith('0') ? '1' : '0'}`)).status, 404);
});

test('only Instagram image hosts are fetched, and a failed image is skipped', async (t) => {
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { dbName: 'ugc_thumbnails_refused' });
  t.after(async () => { await mongoose.disconnect(); await mongo.stop(); });
  await mongoose.connection.db.collection('ugc_content').insertMany(['a', 'b'].map((key) => ({ platform: 'instagram', platformContentId: key })));
  const calls = [];
  const fetchImage = async (url) => { calls.push(url); throw new Error('unreachable'); };
  const result = await captureThumbnails([
    { platformContentId: 'a', thumbnailUrl: 'https://internal.example/x.jpg' },
    { platformContentId: 'b', thumbnailUrl: freshLink },
  ], { fetchImage, now: NOW });
  assert.deepEqual(result, { stored: 0 });
  assert.deepEqual(calls, [freshLink]);
});
