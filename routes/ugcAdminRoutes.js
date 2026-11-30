'use strict';

const express = require('express');
const requireAdmin = require('../middleware/requireAdmin');
const requireAdminSection = require('../middleware/requireAdminSection');
const { buildStatus } = require('../services/ugc/flags');
const requireUgcEnabled = require('../services/ugc/requireUgcEnabled');
const { UgcError } = require('../services/ugc/errors');
const creators = require('../services/ugc/creatorService');
const analyticsRoutes = require('./ugcAnalyticsRoutes');

const router = express.Router();
const sectionGate = requireAdminSection('ugc', 'UGC Analytics access is required.');
const creatorGate = [requireUgcEnabled, requireAdmin, sectionGate];

function sendError(res, err) {
  if (err instanceof UgcError) {
    return res.status(err.status).json({ success: false, code: err.code, message: err.message });
  }
  console.error('[ugc] request failed');
  return res.status(500).json({
    success: false,
    code: 'ugc_error',
    message: 'The request could not be completed.',
  });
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

function adminId(req) {
  return req.admin._id;
}

function rejectWritableBody(body) {
  if (body == null) return;
  if (typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length > 0) {
    throw new UgcError('unknown_field', 400, 'The request contains a field that cannot be written.');
  }
}

router.get('/status', requireAdmin, sectionGate, (req, res) => {
  res.status(200).json(buildStatus());
});

router.use('/analytics', analyticsRoutes);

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

module.exports = router;
