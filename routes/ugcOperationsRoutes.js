'use strict';

const express = require('express');
const requireAdmin = require('../middleware/requireAdmin');
const requireAdminSection = require('../middleware/requireAdminSection');
const requireUgcEnabled = require('../services/ugc/requireUgcEnabled');
const { UgcError } = require('../services/ugc/errors');
const { readOperationsOverview, readSynchronizationHistory, readProviderReadiness } = require('../services/ugc/operations/readiness');
const { localExecutionActivation, isPreviewToken } = require('../services/ugc/operations/localActivation');
const { acceptLocalOperation, readOperationProgress } = require('../services/ugc/operations/localOperation');
const { attachOperatorGrants } = require('../services/ugc/operations/permissions');
const UgcOperationalAuthorization = require('../models/UgcOperationalAuthorization');

const EXPECTED_APIFY_USER = 'DMESa3klvZdnInBLw';

async function readServerPreflight() {
  const activation = localExecutionActivation(process.env);
  if (!activation.ok) {
    return { ok: false, code: 'preflight_failed', errors: ['preflight_missing'], providerRequests: 0, liveCall: false };
  }
  const token = process.env.APIFY_API_TOKEN;
  const { readApifyPreflight } = require('../services/ugc/execution/providerPreflight');
  const preflight = await readApifyPreflight(fetch, token);
  if (!preflight.ok || !preflight.snapshot) {
    return { ok: false, code: 'preflight_failed', errors: preflight.errors || ['preflight_unreadable'], providerRequests: 0, liveCall: true };
  }
  let pricingModel = null;
  try {
    const response = await fetch('https://api.apify.com/v2/acts/instagram-data-api~instagram-scraper', {
      headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
    });
    const body = await response.json();
    const pricing = body && body.data && Array.isArray(body.data.pricingInfos) ? body.data.pricingInfos : [];
    const current = pricing.slice().sort((left, right) => new Date(right.startedAt || 0) - new Date(left.startedAt || 0))[0];
    pricingModel = current ? current.pricingModel : null;
  } catch {
    return { ok: false, code: 'preflight_failed', errors: ['preflight_unreadable'], providerRequests: 0, liveCall: true };
  }
  const snapshot = { ...preflight.snapshot, pricingModel };
  if (pricingModel !== 'PAY_PER_EVENT' || snapshot.userId !== EXPECTED_APIFY_USER || snapshot.username !== 'vridhio') {
    return { ok: false, code: 'preflight_failed', errors: ['provider_account_unverified'], providerRequests: 0, liveCall: true };
  }
  return { ok: true, snapshot, providerRequests: 0, liveCall: true };
}

