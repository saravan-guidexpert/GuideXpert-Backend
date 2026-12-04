'use strict';

/**
 * Narrow, single-use historical multimedia upgrade for one owner-approved reel.
 *
 * There is no unrestricted reclassification here. Execution exists only as:
 *   admin POST (queue + encrypted handoff)  ->  Vercel dispatcher step (claim + run)
 * Both are bound to one content id, one append-only upgrade grant, and one financial authorization.
 * Nothing here runs on GET, on dashboard load, on ordinary synchronization, or from a local script.
 */

const mongoose = require('mongoose');
const UgcContent = require('../../../models/UgcContent');
const UgcContentClassification = require('../../../models/UgcContentClassification');
const UgcClassificationAttempt = require('../../../models/UgcClassificationAttempt');
const UgcProviderExecution = require('../../../models/UgcProviderExecution');
const UgcMultimediaAuthorization = require('../../../models/UgcMultimediaAuthorization');
const UgcHistoricalUpgradeGrant = require('../../../models/UgcHistoricalUpgradeGrant');
const {
  prepareProductionMultimediaAuthorization,
  activateMultimediaAuthorization,
} = require('../media/multimediaAuthorization');
const { captureMediaHandoffFromRaw, peekMediaHandoff } = require('../media/handoff');
const { processSameInvocationMultimedia } = require('../media/sameInvocation');
const { getUgcConnection } = require('../db/connection');
const { connectionIdentity, decideScheduledMode } = require('../sync/productionScheduleGate');
const { humanProtectedClassification, humanReviewedClassification } = require('./lifecycle');
const {
  APPROVED_CONTENT_ID,
  APPROVED_PLATFORM_CONTENT_ID,
  GRANT_CODE,
  AUTHORIZATION_CODE,
  TARGET_VERSION,
  EXPECTED_PRIOR_VERSION,
  readGrant,
  publicGrantView,
  createPreparedGrant,
  authorizeGrant,
  queueGrant,
  markHandoffReady,
  returnUnspent,
  claimQueuedGrant,
  finishGrant,
  failStaleRunning,
} = require('./historicalUpgradeGrant');

const APPROVED_SHORTCODE = 'DaK8b0FOpqF';
const UPGRADE_REASON = 'Owner-approved single-use v3 multimedia upgrade with transcript for the first full multimodal genre classification.';
// Verified worst-case request bound (see report): $0.006499. The reservation adds a small margin.
const RESERVATION_USD = 0.0066;
const HANDOFF_TTL_MS = 30 * 60 * 1000;

function approvedObjectId() {
  return new mongoose.Types.ObjectId(APPROVED_CONTENT_ID);
}

/**
 * Legacy gate for a first upgrade of a metadata-only classification (v1 -> v2). Kept unchanged:
 * a content item that already has a multimedia version never passes it.
 */
async function assertHistoricalUpgradeEligible(options = {}) {
  const contentId = String(options.contentId || APPROVED_CONTENT_ID);
  if (contentId !== APPROVED_CONTENT_ID) {
    return { ok: false, code: 'content_not_approved_for_historical_upgrade' };
  }
  const content = await UgcContent.findById(APPROVED_CONTENT_ID).lean();
  if (!content) return { ok: false, code: 'content_missing' };
  if (content.platform !== 'instagram' || content.contentType !== 'reel') {
    return { ok: false, code: 'content_type_not_supported' };
  }
  if (String(content.platformContentId) !== APPROVED_PLATFORM_CONTENT_ID) {
    return { ok: false, code: 'platform_content_mismatch' };
  }
  const active = await UgcContentClassification.findOne({ contentId: approvedObjectId(), active: true }).lean();
  if (active && humanProtectedClassification(active)) {
    return { ok: false, code: 'human_locked', classification: active };
  }
  if (active && active.evidenceMode && active.evidenceMode !== 'metadata_only') {
    return { ok: false, code: 'multimedia_upgrade_already_applied', classification: active };
  }
  const attempt = await UgcClassificationAttempt.findOne({ contentId: approvedObjectId() }).lean();
  if (attempt && attempt.upgrade && attempt.upgrade.at) {
    return { ok: false, code: 'multimedia_upgrade_already_recorded', attempt };
  }
  const duration = content.durationSeconds && content.durationSeconds.availability === 'present'
    ? Number(content.durationSeconds.value)
    : null;
  if (duration != null && duration > 30) {
    return { ok: false, code: 'duration_exceeds_limit', durationSeconds: duration };
  }
  return {
    ok: true,
    content,
    classification: active || null,
    attempt: attempt || null,
    reason: UPGRADE_REASON,
  };
}

