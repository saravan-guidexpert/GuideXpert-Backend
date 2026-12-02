'use strict';

const express = require('express');
const mongoose = require('mongoose');
require('../config/mongooseSafety');

const URI = 'mongodb://127.0.0.1:27018/ugc_validation';
if (process.argv.includes('--uri') || (process.env.UGC_PREVIEW_MONGO_URI && process.env.UGC_PREVIEW_MONGO_URI !== URI)) {
  console.error('This preview only reads the local validation database.');
  process.exit(1);
}

process.env.UGC_ENABLED = 'true';
const analytics = require('../services/ugc/analytics');
const directory = require('../services/ugc/analytics/directory');
const { compareSubjects } = require('../services/ugc/comparison');
const { parseComparisonQuery } = require('../services/ugc/comparison/request');
const UgcCreator = require('../models/UgcCreator');
const creators = require('../services/ugc/creatorService');
const { UgcError } = require('../services/ugc/errors');
const { readOperationsOverview, readSynchronizationHistory, readProviderReadiness } = require('../services/ugc/operations/readiness');
const { readComplianceStatus } = require('../services/ugc/policy/compliance');
const { listDeletionRequests } = require('../services/ugc/policy/deletion');

const ALLOWED = ['page', 'pageSize', 'sort', 'ownership', 'timezone', 'platform', 'format', 'publishedFrom', 'publishedTo', 'observedAt', 'q', 'creatorId', 'accountId', 'status', 'limit'];

function queryInput(query) {
  const input = {};
  for (const [key, value] of Object.entries(query || {})) {
    if (!ALLOWED.includes(key) || typeof value !== 'string' || value === '') continue;
    input[key] = value;
  }
  return input;
}

function send(res, result) {
  if (!result.ok) {
    const status = result.code === 'unauthorized_subject'
      ? 403
      : (result.code === 'account_unavailable' || result.code === 'creator_archived' || result.code === 'archived_subject' || result.code === 'content_unavailable' ? 404 : 400);
    return res.status(status).json({ success: false, code: result.code, message: result.message });
  }
  const body = { ...result };
  delete body.ok;
  return res.status(200).json({ success: true, ...body });
}

function localOnly(req, res, next) {
  const remote = req.socket.remoteAddress || '';
  const local = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  if (!local || req.get('x-ugc-preview') !== 'local') {
    return res.status(401).json({ success: false, message: 'Authentication required' });
  }
  return next();
}

