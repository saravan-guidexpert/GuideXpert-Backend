'use strict';

const express = require('express');
const requireAdmin = require('../middleware/requireAdmin');
const requireSuperAdmin = require('../middleware/requireSuperAdmin');
const requireAdminSection = require('../middleware/requireAdminSection');
const { buildStatus } = require('../services/ugc/flags');
const requireUgcEnabled = require('../services/ugc/requireUgcEnabled');
const { UgcError } = require('../services/ugc/errors');
const { requestContext, scalarQuery, wrapHandler } = require('../services/ugc/http/failure');
const creators = require('../services/ugc/creatorService');
const { validSignature } = require('../services/ugc/media/thumbnailStore');
const analyticsRoutes = require('./ugcAnalyticsRoutes');
const operationsRoutes = require('./ugcOperationsRoutes');
const onboardingRoutes = require('./ugcOnboardingRoutes');
const performance = require('../services/ugc/analytics/performanceRead');

const router = express.Router();
router.use(requestContext, scalarQuery);
const sectionGate = requireAdminSection('ugc', 'UGC Analytics access is required.');
const creatorGate = [requireUgcEnabled, requireAdmin, sectionGate];

const handle = wrapHandler('ugc-admin');

function adminId(req) {
  return req.admin._id;
}

function rejectWritableBody(body) {
  if (body == null) return;
  if (typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length > 0) {
    throw new UgcError('unknown_field', 400, 'The request contains a field that cannot be written.');
  }
}

// Saved post images. No admin token (an <img> cannot send one): the signed address, issued only inside
// authenticated responses, is the permission.
router.get('/thumbnail/:contentId', requireUgcEnabled, handle(async (req, res) => {
  if (!validSignature(req.params.contentId, req.query.e, req.query.s)) {
    throw new UgcError('not_found', 404, 'The image is not available.');
  }
  const UgcContentThumbnail = require('../models/UgcContentThumbnail');
  const image = await UgcContentThumbnail.findById(req.params.contentId);
  if (!image) throw new UgcError('not_found', 404, 'The image is not available.');
  res.set({
    'Content-Type': image.contentType,
    'Cache-Control': 'private, max-age=86400',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'cross-origin',
  });
  res.status(200).send(image.data);
}));

router.get('/status', requireAdmin, sectionGate, (req, res) => {
  const access = Array.isArray(req.admin.sectionAccess) ? req.admin.sectionAccess : [];
  res.status(200).json({
    ...buildStatus(),
    operator: {
      username: req.admin.username || null,
      role: req.admin.isSuperAdmin ? 'Super admin' : 'Administrator',
      ugcSection: req.admin.isSuperAdmin === true || access.includes('ugc'),
    },
  });
});

router.get('/compliance/retention-impact', creatorGate, handle(async (_req, res) => {
  const { readRetentionImpact } = require('../services/ugc/policy/transactionalRetention');
  res.set('Cache-Control', 'no-store');
  res.status(200).json({ success: true, ...(await readRetentionImpact()) });
}));

router.get('/compliance', creatorGate, handle(async (req, res) => {
  const { readComplianceStatus } = require('../services/ugc/policy/compliance');
  const status = await readComplianceStatus();
  const body = { ...status };
  delete body.ok;
  res.status(200).json({ success: true, ...body });
}));

router.get('/deletion-requests', creatorGate, handle(async (req, res) => {
  const { listDeletionRequests } = require('../services/ugc/policy/deletion');
  const result = await listDeletionRequests();
  const body = { ...result };
  delete body.ok;
  res.status(200).json({ success: true, ...body });
}));

router.post('/deletion-requests', creatorGate, handle(async (req, res) => {
  const body = req.body || {};
  if (body.handle || body.profileUrl || body.platformAccountId || body.verified || body.approval) {
    throw new UgcError('invalid_subject', 400, 'The deletion request is not valid.');
  }
  const { recordDeletionRequest } = require('../services/ugc/policy/deletion');
  const result = await recordDeletionRequest({
    requesterId: adminId(req),
    creatorId: body.creatorId,
    accountId: body.accountId,
    requestKey: body.requestKey,
    scope: body.scope,
    platform: body.platform,
  });
  if (!result.ok) throw new UgcError(result.code, 400, result.message);
  const payload = { ...result };
  delete payload.ok;
  res.status(result.created ? 201 : 200).json({ success: true, ...payload });
}));