/**
 * Eligibility for the granted v3 attempt. The superseded row must be exactly the row the grant names,
 * must not be human-reviewed, and no version at or above the target may exist yet.
 */
async function assertGrantedUpgradeEligible(grant, options = {}) {
  if (!grant) return { ok: false, code: 'grant_missing' };
  const contentId = String(options.contentId || grant.contentId);
  if (contentId !== APPROVED_CONTENT_ID || String(grant.contentId) !== APPROVED_CONTENT_ID) {
    return { ok: false, code: 'content_not_approved_for_historical_upgrade' };
  }
  const content = await UgcContent.findById(APPROVED_CONTENT_ID).lean();
  if (!content) return { ok: false, code: 'content_missing' };
  if (content.platform !== 'instagram' || content.contentType !== 'reel') {
    return { ok: false, code: 'content_type_not_supported' };
  }
  if (String(content.platformContentId) !== String(grant.platformContentId)) {
    return { ok: false, code: 'platform_content_mismatch' };
  }
  const active = await UgcContentClassification.findOne({ contentId: approvedObjectId(), active: true }).lean();
  if (!active) return { ok: false, code: 'no_authoritative_classification' };
  if (humanReviewedClassification(active)) return { ok: false, code: 'human_reviewed', classification: active };
  if (String(active._id) !== String(grant.priorClassificationId) || Number(active.version) !== Number(grant.expectedPriorVersion)) {
    return { ok: false, code: 'authoritative_classification_changed', classification: active };
  }
  const reached = await UgcContentClassification.findOne({
    contentId: approvedObjectId(),
    version: { $gte: grant.targetVersion },
  }).select('_id version').lean();
  if (reached) return { ok: false, code: 'target_version_already_exists' };
  const attempt = await UgcClassificationAttempt.findOne({ contentId: approvedObjectId() }).lean();
  if (!attempt) return { ok: false, code: 'attempt_missing' };
  const duration = content.durationSeconds && content.durationSeconds.availability === 'present'
    ? Number(content.durationSeconds.value)
    : null;
  if (duration != null && duration > 30) return { ok: false, code: 'duration_exceeds_limit', durationSeconds: duration };
  return { ok: true, content, classification: active, attempt };
}

/**
 * Read the existing authorized provider dataset (run metadata + dataset items). Never starts an Actor run.
 */
