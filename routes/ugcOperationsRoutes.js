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
const UgcOperationalAuthorization = require('../models/UgcOperationalAuthorization');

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
    let accessReason = 'A local administrator with an active authorization can request one bounded operation.';
    if (!activation.ok) {
      accessCode = 'local_execution_inactive';
      accessReason = activation.message || 'Local and production execution are inactive.';
    } else if (!permissionGranted) {
      accessCode = 'synchronization_permission_missing';
      accessReason = 'This administrator does not have the synchronization permission.';
    }
    const now = Date.now();
    const authorizationRows = await UgcOperationalAuthorization.find({
      accountId: { $in: result.accounts.map((account) => account.accountId) },
    }).select('accountId status expiresAt scope remainingProfile remainingContent maxOccurrences cumulativeExposureUsd historicalExposure').lean();
    const financeAllowed = grants.includes('view_financials');
    const manualAuthorizationState = (accountId) => {
      const mine = authorizationRows.filter((row) => String(row.accountId) === String(accountId) && row.scope !== 'recurring');
      if (mine.some((row) => row.status === 'active' && new Date(row.expiresAt).getTime() > now)) return 'active';
      if (mine.some((row) => row.status === 'expired' || new Date(row.expiresAt).getTime() <= now)) return 'expired';
      return 'missing';
    };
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
          : 'Activation and live-sync flags permit provider transport; financial admission and authorization still apply per operation.'),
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
      const manualState = manualAuthorizationState(account.accountId);
      const recurring = authorizationRows
        .filter((row) => String(row.accountId) === String(account.accountId) && row.scope === 'recurring')
        .sort((left, right) => Number(right.status === 'active') - Number(left.status === 'active'))[0] || null;
      const recurringActive = Boolean(recurring && recurring.status === 'active' && new Date(recurring.expiresAt).getTime() > now);
      let code = accessCode;
      let reason = accessReason;
      if (accessCode === 'available' && account.platform === 'youtube') {
        code = 'youtube_restricted';
        reason = 'YouTube synchronization remains restricted.';
      } else if (accessCode === 'available' && manualState === 'expired') {
        code = 'manual_authorization_expired';
        reason = 'The manual (non-recurring) execution authorization has expired.';
      } else if (accessCode === 'available' && manualState !== 'active') {
        code = 'manual_authorization_missing';
        reason = recurringActive
          ? 'No active manual authorization. A recurring authorization exists for the scheduler only and cannot be consumed by manual actions.'
          : 'An active manual execution authorization is required for operator-triggered collection.';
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
      if (automatic === 'enabled' && !recurringActive) {
        blockers.push('An enabled policy does not authorize expenditure. A recurring authorization is required.');
      }
      if (automatic === 'paused') blockers.push(account.policy.pauseReason || 'Automatic synchronization is paused.');
      const scheduleEligible = activation.ok
        && liveSyncFlag
        && automatic === 'enabled'
        && recurringActive
        && account.platform === 'instagram'
        && account.verified === true;
      const schedule = {
        automatic,
        executionAvailable: scheduleEligible,
        executionAvailabilityReason: scheduleEligible
          ? 'Scheduler may consume the active recurring authorization when the next eligible window opens and financial admission passes.'
          : (!activation.ok
            ? 'Execution activation is inactive.'
            : (!liveSyncFlag
              ? 'Live synchronization flag is off.'
              : (!recurringActive
                ? 'No active recurring authorization.'
                : (automatic !== 'enabled' ? 'Automatic policy is not enabled.' : 'Scheduler execution is not available.')))),
        profileIntervalMs: account.policy ? account.policy.profileIntervalMs : null,
        contentIntervalMs: account.policy ? account.policy.contentIntervalMs : null,
        maxContentItems: account.policy ? account.policy.maxContentItems : null,
        nextEligibleAt: account.policy ? account.policy.nextEligibleAt : null,
        lastAttemptedAt: account.policy ? account.policy.lastAttemptedAt : null,
        lastSucceededAt: account.policy ? account.policy.lastSucceededAt : null,
        remainingOccurrences: recurringActive ? Math.min(Number(recurring.remainingProfile) || 0, Number(recurring.remainingContent) || 0) : 0,
        maximumOccurrences: recurring ? recurring.maxOccurrences || null : null,
        authorizationStatus: recurring ? recurring.status : 'missing',
        authorizationExpiresAt: recurring ? recurring.expiresAt : null,
        manageable: permissionGranted && grants.includes('manage_schedules'),
        financial: financeAllowed && recurring ? {
          cumulativeExposureUsd: recurring.cumulativeExposureUsd || null,
          historicalExposureUsd: recurring.historicalExposure ? recurring.historicalExposure.amountUsd : null,
        } : 'withheld',
      };
      return {
        ...account,
        manualSynchronization: action.available
          ? { available: true, reason: 'Confirmation is required before the request is sent.' }
          : { available: false, reason, code },
        authorization: {
          manual: { active: manualState === 'active', status: manualState, code, reason },
          recurring: {
            active: recurringActive,
            status: recurring ? recurring.status : 'missing',
            code: recurringActive ? 'recurring_active' : 'recurring_missing',
            reason: recurringActive
              ? 'Recurring authorization is reserved for the scheduler.'
              : 'No active recurring authorization.',
          },
          // Backward-compatible summary for existing UI: manual operator actions only.
          active: allowed,
          code,
          reason,
        },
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

  // Emergency pause and revocation of the recurring classification policy. Both only STOP spending.
  // Activation and resume are owner-only scripts and are intentionally not available here.
  async function policyControl(req, res, action) {
    const token = tokenFrom(req);
    if (isPreviewToken(token)) return refuseExecution(req, res);
    const admin = await attachOperatorGrants(req.admin);
    const decision = decideOperation(admin, 'manage_classification_policy').allowed
      ? decideOperation(admin, 'manage_classification_policy')
      : decideOperation(admin, 'approve_multimedia_upgrade');
    if (!decision.allowed) {
      return res.status(decision.status).json({ success: false, code: decision.code, message: decision.message, providerRequests: 0 });
    }
    const body = req.body || {};
    if (body.confirm !== true) {
      return res.status(400).json({ success: false, code: 'explicit_confirmation_required', providerRequests: 0 });
    }
    const policyService = require('../services/ugc/media/recurringPolicy');
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 200) : '';
    const result = action === 'pause'
      ? await policyService.pausePolicy({ actorId: req.admin._id, reason: reason || 'Paused by an administrator.' })
      : await policyService.revokePolicy({ actorId: req.admin._id, reason: reason || 'Revoked by an administrator.' });
    if (!result.ok) {
      return res.status(409).json({ success: false, code: result.code, message: 'The policy state did not change.', providerRequests: 0 });
    }
    return res.status(200).json({ success: true, code: result.code, status: result.policy.status, providerRequests: 0, openaiRequests: 0, apifyActorRuns: 0 });
  }
  router.post('/classification-policy/pause', gate, handle((req, res) => policyControl(req, res, 'pause')));
  router.post('/classification-policy/revoke', gate, handle((req, res) => policyControl(req, res, 'revoke')));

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
      recurringAuthorization: result.recurringAuthorization === true,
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
