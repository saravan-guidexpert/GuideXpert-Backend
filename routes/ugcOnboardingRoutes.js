'use strict';

const express = require('express');
const requireAdmin = require('../middleware/requireAdmin');
const requireAdminSection = require('../middleware/requireAdminSection');
const requireUgcEnabled = require('../services/ugc/requireUgcEnabled');
const { UgcError } = require('../services/ugc/errors');
const { attachOperatorGrants, decideOperation } = require('../services/ugc/operations/permissions');
const registration = require('../services/ugc/onboarding/registration');
const execution = require('../services/ugc/onboarding/execute');
const schedule = require('../services/ugc/onboarding/schedule');
const historical = require('../services/ugc/historical/service');

function buildOnboardingRouter() {
  const router = express.Router();
  const gate = [requireUgcEnabled, requireAdmin, requireAdminSection('ugc', 'UGC Analytics access is required.')];

  function sendError(res, err) {
    if (err instanceof UgcError) {
      return res.status(err.status).json({ success: false, code: err.code, message: err.message });
    }
    console.error('[ugc] onboarding request failed');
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

  function send(res, result, status = 200) {
    if (!result.ok) {
      const code = result.status || (result.code === 'not_found' || result.code === 'account_unavailable' ? 404 : 409);
      return res.status(code).json({ success: false, code: result.code, message: result.message, providerRequests: 0 });
    }
    const body = { ...result };
    delete body.ok;
    return res.status(status).json({ success: true, ...body, providerRequests: Number(result.providerRequests) || 0 });
  }

  function onboardingEngine(req) {
    const factory = req.app.get('ugcOnboardingEngine');
    if (typeof factory === 'function') return factory();
    try {
      const { createOnboardingEngine } = require('../services/ugc/onboarding/localEngine');
      return createOnboardingEngine(process.env);
    } catch {
      return null;
    }
  }

  async function permit(req, permission) {
    const admin = await attachOperatorGrants(req.admin);
    const decision = decideOperation(admin, permission);
    if (!decision.allowed) {
      const error = new UgcError(decision.code, decision.status, decision.message);
      throw error;
    }
    return admin;
  }

  router.get('/', gate, handle(async (req, res) => {
    await permit(req, 'manage_creators');
    send(res, await registration.listInfluencers(req.query));
  }));

  router.post('/', gate, handle(async (req, res) => {
    const admin = await permit(req, 'manage_creators');
    send(res, await registration.registerInfluencer(admin._id, req.body || {}), 201);
  }));

  router.patch('/:accountId', gate, handle(async (req, res) => {
    const admin = await permit(req, 'manage_creators');
    send(res, await registration.updateInfluencer(admin._id, req.params.accountId, req.body || {}));
  }));

  router.post('/:accountId/archive', gate, handle(async (req, res) => {
    const admin = await permit(req, 'manage_creators');
    send(res, await registration.archiveInfluencer(admin._id, req.params.accountId));
  }));

  router.post('/:accountId/verification', gate, handle(async (req, res) => {
    const admin = await permit(req, 'verify_accounts');
    const body = req.body || {};
    if (body.maxExposureUsd != null || body.profileCapUsd != null || body.dailyCapUsd != null || body.preflight) {
      return send(res, { ok: false, code: 'ignored_client_budget', message: 'Verification limits are assigned by the server.' });
    }
    const { requestYouTubeVerification } = require('../services/ugc/onboarding/youtubeVerification');
    const youtube = await requestYouTubeVerification(admin._id, req.params.accountId, new Date(), {
      createEngine: req.app.get('ugcYouTubeEngine')
        || (() => require('../services/ugc/sync/scheduledHttp').createInteractiveYouTubeEngine()),
    });
    send(res, youtube || await execution.approveVerification(admin._id, req.params.accountId, { engine: onboardingEngine(req) }));
  }));

  router.post('/:accountId/collection', gate, handle(async (req, res) => {
    const admin = await permit(req, 'request_synchronization');
    const body = req.body || {};
    if (body.maxExposureUsd != null || body.profileCapUsd != null || body.contentCapUsd != null || body.preflight || body.authorizationKey) {
      return send(res, { ok: false, code: 'ignored_client_budget', message: 'Collection limits are assigned by the server.' });
    }
    send(res, await execution.approveInitialCollection(admin._id, req.params.accountId, { engine: onboardingEngine(req) }));
  }));

  router.post('/:accountId/schedule', gate, handle(async (req, res) => {
    const admin = await permit(req, 'manage_schedules');
    const body = req.body || {};
    if (body.budget || body.authorization || body.spendingLimit || body.preflight) {
      return send(res, { ok: false, code: 'ignored_client_budget', message: 'Schedule controls do not accept financial evidence from the browser.' });
    }
    send(res, await schedule.configureSchedule(admin._id, req.params.accountId, {
      cadence: body.cadence,
      enabled: body.enabled === true,
      paused: body.paused === true,
    }));
  }));

  // Historical collection. Reading and choosing never start a provider run. Confirmation records the admin's
  // choice (including whether collected posts are classified); the dispatcher performs the batches afterwards.
  const HISTORICAL_STATUS = {
    historical_collection_not_activated: 403,
    emergency_disabled: 403,
    confirmation_required: 400,
    invalid_authorization: 400,
    invalid_mode: 400,
    ignored_client_budget: 400,
    preflight_failed: 503,
  };

  function sendHistorical(res, result, status = 200) {
    if (!result.ok && !result.status && HISTORICAL_STATUS[result.code]) {
      return send(res, { ...result, status: HISTORICAL_STATUS[result.code] });
    }
    return send(res, result, status);
  }

  router.get('/:accountId/historical', gate, handle(async (req, res) => {
    await permit(req, 'manage_creators');
    sendHistorical(res, await historical.readHistoricalCollection(req.params.accountId));
  }));

  router.post('/:accountId/collection-mode', gate, handle(async (req, res) => {
    const admin = await permit(req, 'manage_creators');
    sendHistorical(res, await historical.setInitialCollectionMode(admin._id, req.params.accountId, (req.body || {}).mode));
  }));

  router.post('/:accountId/historical', gate, handle(async (req, res) => {
    const admin = await permit(req, 'request_synchronization');
    const body = req.body || {};
    if (Object.keys(body).some((key) => key !== 'resume')) {
      return sendHistorical(res, { ok: false, code: 'ignored_client_budget', message: 'Limits are assigned by the server, not the browser.' });
    }
    sendHistorical(res, await historical.prepareHistoricalCollection(admin._id, req.params.accountId, { resume: body.resume !== false }), 201);
  }));

  router.post('/:accountId/historical/approve', gate, handle(async (req, res) => {
    const admin = await permit(req, 'request_synchronization');
    sendHistorical(res, await historical.approveHistoricalCollection(admin._id, req.params.accountId, req.body || {}));
  }));

  router.post('/:accountId/historical/cancel', gate, handle(async (req, res) => {
    const admin = await permit(req, 'request_synchronization');
    sendHistorical(res, await historical.cancelHistoricalCollection(admin._id, req.params.accountId));
  }));

  router.get('/:accountId/status', gate, handle(async (req, res) => {
    await permit(req, 'manage_creators');
    send(res, await registration.readOnboardingStatus(req.params.accountId));
  }));

  router.post('/:accountId/finalize', gate, handle(async (req, res) => {
    const admin = await permit(req, 'manage_creators');
    const { finalizeAutomaticOnboarding } = require('../services/ugc/onboarding/finalize');
    send(res, await finalizeAutomaticOnboarding(req.params.accountId, { actorId: admin._id }));
  }));

  return router;
}

module.exports = buildOnboardingRouter();