router.post('/deletion-requests/:requestKey/process', creatorGate, handle(async (req, res) => {
  const { processDeletionRequest } = require('../services/ugc/policy/deletion');
  const result = await processDeletionRequest(req.params.requestKey);
  const payload = { ...result };
  delete payload.ok;
  res.status(result.ok ? 200 : 409).json({ success: result.ok, ...payload });
}));

const lifecycle = require('../services/ugc/accountLifecycle');
const superAdminGate = [requireUgcEnabled, requireAdmin, sectionGate, requireSuperAdmin];

router.get('/account-lifecycle/dashboard', creatorGate, handle(async (_req, res) => {
  res.status(200).json({ success: true, counts: await lifecycle.dashboardCounts() });
}));

router.get('/account-lifecycle/accounts', creatorGate, handle(async (req, res) => {
  res.status(200).json({ success: true, ...await lifecycle.listAccounts(req.query) });
}));

router.get('/account-lifecycle/deletions', creatorGate, handle(async (req, res) => {
  res.status(200).json({ success: true, ...await lifecycle.listDeletionHistory(req.query) });
}));

router.get('/account-lifecycle/pending', creatorGate, handle(async (_req, res) => {
  res.status(200).json({ success: true, deletions: await lifecycle.listPendingDeletions() });
}));

router.post('/account-lifecycle/preview', superAdminGate, handle(async (req, res) => {
  const body = req.body || {};
  if (Object.keys(body).some((key) => key !== 'accountId')) throw new UgcError('unknown_field', 400, 'The request contains a field that cannot be written.');
  const preview = await lifecycle.createDeletionPreview(body.accountId, adminId(req));
  res.status(200).json({ success: true, preview });
}));

router.post('/account-lifecycle/confirm', superAdminGate, handle(async (req, res) => {
  const body = req.body || {};
  const allowed = new Set(['accountId', 'confirmationKey']);
  if (Object.keys(body).some((key) => !allowed.has(key))) throw new UgcError('unknown_field', 400, 'The request contains a field that cannot be written.');
  const result = await lifecycle.confirmDeletion({ ...body, actorId: adminId(req) });
  res.status(202).json({ success: true, ...result });
}));

router.post('/account-lifecycle/deletions/:deletionId/advance', superAdminGate, handle(async (req, res) => {
  if (Object.keys(req.body || {}).length !== 1 || req.body.resume !== true) {
    throw new UgcError('explicit_resume_required', 400, 'Use the explicit Resume action to retry a deletion.');
  }
  const deletion = await lifecycle.resumeDeletion(req.params.deletionId);
  res.status(200).json({ success: true, deletion });
}));

router.get('/operator-grants/me', creatorGate, handle(async (req, res) => {
  const { attachOperatorGrants } = require('../services/ugc/operations/permissions');
  const admin = await attachOperatorGrants(req.admin);
  res.status(200).json({
    success: true,
    adminId: String(admin._id),
    permissions: Array.isArray(admin.ugcGrants) ? admin.ugcGrants : [],
  });
}));

router.put('/operator-grants/:adminId', creatorGate, handle(async (req, res) => {
  if (req.admin.isSuperAdmin !== true) {
    throw new UgcError('operational_permission_required', 403, 'Only a Super Admin can issue UGC operator grants.');
  }
  const { issueOperatorGrant } = require('../services/ugc/operations/permissions');
  const { PERMISSIONS } = require('../models/UgcOperatorGrant');
  const result = await issueOperatorGrant({
    adminId: req.params.adminId,
    issuedBy: req.admin._id,
    permissions: Array.isArray(req.body && req.body.permissions) ? req.body.permissions : PERMISSIONS,
    note: typeof (req.body && req.body.note) === 'string' ? req.body.note : 'production controlled testing',
  });
  if (!result.ok) throw new UgcError(result.code, 400, result.message);
  res.status(200).json({
    success: true,
    grant: {
      adminId: String(result.grant.adminId),
      permissions: result.grant.permissions,
    },
    bypassesLimits: false,
  });
}));

router.use('/analytics', analyticsRoutes);
router.use('/operations', operationsRoutes);
router.use('/influencers', onboardingRoutes);

router.get('/creators', creatorGate, handle(async (req, res) => {
  const result = await creators.listCreators(req.query);
  res.status(200).json({ success: true, ...result });
}));

