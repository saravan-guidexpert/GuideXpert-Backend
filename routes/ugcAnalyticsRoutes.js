'use strict';

const express = require('express');
const requireAdmin = require('../middleware/requireAdmin');
const requireAdminSection = require('../middleware/requireAdminSection');
const requireUgcEnabled = require('../services/ugc/requireUgcEnabled');
const { UgcError } = require('../services/ugc/errors');
const analytics = require('../services/ugc/analytics');
const directory = require('../services/ugc/analytics/directory');
const { compareSubjects } = require('../services/ugc/comparison');
const { parseComparisonQuery } = require('../services/ugc/comparison/request');
const UgcCreator = require('../models/UgcCreator');

const router = express.Router();
const gate = [requireUgcEnabled, requireAdmin, requireAdminSection('ugc', 'UGC Analytics access is required.')];
const QUERY_KEYS = ['page', 'pageSize', 'sort', 'ownership', 'timezone', 'platform', 'format', 'publishedFrom', 'publishedTo', 'observedAt'];

function sendError(res, err) {
  if (err instanceof UgcError) {
    return res.status(err.status).json({ success: false, code: err.code, message: err.message });
  }
  console.error('[ugc] analytics request failed');
  return res.status(500).json({
    success: false,
    code: 'ugc_error',
    message: 'The request could not be completed.',
  });
}

function statusFor(code) {
  if (code === 'unauthorized_subject') return 403;
  if (code === 'account_unavailable' || code === 'creator_archived' || code === 'archived_subject' || code === 'content_unavailable') return 404;
  return 400;
}

function sendResult(res, result) {
  if (!result.ok) {
    return res.status(statusFor(result.code)).json({ success: false, code: result.code, message: result.message });
  }
  const body = { ...result };
  delete body.ok;
  return res.status(200).json({ success: true, ...body });
}

function readQuery(query, extra = []) {
  const allowed = new Set([...QUERY_KEYS, ...extra]);
  const input = {};
  for (const [key, value] of Object.entries(query || {})) {
    if (!allowed.has(key)) throw new UgcError('invalid_request', 400, 'The analytics query is not valid.');
    if (value == null || value === '') continue;
    if (typeof value !== 'string') throw new UgcError('invalid_request', 400, 'The analytics query is not valid.');
    input[key] = value;
  }
  if (input.q) {
    input.q = input.q.trim();
    if (input.q.length > 80) throw new UgcError('invalid_request', 400, 'The analytics query is not valid.');
  }
  return input;
}

function handle(action) {
  return async (req, res) => {
    try {
      await action(req, res);
    } catch (err) {
      sendError(res, err);
    }
  };
}

router.get('/comparisons', gate, handle(async (req, res) => {
  const input = parseComparisonQuery(req.query);
  const scope = await UgcCreator.find({ status: 'active' }).select('_id').limit(500).lean();
  sendResult(res, await compareSubjects({
    ...input,
    allowedCreatorIds: scope.map((row) => String(row._id)),
    operational: true,
  }));
}));

router.get('/overview', gate, handle(async (req, res) => {
  readQuery(req.query);
  sendResult(res, await directory.readAnalyticsOverview({ operational: true }));
}));

router.get('/creators', gate, handle(async (req, res) => {
  const input = readQuery(req.query, ['q']);
  sendResult(res, await directory.readAnalyticsDirectory({ ...input, operational: true }));
}));

router.get('/creators/:creatorId', gate, handle(async (req, res) => {
  const input = readQuery(req.query);
  sendResult(res, await analytics.readCreatorAnalytics({ ...input, creatorId: req.params.creatorId, operational: true }));
}));

router.get('/accounts/:accountId/content', gate, handle(async (req, res) => {
  const input = readQuery(req.query);
  sendResult(res, await analytics.readAccountContent({ ...input, accountId: req.params.accountId, operational: true }));
}));

router.get('/accounts/:accountId', gate, handle(async (req, res) => {
  const input = readQuery(req.query);
  sendResult(res, await analytics.readAccountAnalytics({ ...input, accountId: req.params.accountId, operational: true }));
}));

router.get('/content', gate, handle(async (req, res) => {
  const input = readQuery(req.query, ['q', 'creatorId', 'accountId']);
  sendResult(res, await analytics.readContentLibrary({ ...input, operational: true }));
}));

router.get('/content/:contentId', gate, handle(async (req, res) => {
  const input = readQuery(req.query);
  sendResult(res, await analytics.readContentAnalytics({ ...input, contentId: req.params.contentId, operational: true }));
}));

module.exports = router;
