'use strict';

const express = require('express');
const requireAdmin = require('../middleware/requireAdmin');
const requireAdminSection = require('../middleware/requireAdminSection');
const requireUgcEnabled = require('../services/ugc/requireUgcEnabled');
const { UgcError } = require('../services/ugc/errors');
const { readOperationsOverview, readSynchronizationHistory, readProviderReadiness } = require('../services/ugc/operations/readiness');
const { isPreviewToken } = require('../services/ugc/operations/localActivation');
const { executionActivation } = require('../services/ugc/operations/productionActivation');
const { acceptLocalOperation, readOperationProgress } = require('../services/ugc/operations/localOperation');
const { attachOperatorGrants, decideOperation } = require('../services/ugc/operations/permissions');
const { updateAutomaticSchedule } = require('../services/ugc/sync/scheduledOccurrence');

const EXPECTED_APIFY_USER = 'DMESa3klvZdnInBLw';

async function readServerPreflight() {
  const activation = executionActivation(process.env);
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
    const activation = executionActivation(env);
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
    const activation = executionActivation(env);
    const admin = await attachOperatorGrants(req.admin);
    const grants = admin && Array.isArray(admin.ugcGrants) ? admin.ugcGrants : [];
    const permissionGranted = grants.includes('request_synchronization');
    let accessCode = 'available';
    let accessReason = 'An administrator with the synchronization permission can request one operation.';
    if (!activation.ok) {
      accessCode = 'local_execution_inactive';
      accessReason = activation.message || 'Local and production execution are inactive.';
    } else if (!permissionGranted) {
      accessCode = 'synchronization_permission_missing';
      accessReason = 'This administrator does not have the synchronization permission.';
    }
    const executionMode = activation.ok
      ? (activation.mode === 'production' ? 'production' : 'local')
      : 'disabled';
    const liveSyncFlag = env.UGC_LIVE_SYNC_ENABLED === 'true';
    result.liveExecution = activation.ok && liveSyncFlag ? 'enabled' : 'disabled';
    result.execution = {
      activationOk: activation.ok,
      activationMode: activation.ok ? activation.mode : null,
      liveSyncFlag,
      ownership: env.UGC_WATCHER_HANDOVER === 'released' ? 'vercel_cron' : 'local_or_unreleased',
      liveExecution: result.liveExecution,
      reason: !activation.ok
        ? (activation.message || 'Execution activation is inactive.')
        : (!liveSyncFlag
          ? 'UGC_LIVE_SYNC_ENABLED is not true on this runtime.'
          : 'Activation and live-sync flags permit provider transport. No authorization or spending limit applies.'),
    };
    result.localExecution = {
      available: accessCode === 'available',
      mode: accessCode === 'available' ? executionMode : 'disabled',
      code: accessCode,
      reason: accessReason,
    };
    result.access = {
      localExecution: accessCode === 'local_execution_inactive' ? 'inactive' : 'available',
      executionMode,
      synchronizationPermission: permissionGranted ? 'granted' : 'missing',
      code: accessCode,
      reason: accessReason,
    };
    result.accounts = result.accounts.map((account) => {
      let code = accessCode;
      let reason = accessReason;
      if (accessCode === 'available' && account.platform === 'youtube') {
        code = 'youtube_restricted';
        reason = 'YouTube synchronization remains restricted.';
      }
      const allowed = code === 'available';
      const action = {
        available: allowed && account.verified === true,
        code: allowed ? 'available' : code,
        reason: allowed ? 'Confirmation is required before the request is sent.' : reason,
      };
      const verify = {
        available: allowed && account.verified !== true,
        code: account.verified ? 'identity_verified' : action.code,
        reason: account.verified ? 'Identity is already verified.' : reason,
      };
      const blockers = Array.isArray(account.blockers) ? account.blockers.filter((item) => item !== 'Live execution is disabled.') : [];
      if (!allowed) blockers.push(reason);
      const automatic = account.policy && account.policy.enabled === true
        ? (account.policy.paused ? 'paused' : 'enabled')
        : 'disabled';
      if (automatic === 'paused') blockers.push(account.policy.pauseReason || 'Automatic synchronization is paused.');
      const scheduleEligible = activation.ok
        && liveSyncFlag
        && automatic === 'enabled'
        && account.platform === 'instagram'
        && account.verified === true;
      const schedule = {
        automatic,
        executionAvailable: scheduleEligible,
        executionAvailabilityReason: scheduleEligible
          ? 'The scheduler collects the five latest posts when the next 06:00 or 16:00 IST window opens.'
          : (!activation.ok
            ? 'Execution activation is inactive.'
            : (!liveSyncFlag
              ? 'Live synchronization flag is off.'
              : (automatic !== 'enabled' ? 'Automatic synchronization is not enabled for this account.' : 'Scheduler execution is not available.'))),
        profileIntervalMs: account.policy ? account.policy.profileIntervalMs : null,
        contentIntervalMs: account.policy ? account.policy.contentIntervalMs : null,
        maxContentItems: account.policy ? account.policy.maxContentItems : null,
        nextEligibleAt: account.policy ? account.policy.nextEligibleAt : null,
        lastAttemptedAt: account.policy ? account.policy.lastAttemptedAt : null,
        lastSucceededAt: account.policy ? account.policy.lastSucceededAt : null,
        manageable: permissionGranted && grants.includes('manage_schedules'),
      };
      return {
        ...account,
        manualSynchronization: action.available
          ? { available: true, reason: 'Confirmation is required before the request is sent.' }
          : { available: false, reason, code },
        // No authorization of any kind is needed for collection. The field stays so older readers keep working.
        authorization: { required: false, active: allowed, code: allowed ? 'not_required' : code, reason: allowed ? 'No authorization is needed.' : reason },
        blockers,
        actions: {
          verify,
          initial_collection: action,
          refresh_profile: action,
          refresh_content: action,
          full_synchronization: action,
        },
        schedule,
      };
    });
    sendRead(res, result);
  }));

  router.get('/history', gate, handle(async (req, res) => {
    sendRead(res, await readSynchronizationHistory(req.query));
  }));

  router.get('/providers', gate, handle(async (req, res) => {
    sendRead(res, await readProviderReadiness());
  }));

  // Protected non-provider synthetic multimedia diagnostic (FFmpeg/tmp/cleanup only).
  // Read-only w.r.t. financial authorizations — never prepare/retire/activate spend grants.
  router.post('/multimedia-runtime-diagnostic', gate, handle(async (req, res) => {
    const { runMultimediaRuntimeDiagnostic } = require('../services/ugc/media/runtimeDiagnostic');
    const result = await runMultimediaRuntimeDiagnostic({ env });
    if (!result.ok) {
      return res.status(result.httpStatus || 500).json({
        success: false,
        code: result.code || 'multimedia_runtime_failed',
        stage: result.failedStage || null,
        message: result.message || 'Multimedia runtime diagnostic failed.',
        providerRequests: 0,
        openaiRequests: 0,
        apifyRequests: 0,
        steps: result.steps || null,
        cleanup: result.cleanup || null,
        versions: result.versions || null,
        binaries: result.binaries || null,
        elapsedMs: result.elapsedMs || null,
      });
    }
    sendRead(res, result);
  }));

  // Strictly read-only authorization status. Preparation/retirement is script-only.
  router.get('/multimedia-authorization', gate, handle(async (req, res) => {
    const { readMultimediaAuthorizationStatus } = require('../services/ugc/media/multimediaAuthorization');
    sendRead(res, await readMultimediaAuthorizationStatus({ env }));
  }));

  // Read-only status of the single-use historical multimedia upgrade. Never executes anything.
  router.get('/historical-multimedia-upgrade', gate, handle(async (req, res) => {
    const { readHistoricalUpgradeStatus } = require('../services/ugc/classification/historicalMultimediaUpgrade');
    sendRead(res, await readHistoricalUpgradeStatus());
  }));

  // Queues exactly one authorized historical upgrade for the Vercel dispatcher. POST only.
  // Requires an administrator with the explicit approve_multimedia_upgrade grant, the exact content id,
  // the exact grant and financial-authorization codes, and a client request key (idempotency).
  // It performs no inference, no media download and no Actor run, and accepts no budget from the client.
  router.post('/historical-multimedia-upgrade/queue', gate, handle(async (req, res) => {
    const token = tokenFrom(req);
    if (isPreviewToken(token)) return refuseExecution(req, res);
    const admin = await attachOperatorGrants(req.admin);
    const decision = decideOperation(admin, 'approve_multimedia_upgrade');
    if (!decision.allowed) {
      return res.status(decision.status).json({ success: false, code: decision.code, message: decision.message, providerRequests: 0 });
    }
    const body = req.body || {};
    if (body.confirm !== true) {
      return res.status(400).json({ success: false, code: 'explicit_confirmation_required', providerRequests: 0 });
    }
    const { queueHistoricalUpgrade } = require('../services/ugc/classification/historicalMultimediaUpgrade');
    const result = await queueHistoricalUpgrade({
      env,
      contentId: body.contentId,
      grantCode: body.grantCode,
      authorizationCode: body.authorizationCode,
      requestKey: body.requestKey,
      actorId: req.admin._id,
      fetch: options.fetch,
      lookup: options.lookup,
    });
    if (!result.ok) {
      return res.status(result.status || 409).json({
        success: false,
        code: result.code,
        missing: result.missing || undefined,
        reason: result.reason || undefined,
        message: 'The historical upgrade was not queued.',
        providerRequests: 0,
        openaiRequests: 0,
        apifyActorRuns: 0,
        ignoredClientBudget: Boolean(body.budget || body.authorization || body.spendingLimit || body.reservationUsd),
      });
    }
    return res.status(result.status).json({
      success: true,
      queued: result.queued === true,
      duplicate: result.duplicate === true,
      grant: result.grant,
      handoff: result.handoff || null,
      providerRequests: 0,
      openaiRequests: 0,
      apifyActorRuns: 0,
      message: result.message || 'Already queued for this request key.',
    });
  }));

  // Read-only automatic classification status: policy, capacity, pipeline counts, audio evidence, attempts.
  // Amounts are returned only to an administrator holding the view_financials grant. Never executes anything.
  router.get('/classification-status', gate, handle(async (req, res) => {
    const { readClassificationStatus } = require('../services/ugc/operations/classificationStatus');
    const admin = await attachOperatorGrants(req.admin);
    const includeFinancials = decideOperation(admin, 'view_financials').allowed === true;
    sendRead(res, { ...(await readClassificationStatus({ env, includeFinancials })), financialsIncluded: includeFinancials });
  }));

  // Read-only inventory of every Instagram post by classification state (queued with media ready, waiting for a
  // retry, media expired, historical, failed, already classified). Starts no request and changes nothing.
  router.get('/classification-inventory', gate, handle(async (req, res) => {
    const { readClassificationInventory } = require('../services/ugc/operations/classificationInventory');
    sendRead(res, await readClassificationInventory());
  }));

  // ---- Permanent automation controls -------------------------------------------------------------------------
  // Settings, pause, resume and emergency stop are written by the administrator who holds the manage_schedules grant
  // (a super administrator may also act). Every change is audited. None of them accepts an amount, and none starts a
  // provider request.
  async function automationManager(req, res) {
    const admin = await attachOperatorGrants(req.admin);
    if (admin && admin.isSuperAdmin === true) return admin;
    const decision = decideOperation(admin, 'manage_schedules');
    if (!decision.allowed) {
      res.status(403).json({
        success: false,
        code: 'operational_permission_required',
        message: 'Changing automation settings needs the manage_schedules grant.',
        providerRequests: 0,
      });
      return null;
    }
    return admin;
  }

  function automationActor(req, body) {
    const reason = String((body && body.reason) || '').slice(0, 200);
    return { actorId: String(req.admin._id), reason, note: reason };
  }

  async function sendAutomationSettings(res) {
    const automation = require('../services/ugc/automation/settings');
    const settings = await automation.readSettings();
    return sendRead(res, {
      settings,
      effective: {
        sync: automation.decide(settings, 'sync', env),
        classification: automation.decide(settings, 'classification', env),
      },
      environment: { emergencyPause: env.UGC_EMERGENCY_PAUSE === 'true' },
      audit: await automation.readAudit(20),
      providerRequests: 0,
    });
  }

  router.get('/automation-settings', gate, handle(async (req, res) => sendAutomationSettings(res)));

  router.put('/automation-settings', gate, handle(async (req, res) => {
    if (!(await automationManager(req, res))) return undefined;
    const automation = require('../services/ugc/automation/settings');
    const body = req.body || {};
    const result = await automation.updateSettings(
      { automaticSyncEnabled: body.automaticSyncEnabled, automaticClassificationEnabled: body.automaticClassificationEnabled },
      automationActor(req, body)
    );
    if (!result.ok) {
      const status = result.code === 'mongo_unavailable' ? 503 : 400;
      return res.status(status).json({ success: false, code: result.code, field: result.field || null, providerRequests: 0 });
    }
    return sendAutomationSettings(res);
  }));

  const AUTOMATION_ACTIONS = {
    pause: 'pauseAutomation',
    resume: 'resumeAutomation',
    'emergency-stop': 'emergencyStop',
    'emergency-resume': 'emergencyResume',
  };
  for (const [path, fn] of Object.entries(AUTOMATION_ACTIONS)) {
    router.post(`/automation/${path}`, gate, handle(async (req, res) => {
      if (!(await automationManager(req, res))) return undefined;
      const automation = require('../services/ugc/automation/settings');
      const result = await automation[fn](automationActor(req, req.body || {}));
      if (!result.ok) return res.status(503).json({ success: false, code: result.code, providerRequests: 0 });
      return sendAutomationSettings(res);
    }));
  }

  // One influencer's automatic sync switch. It turns collection on or off and pauses or resumes it for that
  // account only. The schedule is always 06:00 and 16:00 IST and the five latest posts.
  router.put('/automation/accounts/:accountId', gate, handle(async (req, res) => {
    if (!(await automationManager(req, res))) return undefined;
    const { isValidObjectId } = require('mongoose');
    if (!isValidObjectId(req.params.accountId)) {
      return res.status(400).json({ success: false, code: 'invalid_account', providerRequests: 0 });
    }
    const body = req.body || {};
    for (const field of ['enabled', 'paused']) {
      if (body[field] !== undefined && typeof body[field] !== 'boolean') {
        return res.status(400).json({ success: false, code: 'invalid_value', field, providerRequests: 0 });
      }
    }
    if (body.enabled === undefined && body.paused === undefined) {
      return res.status(400).json({ success: false, code: 'nothing_to_change', providerRequests: 0 });
    }
    const UgcSyncPolicy = require('../models/UgcSyncPolicy');
    const current = await UgcSyncPolicy.findOne({ accountId: req.params.accountId }).select('enabled paused').lean();
    const enabled = body.enabled === undefined ? Boolean(current && current.enabled) : body.enabled;
    const paused = body.paused === undefined ? Boolean(current && current.paused) : body.paused;
    const result = await updateAutomaticSchedule(req.params.accountId, { enabled, paused }, req.admin._id);
    if (!result.ok) {
      return res.status(result.code === 'account_unavailable' ? 404 : 409).json({
        success: false,
        code: result.code,
        message: result.message,
        providerRequests: 0,
      });
    }
    await require('../services/ugc/automation/settings').recordAudit(
      'account_sync_changed',
      { accountId: String(req.params.accountId), enabled, paused },
      { actorId: String(req.admin._id) }
    );
    return res.status(200).json({
      success: true,
      providerRequests: 0,
      accountId: String(req.params.accountId),
      enabled: result.policy ? result.policy.enabled === true : enabled,
      paused: result.policy ? result.policy.paused === true : paused,
      message: result.message,
    });
  }));

  // Everything the Automation Settings page needs in one read. No amounts. Starts no request.
  router.get('/automation-overview', gate, handle(async (req, res) => {
    const { readAutomationOverview } = require('../services/ugc/automation/overview');
    sendRead(res, await readAutomationOverview({ env }));
  }));

  // Informational spend (Apify and OpenAI), requests, per-content cost, estimated versus actual, unresolved
  // exposure, provider balance. It never blocks work. Amounts need the view_financials grant.
  router.get('/financial-summary', gate, handle(async (req, res) => {
    const admin = await attachOperatorGrants(req.admin);
    const decision = decideOperation(admin, 'view_financials');
    if (!decision.allowed) {
      return res.status(decision.status).json({ success: false, code: decision.code, message: decision.message, providerRequests: 0 });
    }
    const { readFinancialSummary } = require('../services/ugc/automation/financialSummary');
    sendRead(res, await readFinancialSummary({ env, readCredit: options.readCredit }));
  }));

  // Read-only comparison of multimedia expenditure with the ugc_budget_days ledger.
  router.get('/multimedia-expenditure', gate, handle(async (req, res) => {
    const admin = await attachOperatorGrants(req.admin);
    const decision = decideOperation(admin, 'view_financials');
    if (!decision.allowed) {
      return res.status(decision.status).json({ success: false, code: decision.code, message: decision.message, providerRequests: 0 });
    }
    const { verifyMultimediaExpenditure } = require('../services/ugc/media/expenditureVerification');
    sendRead(res, await verifyMultimediaExpenditure());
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

  router.post('/accounts/:accountId/schedule', gate, handle(async (req, res) => {
    const activation = executionActivation(env);
    if (!activation.ok) {
      return res.status(403).json({
        success: false,
        code: 'live_execution_disabled',
        message: activation.message,
        providerRequests: 0,
      });
    }
    const admin = await attachOperatorGrants(req.admin);
    const decision = decideOperation(admin, 'manage_schedules');
    if (!decision.allowed) {
      return res.status(decision.status).json({ success: false, code: decision.code, message: decision.message, providerRequests: 0 });
    }
    const result = await updateAutomaticSchedule(req.params.accountId, req.body || {}, req.admin._id);
    if (!result.ok) {
      return res.status(403).json({ success: false, code: result.code, message: result.message, providerRequests: 0 });
    }
    return res.status(200).json({
      success: true,
      providerRequests: 0,
      executionAvailable: false,
      message: result.message,
      paused: result.policy ? result.policy.paused === true : false,
      enabled: result.policy ? result.policy.enabled === true : false,
    });
  }));

  return router;
}

const router = buildOperationsRouter();
module.exports = router;
module.exports.buildOperationsRouter = buildOperationsRouter;
