'use strict';

const express = require('express');
const requireAdmin = require('../middleware/requireAdmin');
const requireAdminSection = require('../middleware/requireAdminSection');
const requireUgcEnabled = require('../services/ugc/requireUgcEnabled');
const { UgcError } = require('../services/ugc/errors');
const analytics = require('../services/ugc/analytics');
const directory = require('../services/ugc/analytics/directory');
const { readContentStudio } = require('../services/ugc/analytics/contentStudio');
const { readYouTubeOverview } = require('../services/ugc/analytics/youtubeOverview');
const { readInstagram, listInstagramAccounts } = require('../services/ugc/analytics/instagram');
const { compareSubjects } = require('../services/ugc/comparison');
const { parseComparisonQuery } = require('../services/ugc/comparison/request');
const {
  parseAiComparisonBody,
  runAiComparison,
  getComparisonHistory,
  getComparisonById,
  refreshComparison,
  getProviderCallCount,
} = require('../services/ugc/comparison/ai');
const { attachOperatorGrants, decideOperation } = require('../services/ugc/operations/permissions');
const UgcCreator = require('../models/UgcCreator');
const intelligence = require('../services/ugc/classification/intelligence');
const { reviewClassification } = require('../services/ugc/classification/review');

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
  if (code === 'unauthorized_subject' || code === 'operational_permission_required' || code === 'budget_blocked' || code === 'live_comparison_disabled') return 403;
  if (code === 'account_unavailable' || code === 'creator_archived' || code === 'archived_subject' || code === 'content_unavailable' || code === 'not_found') return 404;
  if (code === 'in_progress' || code === 'duplicate_submission') return 409;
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

router.get('/comparisons/history', gate, handle(async (req, res) => {
  const input = readQuery(req.query, ['limit']);
  sendResult(res, await getComparisonHistory({
    limit: input.limit,
  }));
}));

router.get('/comparisons/history/:id', gate, handle(async (req, res) => {
  readQuery(req.query);
  const scope = await UgcCreator.find({ status: 'active' }).select('_id').limit(500).lean();
  sendResult(res, await getComparisonById(req.params.id, {
    recheckEvidence: true,
    allowedCreatorIds: scope.map((row) => String(row._id)),
  }));
}));

router.post('/comparisons/ai', gate, handle(async (req, res) => {
  const admin = await attachOperatorGrants(req.admin);
  const decision = decideOperation(admin, 'request_ai_comparison');
  if (!decision.allowed) {
    return res.status(decision.status || 403).json({
      success: false,
      code: decision.code || 'operational_permission_required',
      message: decision.message || 'AI comparison permission is required.',
    });
  }
  const input = parseAiComparisonBody(req.body);
  if (Buffer.byteLength(JSON.stringify(req.body || {}), 'utf8') > 32 * 1024) {
    throw new UgcError('invalid_request', 413, 'The comparison request is too large.');
  }
  const scope = await UgcCreator.find({ status: 'active' }).select('_id').limit(500).lean();
  const before = getProviderCallCount();
  const result = await runAiComparison({
    ...input,
    adminId: admin._id,
    allowedCreatorIds: scope.map((row) => String(row._id)),
    provider: 'openai',
    operational: true,
  });
  if (!result.ok) {
    return res.status(statusFor(result.code)).json({
      success: false,
      code: result.code,
      message: result.message,
      providerCalls: result.providerCalls || 0,
      mayIncurAiExpenditure: false,
    });
  }
  return res.status(200).json({
    success: true,
    cached: result.cached === true,
    reusedExistingReport: result.reusedExistingReport === true,
    mayIncurAiExpenditure: result.mayIncurAiExpenditure === true,
    providerCalls: result.providerCalls || (getProviderCallCount() - before),
    comparison: result.comparison,
  });
}));

router.post('/comparisons/history/:id/refresh', gate, handle(async (req, res) => {
  const admin = await attachOperatorGrants(req.admin);
  const decision = decideOperation(admin, 'request_ai_comparison');
  if (!decision.allowed) {
    return res.status(decision.status || 403).json({
      success: false,
      code: decision.code || 'operational_permission_required',
      message: decision.message || 'AI comparison permission is required.',
    });
  }
  for (const key of Object.keys(req.body || {})) {
    throw new UgcError('invalid_request', 400, 'Refresh does not accept client provider or budget overrides.');
  }
  const scope = await UgcCreator.find({ status: 'active' }).select('_id').limit(500).lean();
  const result = await refreshComparison(req.params.id, {
    adminId: admin._id,
    allowedCreatorIds: scope.map((row) => String(row._id)),
    provider: 'openai',
    operational: true,
  });
  if (!result.ok) {
    return res.status(statusFor(result.code)).json({
      success: false,
      code: result.code,
      message: result.message,
      providerCalls: result.providerCalls || 0,
    });
  }
  return res.status(200).json({
    success: true,
    cached: result.cached === true,
    reusedExistingReport: result.reusedExistingReport === true,
    mayIncurAiExpenditure: result.mayIncurAiExpenditure === true,
    providerCalls: result.providerCalls || 0,
    comparison: result.comparison,
  });
}));

router.get('/instagram/accounts', gate, handle(async (req, res) => {
  sendResult(res, await listInstagramAccounts(readQuery(req.query, ['q'])));
}));

router.get('/instagram', gate, handle(async (req, res) => {
  const input = readQuery(req.query, ['accountIds', 'range', 'topPage', 'accountSort']);
  sendResult(res, await readInstagram(input));
}));

