'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { UgcError } = require('../services/ugc/errors');
const { requestContext, scalarQuery, wrapHandler, classify, sanitizeText, validRequestId } = require('../services/ugc/http/failure');

function appWith(routes) {
  const app = express();
  const router = express.Router();
  router.use(requestContext, scalarQuery);
  routes(router, wrapHandler('ugc-test'));
  app.use('/t', router);
  return app;
}

async function call(app, path, headers = {}) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();
    return await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
        let text = '';
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text ? JSON.parse(text) : null }));
      }).on('error', reject);
    });
  } finally {
    server.close();
  }
}

function errorWith(name, props = {}) {
  const err = new Error(props.message || name);
  err.name = name;
  Object.assign(err, props);
  return err;
}

const failing = (error) => (router, handle) => router.get('/x', handle(async () => { throw error; }));

async function withCapturedLogs(run) {
  const lines = [];
  const original = { error: console.error, warn: console.warn };
  console.error = (line) => lines.push(String(line));
  console.warn = (line) => lines.push(String(line));
  try {
    return { result: await run(), lines };
  } finally {
    console.error = original.error;
    console.warn = original.warn;
  }
}

test('UgcError keeps its status, code and message and adds a request id', async () => {
  const { result, lines } = await withCapturedLogs(() => call(appWith(failing(new UgcError('creator_archived', 404, 'The creator is not active.'))), '/t/x'));
  assert.equal(result.status, 404);
  assert.equal(result.body.code, 'creator_archived');
  assert.equal(result.body.message, 'The creator is not active.');
  assert.equal(result.body.requestId, result.headers['x-request-id']);
  assert.match(result.body.requestId, /^[A-Za-z0-9._-]{8,64}$/);
  assert.equal(JSON.parse(lines[0]).kind, 'invalid_input');
});

test('a valid caller correlation id is propagated and an unsafe one is replaced', async () => {
  const app = appWith(failing(new Error('boom')));
  const good = await withCapturedLogs(() => call(app, '/t/x', { 'x-request-id': 'trace-12345678' }));
  assert.equal(good.result.body.requestId, 'trace-12345678');
  assert.equal(good.result.headers['x-request-id'], 'trace-12345678');
  const bad = await withCapturedLogs(() => call(app, '/t/x', { 'x-request-id': 'a b<script>' }));
  assert.notEqual(bad.result.body.requestId, 'a b<script>');
  assert.equal(validRequestId('short'), null);
  assert.equal(validRequestId('x'.repeat(65)), null);
});

test('transient Mongo failures are 503 with a retry hint, timeouts are distinct', async () => {
  const unavailable = await withCapturedLogs(() => call(appWith(failing(errorWith('MongoServerSelectionError'))), '/t/x'));
  assert.equal(unavailable.result.status, 503);
  assert.equal(unavailable.result.body.code, 'ugc_db_unavailable');
  assert.equal(unavailable.result.headers['retry-after'], '5');
  const timeout = await withCapturedLogs(() => call(appWith(failing(errorWith('MongoServerError', { code: 50, message: 'operation exceeded time limit' }))), '/t/x'));
  assert.equal(timeout.result.status, 503);
  assert.equal(timeout.result.body.code, 'ugc_db_timeout');
});

test('cast errors are client errors and provider failures are 502', () => {
  assert.deepEqual(classify(errorWith('CastError')).status, 400);
  assert.equal(classify(errorWith('CastError')).code, 'ugc_invalid_input');
  const provider = classify(errorWith('ProviderRequestError'));
  assert.equal(provider.status, 502);
  assert.equal(provider.code, 'ugc_provider_failed');
  assert.equal(classify(new TypeError('x is not a function')).code, 'ugc_error');
  assert.equal(classify(new TypeError('x')).status, 500);
});

test('unexpected errors keep the legacy code and never leak secrets or stacks', async () => {
  const secret = new Error('connect mongodb+srv://admin:hunter2@cluster0.example.mongodb.net/test failed with Bearer abc.def.ghi key=supersecretvalue');
  const { result, lines } = await withCapturedLogs(() => call(appWith(failing(secret)), '/t/x'));
  assert.equal(result.status, 500);
  assert.equal(result.body.code, 'ugc_error');
  const wire = JSON.stringify(result.body);
  assert.equal(wire.includes('hunter2'), false);
  assert.equal(wire.includes('stack'), false);
  assert.equal(wire.includes('mongodb'), false);
  const logged = lines.join('\n');
  assert.equal(logged.includes('hunter2'), false);
  assert.equal(logged.includes('abc.def.ghi'), false);
  const entry = JSON.parse(lines[0]);
  assert.equal(entry.event, 'ugc_request_failed');
  assert.equal(entry.route, '/t/x');
  assert.equal(entry.kind, 'unexpected');
  assert.equal(typeof entry.durationMs, 'number');
  assert.equal(entry.requestId, result.body.requestId);
});

test('repeated or nested query values are a 400 and never reach the handler', async () => {
  let reached = false;
  const app = appWith((router, handle) => router.get('/x', handle(async (req, res) => { reached = true; res.json({ ok: true, q: req.query.q }); })));
  const repeated = await withCapturedLogs(() => call(app, '/t/x?q=a&q=b'));
  assert.equal(repeated.result.status, 400);
  assert.equal(repeated.result.body.code, 'invalid_query');
  const nested = await withCapturedLogs(() => call(app, '/t/x?q[x]=1'));
  // Express 5 parses `q[x]` as a plain key (never an object); either way it is never a 500.
  assert.ok([200, 400].includes(nested.result.status));
  reached = false;
  await withCapturedLogs(() => call(app, '/t/x?q=a&q=b'));
  assert.equal(reached, false);
  const single = await call(app, '/t/x?q=a');
  assert.equal(single.status, 200);
  assert.equal(single.headers['x-request-id'].length >= 8, true);
});

test('sanitizeText redacts credentials, addresses and long tokens', () => {
  const text = sanitizeText('mongodb://u:p@h/db password=abc 10.1.2.3:27017 ' + 'A'.repeat(40));
  assert.equal(/u:p@|abc|10\.1\.2\.3|AAAA/.test(text), false);
  assert.ok(text.length <= 200);
});

test('the four UGC routers install the shared request context', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  for (const file of ['ugcAdminRoutes', 'ugcAnalyticsRoutes', 'ugcOperationsRoutes', 'ugcOnboardingRoutes']) {
    const source = fs.readFileSync(path.join(__dirname, '../routes', `${file}.js`), 'utf8');
    assert.ok(source.includes('router.use(requestContext, scalarQuery)'), file);
    assert.ok(source.includes("services/ugc/http/failure"), file);
    assert.equal(/\[ugc\][^']*request failed/.test(source), false, `${file} must not keep the silent catch-all`);
  }
});