function buildOperationsRouter(options = {}) {
  const env = options.env || process.env;
  const readPreflight = options.readPreflight || readServerPreflight;
  const router = express.Router();
  const gate = [requireUgcEnabled, requireAdmin, requireAdminSection('ugc', 'UGC Analytics access is required.')];

  function sendError(res, err) {
    if (err instanceof UgcError) {
      return res.status(err.status).json({ success: false, code: err.code, message: err.message });
    }
    console.error('[ugc] operations request failed');
    return res.status(500).json({ success: false, code: 'ugc_error', message: 'The request could not be completed.' });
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

  function sendRead(res, result) {
    const body = { ...result };
    delete body.ok;
    res.status(200).json({ success: true, ...body });
  }

  function refuseExecution(req, res) {
    res.status(403).json({
      success: false,
      code: 'live_execution_disabled',
      message: 'Live provider execution is disabled. This endpoint does not accept a browser budget or submit a provider request.',
      ignoredClientBudget: Boolean(req.body && (req.body.budget || req.body.authorization || req.body.spendingLimit)),
    });
  }

  function tokenFrom(req) {
    const header = req.headers.authorization || '';
    return header.startsWith('Bearer ') ? header.slice(7) : '';
  }

  async function accept(operation, req, res) {
    const activation = localExecutionActivation(env);
    const token = tokenFrom(req);
    if (!activation.ok || isPreviewToken(token)) return refuseExecution(req, res);
    const admin = await attachOperatorGrants(req.admin);
    const result = await acceptLocalOperation({
      operation,
      admin,
      actorId: req.admin._id,
      accountId: req.params.accountId,
      body: req.body,
      token,
      readPreflight,
      env,
    });
    if (!result.ok) {
      return res.status(result.status || 403).json({
        success: false,
        code: result.code,
        message: result.message,
        providerRequests: 0,
        ignoredClientBudget: Boolean(result.ignoredClientBudget),
      });
    }
    return res.status(202).json({
      success: true,
      accepted: result.accepted === true,
      duplicate: result.duplicate === true,
      status: result.status,
      requestKey: result.requestKey || null,
      synchronizationId: result.synchronizationId || null,
      executionId: null,
      providerRequests: 0,
      ignoredClientBudget: result.ignoredClientBudget === true,
    });
  }

  router.get('/overview', gate, handle(async (req, res) => {
    const result = await readOperationsOverview(req.query);
    const activation = localExecutionActivation(env);
    const admin = await attachOperatorGrants(req.admin);
    const permitted = activation.ok && admin && Array.isArray(admin.ugcGrants) && admin.ugcGrants.includes('request_synchronization');
    const authorizations = permitted
      ? await UgcOperationalAuthorization.find({ status: 'active' }).select('accountId').lean()
      : [];
    const allowedAccounts = new Set(authorizations.map((row) => String(row.accountId)));
    result.localExecution = permitted
      ? { available: true, mode: 'local', reason: 'A local administrator with an active authorization can request one bounded operation.' }
      : { available: false, mode: 'disabled', reason: 'Local execution is not activated. Production execution remains disabled.' };
    result.accounts = result.accounts.map((account) => {
      const allowed = permitted && allowedAccounts.has(account.accountId) && account.platform !== 'youtube';
      const reason = account.platform === 'youtube'
        ? 'YouTube synchronization remains restricted.'
        : (allowed ? 'Confirmation is required before the request is sent.' : result.localExecution.reason);
      const action = { available: allowed && account.verified === true, reason };
      const verify = { available: allowed && account.verified !== true, reason: account.verified ? 'Identity is already verified.' : reason };
      const blockers = Array.isArray(account.blockers) ? account.blockers.filter((item) => item !== 'Live execution is disabled.') : [];
      if (!allowed) blockers.push(reason);
      return {
        ...account,
        manualSynchronization: action.available
          ? { available: true, reason: 'Confirmation is required before the request is sent.' }
          : { available: false, reason },
        authorization: { active: allowed, reason },
        blockers,
        actions: {
          verify,
          initial_collection: action,
          refresh_profile: action,
          refresh_content: action,
          full_synchronization: action,
        },
      };
    });
    result.liveExecution = 'disabled';
    sendRead(res, result);
  }));

  router.get('/history', gate, handle(async (req, res) => {
    sendRead(res, await readSynchronizationHistory(req.query));
  }));

  router.get('/providers', gate, handle(async (req, res) => {
    sendRead(res, await readProviderReadiness());
  }));

  router.get('/requests/:requestKey', gate, handle(async (req, res) => {
    const admin = await attachOperatorGrants(req.admin);
    const result = await readOperationProgress(req.params.requestKey, admin);
    if (!result.ok) return res.status(result.status || 404).json({ success: false, code: result.code, message: result.message });
    sendRead(res, result);
  }));

  router.post('/accounts/:accountId/verify', gate, handle(async (req, res) => accept('verify', req, res)));
  router.post('/accounts/:accountId/collect', gate, handle(async (req, res) => accept('collect', req, res)));
  router.post('/accounts/:accountId/refresh-profile', gate, handle(async (req, res) => accept('refresh-profile', req, res)));
  router.post('/accounts/:accountId/refresh-content', gate, handle(async (req, res) => accept('refresh-content', req, res)));
  router.post('/accounts/:accountId/synchronize', gate, handle(async (req, res) => accept('synchronize', req, res)));

  return router;
}

const router = buildOperationsRouter();
module.exports = router;
module.exports.buildOperationsRouter = buildOperationsRouter;