async function recoverHistoricalRawItem(options = {}) {
  const env = options.env || process.env;
  const content = options.content;
  const executionId = content.lastSourceExecutionId || content.firstSourceExecutionId;
  if (!executionId) return { ok: false, code: 'source_execution_missing' };
  const execution = await UgcProviderExecution.findById(executionId).lean();
  if (!execution || !execution.providerRunId) {
    return { ok: false, code: 'provider_run_missing' };
  }
  const token = String(env.APIFY_API_TOKEN || '').trim();
  if (!token) return { ok: false, code: 'apify_token_missing' };
  const fetchImpl = options.fetch || globalThis.fetch;
  const runRes = await fetchImpl(`https://api.apify.com/v2/actor-runs/${execution.providerRunId}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });
  const runBody = await runRes.json();
  const datasetId = runBody && runBody.data && runBody.data.defaultDatasetId;
  if (!datasetId) {
    return { ok: false, code: 'provider_dataset_missing', httpStatus: runRes.status };
  }
  const dsRes = await fetchImpl(`https://api.apify.com/v2/datasets/${datasetId}/items?format=json&limit=50`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });
  const items = await dsRes.json();
  const arr = Array.isArray(items) ? items : [];
  const raw = arr.find((item) => (
    String(item && item.id) === APPROVED_PLATFORM_CONTENT_ID
    || String(item && item.shortCode) === APPROVED_SHORTCODE
    || (typeof item?.url === 'string' && item.url.includes(APPROVED_SHORTCODE))
  ));
  if (!raw || typeof raw.videoUrl !== 'string' || !raw.videoUrl) {
    return { ok: false, code: 'historical_video_url_missing', datasetId, itemCount: arr.length };
  }
  return {
    ok: true,
    code: 'recovered_from_existing_provider_dataset',
    apifyRequests: 2, // run metadata + dataset read (no new actor run / charge)
    newActorRun: false,
    providerRunId: execution.providerRunId,
    datasetId,
    raw: { ...raw, id: APPROVED_PLATFORM_CONTENT_ID },
    media: {
      hasVideoUrl: true,
      durationSec: raw.durationSec != null ? raw.durationSec : null,
      type: raw.type || null,
      captionLength: typeof raw.caption === 'string' ? raw.caption.length : 0,
    },
  };
}

async function captureHistoricalHandoff(raw, options = {}) {
  const captured = await captureMediaHandoffFromRaw(raw, {
    platform: 'instagram',
    platformContentId: APPROVED_PLATFORM_CONTENT_ID,
    contentType: 'reel',
    contentId: APPROVED_CONTENT_ID,
  }, {
    ...options,
    // The earlier handoff for this content was consumed; this explicit, grant-bound capture replaces it.
    rearmConsumed: true,
    ttlMs: options.ttlMs || HANDOFF_TTL_MS,
  });
  if (!captured.ok) {
    return { ok: false, code: captured.code || 'media_handoff_capture_failed', receipt: captured.receipt || null };
  }
  if (!captured.receipt || captured.receipt.durable !== true) {
    return { ok: false, code: (captured.receipt && captured.receipt.durableCode) || 'durable_handoff_required', receipt: captured.receipt || null };
  }
  const peek = await peekMediaHandoff('instagram', APPROVED_PLATFORM_CONTENT_ID, options);
  return {
    ok: true,
    code: captured.code,
    receipt: {
      readyCount: captured.receipt.readyCount,
      roles: captured.receipt.roles,
      durable: true,
      expiresAt: captured.receipt.expiresAt,
      earliestExpiry: captured.receipt.earliestExpiry,
      permanentStorage: false,
    },
    peek: peek ? { readyCount: peek.readyCount, durable: peek.durable === true, expiresAt: peek.expiresAt || null } : null,
  };
}

/**
 * Prepare (inactive) the grant and its paired financial authorization. Spends nothing, activates nothing.
 */
async function prepareHistoricalUpgrade(options = {}) {
  const now = options.now || new Date();
  const content = await UgcContent.findById(APPROVED_CONTENT_ID).lean();
  if (!content) return { ok: false, code: 'content_missing' };
  const active = await UgcContentClassification.findOne({ contentId: approvedObjectId(), active: true }).lean();
  if (!active) return { ok: false, code: 'no_authoritative_classification' };
  if (humanReviewedClassification(active)) return { ok: false, code: 'human_reviewed' };
  if (Number(active.version) !== EXPECTED_PRIOR_VERSION) {
    return { ok: false, code: 'unexpected_prior_version', version: active.version };
  }
  const attempt = await UgcClassificationAttempt.findOne({ contentId: approvedObjectId() }).select('_id').lean();
  const grant = await createPreparedGrant({
    now,
    actorId: options.actorId || null,
    contentId: approvedObjectId(),
    platformContentId: APPROVED_PLATFORM_CONTENT_ID,
    priorClassificationId: active._id,
    priorAttemptId: attempt ? attempt._id : null,
  });
  if (!grant.ok) return grant;
  const authorization = await prepareProductionMultimediaAuthorization({
    now,
    env: options.env,
    code: AUTHORIZATION_CODE,
    reservationUsd: options.reservationUsd || RESERVATION_USD,
    boundContentId: approvedObjectId(),
    boundPlatformContentId: APPROVED_PLATFORM_CONTENT_ID,
    upgradeGrantCode: GRANT_CODE,
    upgradeReason: UPGRADE_REASON,
    retireLocal: false,
    actorId: options.actorId || null,
    preparedNote: 'Single-use v3 authorization bound to one content id and one upgrade grant. Not activated.',
  });
  return {
    ok: grant.ok && authorization.ok,
    code: authorization.ok ? 'prepared_inactive' : authorization.code,
    grant: grant.grant,
    grantCreated: grant.created,
    authorization: authorization.authorization,
    authorizationCreated: authorization.created === true,
  };
}

/**
 * Owner-only activation (script). Two guarded transitions; a failure of the second reverts the first.
 */
async function authorizeHistoricalUpgrade(options = {}) {
  if (options.explicitOwnerApproval !== true) return { ok: false, code: 'explicit_owner_approval_required' };
  const now = options.now || new Date();
  const [grant, auth] = await Promise.all([
    readGrant(GRANT_CODE),
    UgcMultimediaAuthorization.findOne({ code: AUTHORIZATION_CODE }).lean(),
  ]);
  if (!grant || !auth) return { ok: false, code: 'not_prepared' };
  if (grant.status !== 'prepared_inactive' || auth.status !== 'prepared_inactive') {
    return { ok: false, code: 'not_in_prepared_state', grantStatus: grant.status, authorizationStatus: auth.status };
  }
  if (String(auth.boundContentId) !== String(grant.contentId) || auth.upgradeGrantCode !== grant.code) {
    return { ok: false, code: 'grant_authorization_pairing_mismatch' };
  }
  const authorizedGrant = await authorizeGrant({ explicitOwnerApproval: true, actorId: options.actorId || null, now, note: options.note });
  if (!authorizedGrant.ok) return authorizedGrant;
  const activated = await activateMultimediaAuthorization({
    explicitOwnerApproval: true,
    code: AUTHORIZATION_CODE,
    actorId: options.actorId || null,
    now,
    note: options.note || 'Owner explicitly activated the single-use v3 multimedia authorization.',
  });
  if (!activated.ok) {
    await UgcHistoricalUpgradeGrant.findOneAndUpdate(
      { code: GRANT_CODE, status: 'authorized' },
      {
        $set: { status: 'prepared_inactive' },
        $push: { events: { action: 'authorization_reverted', at: now, actorId: options.actorId || null, note: 'Financial authorization could not be activated; grant returned to prepared_inactive.' } },
      }
    );
    return { ok: false, code: activated.code, grantReverted: true };
  }
  return { ok: true, code: 'authorized', grant: authorizedGrant.grant, authorization: activated.authorization };
}

/** Read-only status. Never mutates. */
async function readHistoricalUpgradeStatus() {
  const [grant, auth, active] = await Promise.all([
    readGrant(GRANT_CODE),
    UgcMultimediaAuthorization.findOne({ code: AUTHORIZATION_CODE }).lean(),
    UgcContentClassification.findOne({ contentId: approvedObjectId(), active: true }).select('_id version evidenceMode locked reviewStatus promptVersion modelId').lean(),
  ]);
  const view = publicGrantView(grant);
  // Results written before the field was corrected carry priorPreserved:false after a successful promotion, which
  // wrongly implied the prior version was lost. Recompute from the retained row at read time and keep the stored
  // value visible; the stored audit record itself is never rewritten.
  if (view && view.result && view.result.priorStillAuthoritative === undefined && grant.priorClassificationId) {
    const prior = await UgcContentClassification.findById(grant.priorClassificationId).select('_id version').lean();
    view.result = {
      ...view.result,
      priorPreservedStored: view.result.priorPreserved,
      priorPreserved: Boolean(prior),
      priorVersion: prior ? prior.version : null,
      priorStillAuthoritative: Boolean(active && prior && String(active._id) === String(prior._id)),
      priorPreservedCorrection: 'recomputed_at_read_from_retained_version',
    };
  }
  return {
    grant: view,
    authorization: auth
      ? {
        code: auth.code,
        status: auth.status,
        reservationUsd: auth.reservationUsd,
        remainingQuota: auth.remainingQuota,
        boundContentId: auth.boundContentId ? String(auth.boundContentId) : null,
        spentUsd: auth.spentUsd,
      }
      : null,
    authoritative: active
      ? { version: active.version, evidenceMode: active.evidenceMode, locked: active.locked === true, reviewStatus: active.reviewStatus, promptVersion: active.promptVersion, modelId: active.modelId }
      : null,
    executesOnRead: false,
  };
}

function missingExecutionFlags(env) {
  const missing = [];
  if (env.UGC_CLASSIFICATION_ENABLED !== 'true') missing.push('UGC_CLASSIFICATION_ENABLED');
  if (env.UGC_MEDIA_DOWNLOAD_ENABLED !== 'true') missing.push('UGC_MEDIA_DOWNLOAD_ENABLED');
  if (env.UGC_MULTIMEDIA_APPROVAL !== 'owner-approved') missing.push('UGC_MULTIMEDIA_APPROVAL');
  if (env.UGC_TRANSCRIPTION_ENABLED !== 'true') missing.push('UGC_TRANSCRIPTION_ENABLED');
  if (!String(env.UGC_OPENAI_API_KEY || '').trim()) missing.push('UGC_OPENAI_API_KEY');
  if (!String(env.APIFY_API_TOKEN || '').trim()) missing.push('APIFY_API_TOKEN');
  return missing;
}

/**
 * The upgrade only ever runs inside the existing dispatcher. Queuing while that dispatcher is gated off
 * would let the encrypted handoff expire unused, so the queue refuses up front. Reads configuration only.
 */
function dispatcherReadiness(env, identityOverride) {
  if (env.UGC_DISPATCHER_ENABLED !== 'true') return { ok: false, code: 'dispatcher_not_activated' };
  let identity = identityOverride;
  if (!identity) {
    try {
      identity = connectionIdentity(getUgcConnection(env) || mongoose.connection);
    } catch {
      identity = connectionIdentity(mongoose.connection);
    }
  }
  const mode = decideScheduledMode(env, identity);
  return mode.ok ? { ok: true, mode: mode.mode } : { ok: false, code: mode.code };
}

/**
 * Queue exactly one authorized upgrade. This performs no inference and no media download:
 * it validates every binding, atomically moves the grant to queued, reads the existing Apify dataset,
 * and stores the media reference in the encrypted Atlas handoff for the dispatcher.
 */
async function queueHistoricalUpgrade(input = {}) {
  const env = input.env || process.env;
  const now = input.now || new Date();
  const contentId = String(input.contentId || '');
  if (contentId !== APPROVED_CONTENT_ID) {
    return { ok: false, status: 403, code: 'content_not_authorized_for_upgrade' };
  }
  if (input.grantCode !== GRANT_CODE || input.authorizationCode !== AUTHORIZATION_CODE) {
    return { ok: false, status: 403, code: 'authorization_binding_mismatch' };
  }
  const requestKey = String(input.requestKey || '');
  if (!/^[A-Za-z0-9._:-]{8,80}$/.test(requestKey)) {
    return { ok: false, status: 400, code: 'request_key_required' };
  }
  const grant = await readGrant(GRANT_CODE);
  if (!grant) return { ok: false, status: 404, code: 'grant_missing' };
  if (grant.requestKey === requestKey && ['queued', 'running', 'succeeded', 'failed'].includes(grant.status)) {
    return { ok: true, status: 200, queued: false, duplicate: true, grant: publicGrantView(grant) };
  }
  if (grant.status !== 'authorized') {
    return { ok: false, status: 409, code: `grant_${grant.status}`, grant: publicGrantView(grant) };
  }
  const auth = await UgcMultimediaAuthorization.findOne({ code: AUTHORIZATION_CODE }).lean();
  if (!auth || auth.status !== 'active' || !(auth.remainingQuota > 0)) {
    return { ok: false, status: 409, code: 'authorization_not_active' };
  }
  if (String(auth.boundContentId) !== APPROVED_CONTENT_ID || auth.upgradeGrantCode !== GRANT_CODE
    || String(grant.multimediaAuthorizationCode) !== AUTHORIZATION_CODE) {
    return { ok: false, status: 409, code: 'grant_authorization_pairing_mismatch' };
  }
  const missingFlags = missingExecutionFlags(env);
  if (missingFlags.length) {
    return { ok: false, status: 409, code: 'execution_not_enabled', missing: missingFlags };
  }
  const dispatcher = dispatcherReadiness(env, input.identity);
  if (!dispatcher.ok) return { ok: false, status: 409, code: 'dispatcher_not_ready', reason: dispatcher.code };
  const eligible = await assertGrantedUpgradeEligible(grant, { contentId });
  if (!eligible.ok) return { ok: false, status: 409, code: eligible.code };

  const queued = await queueGrant({ code: GRANT_CODE, requestKey, actorId: input.actorId || null, now });
  if (!queued.ok) return { ok: false, status: 409, code: queued.code, grant: publicGrantView(queued.grant) };
  if (queued.duplicate) return { ok: true, status: 200, queued: false, duplicate: true, grant: publicGrantView(queued.grant) };

  let capture = null;
  try {
    const recovered = await recoverHistoricalRawItem({ env, content: eligible.content, fetch: input.fetch });
    if (!recovered.ok) {
      await returnUnspent({ code: GRANT_CODE, requestKey, actorId: input.actorId || null, now, note: 'Media reference could not be recovered from the existing dataset.', detail: { code: recovered.code } });
      return { ok: false, status: 409, code: recovered.code, newActorRun: false, spent: false };
    }
    capture = await captureHistoricalHandoff(recovered.raw, { env, now, lookup: input.lookup, ttlMs: input.ttlMs });
    if (!capture.ok) {
      await returnUnspent({ code: GRANT_CODE, requestKey, actorId: input.actorId || null, now, note: 'Media reference could not be stored in the encrypted handoff.', detail: { code: capture.code } });
      return { ok: false, status: 409, code: capture.code, newActorRun: false, spent: false };
    }
    const ready = await markHandoffReady({
      code: GRANT_CODE,
      requestKey,
      actorId: input.actorId || null,
      now,
      handoffExpiresAt: capture.receipt.expiresAt ? new Date(capture.receipt.expiresAt) : new Date(now.getTime() + HANDOFF_TTL_MS),
    });
    if (!ready.ok) return { ok: false, status: 409, code: ready.code };
    return {
      ok: true,
      status: 202,
      queued: true,
      duplicate: false,
      grant: publicGrantView(ready.grant),
      handoff: {
        durable: true,
        readyCount: capture.receipt.readyCount,
        expiresAt: capture.receipt.expiresAt,
        earliestMediaExpiry: capture.receipt.earliestExpiry,
      },
      providerRequests: 0,
      openaiRequests: 0,
      apifyActorRuns: 0,
      apifyReads: recovered.apifyRequests,
      message: 'Queued. The Vercel dispatcher runs the single permitted attempt on its next invocation. Nothing was executed by this request.',
    };
  } catch (error) {
    await returnUnspent({ code: GRANT_CODE, requestKey, actorId: input.actorId || null, now, note: 'Queue failed before any paid work.', detail: { code: String((error && error.code) || 'queue_failed').slice(0, 60) } }).catch(() => null);
    return { ok: false, status: 500, code: 'queue_failed', spent: false };
  }
}

async function sanitizedResult(grant, outcome, startedMs) {
  const active = await UgcContentClassification.findOne({ contentId: approvedObjectId(), active: true }).select('_id version evidenceMode promptVersion modelId locked').lean();
  // priorPreserved means the superseded version still exists unchanged and is retained for audit. It does not
  // mean the prior version is still the active one: after a successful promotion it is retained but inactive.
  const priorRow = grant.priorClassificationId
    ? await UgcContentClassification.findById(grant.priorClassificationId).select('_id version active locked').lean()
    : null;
  const settlement = outcome && outcome.settlement ? outcome.settlement : null;
  const attempt = outcome && outcome.attempt ? outcome.attempt : null;
  return {
    outcome: outcome ? (outcome.code || null) : null,
    ok: Boolean(outcome && outcome.ok === true),
    promoted: Boolean(outcome && outcome.promoted === true),
    classificationVersion: outcome && outcome.classificationVersion != null ? outcome.classificationVersion : null,
    attemptStatus: attempt ? attempt.status : null,
    attemptErrorCode: attempt && attempt.error ? attempt.error.code || null : null,
    modelCalled: Boolean(outcome && outcome.modelCalled === true),
    chargeState: outcome && outcome.chargeState ? outcome.chargeState : null,
    transcriptState: outcome && outcome.transcriptState ? outcome.transcriptState : null,
    frameCount: outcome && outcome.tempStorage ? outcome.tempStorage.frameCount : null,
    usage: outcome && outcome.usage ? outcome.usage : null,
    spentUsd: outcome && outcome.spentUsd != null ? outcome.spentUsd : null,
    settlement: settlement
      ? {
        confirmedUsd: settlement.confirmedUsd,
        estimatedUsd: settlement.estimatedUsd,
        unresolvedExposureUsd: settlement.unresolvedExposureUsd,
        classificationState: settlement.classification ? settlement.classification.state : null,
        transcriptionState: settlement.transcription ? settlement.transcription.state : null,
      }
      : null,
    authoritative: active
      ? { id: String(active._id), version: active.version, evidenceMode: active.evidenceMode, promptVersion: active.promptVersion, modelId: active.modelId, locked: active.locked === true }
      : null,
    priorPreserved: Boolean(priorRow),
    priorVersion: priorRow ? priorRow.version : null,
    priorStillAuthoritative: Boolean(active && priorRow && String(active._id) === String(priorRow._id)),
    elapsedMs: Date.now() - startedMs,
  };
}

/**
 * Dispatcher step. Claims at most one queued grant and runs its single permitted attempt.
 * Idempotent and fail-closed: a lapsed lease is failed, never re-run.
 */
async function processQueuedHistoricalUpgrades(options = {}) {
  const env = options.env || process.env;
  const now = options.now || new Date();
  const started = Date.now();
  await failStaleRunning({ now });
  const pending = await UgcHistoricalUpgradeGrant.findOne({ status: 'queued', handoffReady: true, attemptsStarted: 0 }).select('_id').lean();
  if (!pending) return { ok: true, code: 'no_queued_upgrade', processed: 0 };
  const missingFlags = missingExecutionFlags(env);
  if (missingFlags.length) return { ok: true, code: 'execution_not_enabled', processed: 0, missing: missingFlags };

  const claim = await claimQueuedGrant({ now, owner: 'ugc-dispatch-historical-upgrade' });
  if (!claim.ok) return { ok: true, code: claim.code, processed: 0 };
  const { grant, claimToken } = claim;

  try {
    const eligible = await assertGrantedUpgradeEligible(grant, {});
    if (!eligible.ok) {
      await finishGrant({
        code: grant.code,
        claimToken,
        succeeded: false,
        note: 'Run refused before any paid work: eligibility failed.',
        result: { outcome: `ineligible_${eligible.code}`, ok: false, promoted: false, spentUsd: 0, priorPreserved: true, authoritativePreserved: true },
      });
      return { ok: false, code: `ineligible_${eligible.code}`, processed: 0 };
    }
    const outcome = await processSameInvocationMultimedia(eligible.content, {
      env,
      now,
      remainingMs: options.remainingMs,
      deadlineMs: options.deadlineMs,
      fetch: options.fetch,
      classify: options.classify,
      transcribe: options.transcribe,
      runner: options.runner,
      lookup: options.lookup,
      multimediaUpgrade: true,
      upgradeReason: UPGRADE_REASON,
      authorizationCode: grant.multimediaAuthorizationCode,
      upgradeGrantCode: grant.code,
      upgradeGrantClaimToken: claimToken,
      allowTranscription: env.UGC_TRANSCRIPTION_ENABLED === 'true',
      consumeAuthorization: true,
      approvedValidationWrite: true,
      classifyInProcess: true,
      requireBudgetCheck: true,
    });
    const paidOrCommitted = outcome.reservationRetained === true
      || outcome.processed === true
      || outcome.modelCalled === true;
    if (!paidOrCommitted) {
      // Nothing was spent or changed: keep the single use and the handoff (if still valid) for the next dispatch.
      await returnUnspent({
        code: grant.code,
        claimToken,
        fromRunning: true,
        note: 'Run ended before any paid work; the single use is preserved.',
        detail: { code: outcome.code || null },
        now,
      });
      return { ok: false, code: outcome.code || 'upgrade_not_run', processed: 0, returnedUnspent: true };
    }
    const result = await sanitizedResult(grant, outcome, started);
    const succeeded = outcome.ok === true && outcome.promoted === true && outcome.classificationVersion === grant.targetVersion;
    await finishGrant({
      code: grant.code,
      claimToken,
      succeeded,
      note: succeeded ? 'v3 validated, persisted and promoted.' : 'v3 not promoted; the previous authoritative classification is preserved.',
      result,
    });
    return { ok: succeeded, code: succeeded ? 'historical_upgrade_v3_promoted' : (outcome.code || 'historical_upgrade_v3_failed'), processed: 1, result };
  } catch (error) {
    // A paid submission may have started: fail closed, never re-run.
    await finishGrant({
      code: grant.code,
      claimToken,
      succeeded: false,
      note: 'Run raised an exception after claiming; failed closed.',
      result: { outcome: 'exception', exception: String((error && error.code) || 'upgrade_exception').slice(0, 60), ok: false, promoted: false, paidSubmissionPossible: true },
    });
    return { ok: false, code: 'upgrade_exception', processed: 1 };
  }
}

module.exports = {
  APPROVED_CONTENT_ID,
  APPROVED_PLATFORM_CONTENT_ID,
  GRANT_CODE,
  AUTHORIZATION_CODE,
  TARGET_VERSION,
  RESERVATION_USD,
  UPGRADE_REASON,
  assertHistoricalUpgradeEligible,
  assertGrantedUpgradeEligible,
  recoverHistoricalRawItem,
  captureHistoricalHandoff,
  prepareHistoricalUpgrade,
  authorizeHistoricalUpgrade,
  readHistoricalUpgradeStatus,
  queueHistoricalUpgrade,
  processQueuedHistoricalUpgrades,
  missingExecutionFlags,
  dispatcherReadiness,
};