async function main() {
  await mongoose.connect(URI, { autoIndex: false, serverSelectionTimeoutMS: 4000 });
  const app = express();
  app.use((req, res, next) => {
    const origin = req.get('origin') || '';
    if (/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(origin)) {
      res.set('Access-Control-Allow-Origin', origin);
      res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-ugc-preview');
      res.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
    }
    if (req.method === 'OPTIONS') return res.status(204).end();
    return next();
  });
  app.get('/api/admin/ugc/status', localOnly, (req, res) => {
    res.status(200).json({
      success: true,
      module: 'UGC Analytics',
      enabled: true,
      classificationAvailable: false,
      liveSyncAvailable: false,
      providers: [],
    });
  });
  app.get('/api/admin/ugc/analytics/comparisons', localOnly, async (req, res) => {
    try {
      const input = parseComparisonQuery(req.query);
      const scope = await UgcCreator.find({ status: 'active' }).select('_id').limit(500).lean();
      send(res, await compareSubjects({ ...input, allowedCreatorIds: scope.map((row) => String(row._id)), operational: true }));
    } catch (err) {
      const status = err instanceof UgcError ? err.status : 400;
      res.status(status).json({ success: false, code: err.code || 'invalid_request', message: err instanceof UgcError ? err.message : 'The comparison query is not valid.' });
    }
  });
  app.get('/api/admin/ugc/analytics/overview', localOnly, async (req, res) => {
    send(res, await directory.readAnalyticsOverview({ operational: true }));
  });
  app.get('/api/admin/ugc/analytics/creators', localOnly, async (req, res) => {
    send(res, await directory.readAnalyticsDirectory({ ...queryInput(req.query), operational: true }));
  });
  app.get('/api/admin/ugc/analytics/creators/:creatorId', localOnly, async (req, res) => {
    send(res, await analytics.readCreatorAnalytics({ ...queryInput(req.query), creatorId: req.params.creatorId, operational: true }));
  });
  app.get('/api/admin/ugc/analytics/accounts/:accountId/content', localOnly, async (req, res) => {
    send(res, await analytics.readAccountContent({ ...queryInput(req.query), accountId: req.params.accountId, operational: true }));
  });
  app.get('/api/admin/ugc/analytics/accounts/:accountId', localOnly, async (req, res) => {
    send(res, await analytics.readAccountAnalytics({ ...queryInput(req.query), accountId: req.params.accountId, operational: true }));
  });
  app.get('/api/admin/ugc/analytics/content', localOnly, async (req, res) => {
    send(res, await analytics.readContentLibrary({ ...queryInput(req.query), operational: true }));
  });
  app.get('/api/admin/ugc/analytics/content/:contentId', localOnly, async (req, res) => {
    send(res, await analytics.readContentAnalytics({ ...queryInput(req.query), contentId: req.params.contentId, operational: true }));
  });
  app.get('/api/admin/ugc/compliance', localOnly, async (req, res) => {
    const status = await readComplianceStatus();
    const body = { ...status };
    delete body.ok;
    res.status(200).json({ success: true, ...body });
  });
  app.get('/api/admin/ugc/deletion-requests', localOnly, async (req, res) => {
    const result = await listDeletionRequests();
    const body = { ...result };
    delete body.ok;
    res.status(200).json({ success: true, ...body });
  });
  app.get('/api/admin/ugc/operations/overview', localOnly, async (req, res) => {
    try {
      send(res, await readOperationsOverview(req.query));
    } catch (err) {
      const status = err instanceof UgcError ? err.status : 400;
      res.status(status).json({ success: false, code: err.code || 'invalid_request', message: err instanceof UgcError ? err.message : 'The operations query is not valid.' });
    }
  });
  app.get('/api/admin/ugc/operations/history', localOnly, async (req, res) => {
    try {
      send(res, await readSynchronizationHistory(req.query));
    } catch (err) {
      const status = err instanceof UgcError ? err.status : 400;
      res.status(status).json({ success: false, code: err.code || 'invalid_request', message: err instanceof UgcError ? err.message : 'The operations query is not valid.' });
    }
  });
  app.get('/api/admin/ugc/operations/providers', localOnly, async (req, res) => {
    try {
      send(res, await readProviderReadiness());
    } catch (err) {
      res.status(400).json({ success: false, code: 'invalid_request', message: 'Provider readiness is not available.' });
    }
  });
  app.get('/api/admin/ugc/creators', localOnly, async (req, res) => {
    try {
      const result = await creators.listCreators(queryInput(req.query));
      res.status(200).json({ success: true, ...result });
    } catch (err) {
      const status = err instanceof UgcError ? err.status : 400;
      res.status(status).json({ success: false, code: err.code || 'invalid_request', message: 'The creator query is not valid.' });
    }
  });
  app.get('/api/admin/ugc/creators/:creatorId', localOnly, async (req, res) => {
    try {
      const creator = await creators.getCreator(req.params.creatorId);
      res.status(200).json({ success: true, creator });
    } catch (err) {
      const status = err instanceof UgcError ? err.status : 404;
      res.status(status).json({ success: false, code: err.code || 'not_found', message: 'The creator is not available.' });
    }
  });
  const port = 5099;
  const server = app.listen(port, '127.0.0.1', () => {
    console.log(`UGC analytics preview listening on 127.0.0.1:${port}`);
  });
  server.on('close', () => mongoose.disconnect());
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