router.post('/creators', creatorGate, handle(async (req, res) => {
  const creator = await creators.createCreator(adminId(req), req.body);
  res.status(201).json({ success: true, creator });
}));

router.get('/creators/:creatorId', creatorGate, handle(async (req, res) => {
  const creator = await creators.getCreator(req.params.creatorId);
  res.status(200).json({ success: true, creator });
}));

router.patch('/creators/:creatorId', creatorGate, handle(async (req, res) => {
  const creator = await creators.updateCreator(adminId(req), req.params.creatorId, req.body);
  res.status(200).json({ success: true, creator });
}));

router.post('/creators/:creatorId/archive', creatorGate, handle(async (req, res) => {
  rejectWritableBody(req.body);
  const result = await creators.archiveCreator(adminId(req), req.params.creatorId);
  res.status(200).json({ success: true, ...result });
}));

router.post('/creators/:creatorId/restore', creatorGate, handle(async (req, res) => {
  rejectWritableBody(req.body);
  const result = await creators.restoreCreator(adminId(req), req.params.creatorId);
  res.status(200).json({ success: true, ...result });
}));

router.get('/creators/:creatorId/accounts', creatorGate, handle(async (req, res) => {
  const result = await creators.listAccounts(req.params.creatorId, req.query);
  res.status(200).json({ success: true, ...result });
}));

router.post('/creators/:creatorId/accounts', creatorGate, handle(async (req, res) => {
  const account = await creators.createAccount(adminId(req), req.params.creatorId, req.body);
  res.status(201).json({ success: true, account });
}));

router.patch('/creators/:creatorId/accounts/:accountId', creatorGate, handle(async (req, res) => {
  const account = await creators.updateAccount(adminId(req), req.params.creatorId, req.params.accountId, req.body);
  res.status(200).json({ success: true, account });
}));

router.post('/creators/:creatorId/accounts/:accountId/archive', creatorGate, handle(async (req, res) => {
  rejectWritableBody(req.body);
  const result = await creators.archiveAccount(adminId(req), req.params.creatorId, req.params.accountId);
  res.status(200).json({ success: true, ...result });
}));

router.post('/creators/:creatorId/accounts/:accountId/restore', creatorGate, handle(async (req, res) => {
  rejectWritableBody(req.body);
  const result = await creators.restoreAccount(adminId(req), req.params.creatorId, req.params.accountId);
  res.status(200).json({ success: true, ...result });
}));

const PERFORMANCE_QUERY = new Set(['comparison', 'from', 'to', 'page', 'pageSize', 'timezone']);

function performanceQuery(query) {
  const input = {};
  for (const [key, value] of Object.entries(query || {})) {
    if (!PERFORMANCE_QUERY.has(key)) throw new UgcError('invalid_request', 400, 'The analytics query is not valid.');
    if (typeof value !== 'string' || value === '') continue;
    input[key] = value;
  }
  return input;
}

function sendPerformance(res, result) {
  if (!result.ok) {
    const status = result.code === 'account_unavailable' || result.code === 'creator_archived' || result.code === 'content_unavailable' ? 404 : 400;
    return res.status(status).json({ success: false, code: result.code, message: result.message });
  }
  const body = { ...result };
  delete body.ok;
  return res.status(200).json({ success: true, ...body });
}

router.get('/creators/:creatorId/analytics', creatorGate, handle(async (req, res) => {
  sendPerformance(res, await performance.readCreatorPerformance({ ...performanceQuery(req.query), creatorId: req.params.creatorId }));
}));

router.get('/accounts/:accountId/changes', creatorGate, handle(async (req, res) => {
  sendPerformance(res, await performance.readAccountChanges({ ...performanceQuery(req.query), accountId: req.params.accountId }));
}));

router.get('/accounts/:accountId/history', creatorGate, handle(async (req, res) => {
  sendPerformance(res, await performance.readAccountHistory({ ...performanceQuery(req.query), accountId: req.params.accountId }));
}));

router.get('/accounts/:accountId/content', creatorGate, handle(async (req, res) => {
  sendPerformance(res, await performance.readAccountContentPerformance({ ...performanceQuery(req.query), accountId: req.params.accountId }));
}));

router.get('/content/:contentId/performance', creatorGate, handle(async (req, res) => {
  sendPerformance(res, await performance.readContentPerformance({ ...performanceQuery(req.query), contentId: req.params.contentId }));
}));

module.exports = router;