router.get('/overview', gate, handle(async (req, res) => {
  const input = readQuery(req.query, ['scope']);
  sendResult(res, input.scope === 'youtube'
    ? await readYouTubeOverview()
    : await directory.readAnalyticsOverview({ operational: true }));
}));

router.get('/creators', gate, handle(async (req, res) => {
  const input = readQuery(req.query, ['q']);
  sendResult(res, await directory.readAnalyticsDirectory({ ...input, operational: true }));
}));

router.get('/creators/:creatorId/genre-portfolio', gate, handle(async (req, res) => {
  const input = readQuery(req.query);
  sendResult(res, await analytics.readCreatorGenrePortfolio({ ...input, creatorId: req.params.creatorId }));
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

router.get('/content/studio', gate, handle(async (req, res) => {
  const input = readQuery(req.query, ['q', 'creatorId', 'accountId', 'officialCategory', 'primaryGenre', 'secondaryGenre', 'detailedGenre',
    'topic', 'language', 'classificationStatus', 'reviewStatus', 'evidenceMode', 'contentIntent', 'minLikes', 'maxLikes',
    'minViews', 'minComments', 'undated', 'activity', 'activityFrom', 'activityTo', 'mode', 'day', 'calendarFrom', 'calendarTo']);
  sendResult(res, await readContentStudio(input));
}));

router.get('/content', gate, handle(async (req, res) => {
  const input = readQuery(req.query, [
    'q',
    'creatorId',
    'accountId',
    'primaryGenre',
    'secondaryGenre',
    'topic',
    'language',
    'classificationStatus',
    'reviewStatus',
  ]);
  sendResult(res, await analytics.readContentLibrary({ ...input, operational: true }));
}));

router.get('/content/:contentId', gate, handle(async (req, res) => {
  const input = readQuery(req.query);
  sendResult(res, await analytics.readContentAnalytics({ ...input, contentId: req.params.contentId, operational: true }));
}));

router.get('/genres/queue', gate, handle(async (req, res) => {
  readQuery(req.query);
  const result = await intelligence.readClassificationQueue();
  sendResult(res, result);
}));

router.post('/genres/review', gate, handle(async (req, res) => {
  const body = req.body || {};
  const allowed = new Set([
    'classificationId',
    'action',
    'primaryGenre',
    'secondaryGenres',
    'note',
    'detailedGenre',
    'subgenre',
    'contentTitle',
    'contentSummary',
    'topics',
    'contentFormat',
    'contentIntent',
    'languages',
  ]);
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) throw new UgcError('invalid_review', 400, 'The review request contains a field that cannot be written.');
  }
  if (body.provider || body.live || body.model || body.gemini) {
    throw new UgcError('invalid_review', 400, 'A review cannot start a model request.');
  }
  const result = await reviewClassification({
    classificationId: body.classificationId,
    action: body.action,
    primaryGenre: body.primaryGenre,
    secondaryGenres: body.secondaryGenres,
    note: body.note,
    detailedGenre: body.detailedGenre,
    ...(Object.prototype.hasOwnProperty.call(body, 'subgenre') ? { subgenre: body.subgenre } : {}),
    contentTitle: body.contentTitle,
    contentSummary: body.contentSummary,
    topics: body.topics,
    contentFormat: body.contentFormat,
    contentIntent: body.contentIntent,
    languages: body.languages,
    reviewerId: String(req.admin._id),
  });
  if (!result.ok) {
    const status = result.code === 'not_found' ? 404 : 400;
    return res.status(status).json({ success: false, code: result.code, message: result.message });
  }
  return res.status(200).json({
    success: true,
    liveInference: 'disabled',
    classification: {
      id: String(result.classification._id),
      contentId: String(result.classification.contentId),
      primaryGenre: result.classification.primaryGenre,
      secondaryGenres: result.classification.secondaryGenres,
      detailedGenre: result.classification.detailedGenre || null,
      subgenre: result.classification.subgenre || null,
      contentTitle: result.classification.contentTitle || null,
      contentSummary: result.classification.contentSummary || null,
      topics: result.classification.topics || [],
      contentFormat: result.classification.contentFormat || null,
      contentIntent: result.classification.contentIntent || null,
      languages: result.classification.languages || [],
      language: result.classification.language || null,
      reviewStatus: result.classification.reviewStatus,
      status: result.classification.status,
      locked: result.classification.locked,
      version: result.classification.version,
    },
  });
}));

router.get('/genres', gate, handle(async (req, res) => {
  const input = readQuery(req.query, ['creatorId', 'platform', 'genre', 'status', 'publishedFrom', 'publishedTo', 'evidenceLevel', 'officialCategory']);
  sendResult(res, await intelligence.readGenreWorkspace(input));
}));

router.get('/discovery', gate, handle(async (req, res) => {
  const input = readQuery(req.query, [
    'creatorId',
    'genre',
    'status',
    'publishedFrom',
    'publishedTo',
    'evidenceLevel',
    'dominantGenre',
    'secondaryGenre',
    'detailedGenre',
    'followerMin',
    'followerMax',
    'avgViewsMin',
    'avgViewsMax',
    'postsPerDayMin',
    'engagementMin',
    'coverageMin',
    'freshnessHours',
    'topic',
    'keyword',
    'contentFormat',
    'language',
    'contentIntent',
    'platform',
    'officialCategory',
  ]);
  sendResult(res, await intelligence.discoverInfluencers(input));
}));

module.exports = router;
