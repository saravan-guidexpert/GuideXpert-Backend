'use strict';

/**
 * State machine and verification for the append-only historical upgrade grant.
 * Contains no provider, media or classification logic so lifecycle code can depend on it safely.
 *
 * prepared_inactive -> authorized (owner script)
 * authorized -> queued (admin POST) -> running (dispatcher lease) -> succeeded | failed
 * queued/running -> authorized again only when no paid work happened (returned_unspent)
 */

const { randomUUID } = require('crypto');
const mongoose = require('mongoose');
const UgcHistoricalUpgradeGrant = require('../../../models/UgcHistoricalUpgradeGrant');

const APPROVED_CONTENT_ID = '6b0da695560884340dd79d24';
const APPROVED_PLATFORM_CONTENT_ID = '3930219418973018757';
const GRANT_CODE = 'ugc-historical-upgrade-6b0da695-v3';
const AUTHORIZATION_CODE = 'ugc-production-multimedia-2';
const TARGET_VERSION = 3;
const EXPECTED_PRIOR_VERSION = 2;
const LEASE_MS = 5 * 60 * 1000;

function mongoReady() {
  return mongoose.connection && mongoose.connection.readyState === 1;
}

function event(action, input = {}) {
  return {
    action,
    at: input.now || new Date(),
    actorId: input.actorId || null,
    actor: input.actor ? String(input.actor).slice(0, 60) : null,
    note: String(input.note || '').slice(0, 240),
    detail: input.detail || null,
  };
}

async function readGrant(code = GRANT_CODE) {
  if (!mongoReady()) return null;
  return UgcHistoricalUpgradeGrant.findOne({ code }).lean();
}

/**
 * Safe, non-secret view for status responses.
 */
function publicGrantView(grant) {
  if (!grant) return null;
  return {
    code: grant.code,
    status: grant.status,
    contentId: String(grant.contentId),
    targetVersion: grant.targetVersion,
    expectedPriorVersion: grant.expectedPriorVersion,
    multimediaAuthorizationCode: grant.multimediaAuthorizationCode,
    attemptsStarted: grant.attemptsStarted,
    maxAttempts: grant.maxAttempts,
    queuedAt: grant.queuedAt || null,
    handoffReady: grant.handoffReady === true,
    startedAt: grant.startedAt || null,
    finishedAt: grant.finishedAt || null,
    result: grant.result || null,
  };
}

async function createPreparedGrant(input = {}) {
  if (!mongoReady()) return { ok: false, code: 'mongo_unavailable' };
  const now = input.now || new Date();
  const code = input.code || GRANT_CODE;
  const existing = await UgcHistoricalUpgradeGrant.findOne({ code }).lean();
  if (existing) return { ok: true, created: false, code: 'already_present', grant: existing };
  const grant = await UgcHistoricalUpgradeGrant.findOneAndUpdate(
    { code },
    {
      $setOnInsert: {
        code,
        status: 'prepared_inactive',
        contentId: input.contentId,
        platform: 'instagram',
        platformContentId: input.platformContentId,
        targetVersion: input.targetVersion || TARGET_VERSION,
        expectedPriorVersion: input.expectedPriorVersion || EXPECTED_PRIOR_VERSION,
        priorClassificationId: input.priorClassificationId,
        priorAttemptId: input.priorAttemptId || null,
        multimediaAuthorizationCode: input.multimediaAuthorizationCode || AUTHORIZATION_CODE,
        maxAttempts: 1,
        attemptsStarted: 0,
        neverOverrideHumanReview: true,
        events: [event('prepared_inactive', {
          now,
          actorId: input.actorId,
          note: 'Single-use historical upgrade grant prepared. Not authorized.',
          detail: {
            priorClassificationId: String(input.priorClassificationId),
            priorVersion: input.expectedPriorVersion || EXPECTED_PRIOR_VERSION,
            targetVersion: input.targetVersion || TARGET_VERSION,
          },
        })],
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  ).lean();
  return { ok: true, created: true, code: 'prepared_inactive', grant };
}

async function authorizeGrant(input = {}) {
  if (input.explicitOwnerApproval !== true) return { ok: false, code: 'explicit_owner_approval_required' };
  if (!mongoReady()) return { ok: false, code: 'mongo_unavailable' };
  const now = input.now || new Date();
  const grant = await UgcHistoricalUpgradeGrant.findOneAndUpdate(
    { code: input.code || GRANT_CODE, status: 'prepared_inactive', attemptsStarted: 0 },
    {
      $set: { status: 'authorized' },
      $push: { events: event('authorized', { now, actorId: input.actorId, note: input.note || 'Owner explicitly authorized exactly one further classification version for this content.' }) },
    },
    { new: true }
  ).lean();
  if (!grant) {
    const current = await readGrant(input.code || GRANT_CODE);
    return { ok: false, code: current ? `cannot_authorize_from_${current.status}` : 'grant_missing', grant: current };
  }
  return { ok: true, code: 'authorized', grant };
}

/** authorized -> queued. Atomic: only one caller wins; the same requestKey is idempotent. */
async function queueGrant(input = {}) {
  if (!mongoReady()) return { ok: false, code: 'mongo_unavailable' };
  const now = input.now || new Date();
  const code = input.code || GRANT_CODE;
  const requestKey = String(input.requestKey || '').slice(0, 80);
  if (!requestKey) return { ok: false, code: 'request_key_required' };
  const grant = await UgcHistoricalUpgradeGrant.findOneAndUpdate(
    { code, status: 'authorized', attemptsStarted: 0 },
    {
      $set: { status: 'queued', requestKey, queuedAt: now, queuedBy: input.actorId || null, handoffReady: false, handoffExpiresAt: null },
      $push: { events: event('queued', { now, actorId: input.actorId, note: 'Queued by an authenticated administrator for the Vercel dispatcher.' }) },
    },
    { new: true }
  ).lean();
  if (grant) return { ok: true, queued: true, duplicate: false, grant };
  const current = await readGrant(code);
  if (current && current.requestKey === requestKey && ['queued', 'running', 'succeeded', 'failed'].includes(current.status)) {
    return { ok: true, queued: false, duplicate: true, grant: current };
  }
  return { ok: false, code: current ? `cannot_queue_from_${current.status}` : 'grant_missing', grant: current };
}

async function markHandoffReady(input = {}) {
  const now = input.now || new Date();
  const grant = await UgcHistoricalUpgradeGrant.findOneAndUpdate(
    { code: input.code || GRANT_CODE, status: 'queued', requestKey: input.requestKey },
    {
      $set: { handoffReady: true, handoffExpiresAt: input.handoffExpiresAt || null },
      $push: { events: event('handoff_ready', { now, actorId: input.actorId, note: 'Encrypted media handoff stored for the dispatcher.', detail: { handoffExpiresAt: input.handoffExpiresAt ? new Date(input.handoffExpiresAt).toISOString() : null } }) },
    },
    { new: true }
  ).lean();
  return grant ? { ok: true, grant } : { ok: false, code: 'grant_not_queued' };
}

/** queued -> authorized again when nothing was spent (queue could not complete, or the run ended unpaid). */
async function returnUnspent(input = {}) {
  const now = input.now || new Date();
  const filter = { code: input.code || GRANT_CODE, status: { $in: ['queued', 'running'] }, attemptsStarted: input.fromRunning ? 1 : 0 };
  if (input.requestKey) filter.requestKey = input.requestKey;
  if (input.claimToken) filter.claimToken = input.claimToken;
  const grant = await UgcHistoricalUpgradeGrant.findOneAndUpdate(
    filter,
    {
      $set: {
        status: 'authorized',
        requestKey: null,
        queuedAt: null,
        queuedBy: null,
        handoffReady: false,
        handoffExpiresAt: null,
        claimToken: null,
        claimExpiresAt: null,
        startedAt: null,
        attemptsStarted: 0,
      },
      $push: { events: event('returned_unspent', { now, actorId: input.actorId, note: input.note || 'No paid work occurred; the single use is preserved.', detail: input.detail || null }) },
    },
    { new: true }
  ).lean();
  return grant ? { ok: true, grant } : { ok: false, code: 'grant_not_returnable' };
}

/** queued -> running. One lease holder; attemptsStarted becomes 1 and can never be reset after paid work. */
async function claimQueuedGrant(input = {}) {
  if (!mongoReady()) return { ok: false, code: 'mongo_unavailable' };
  const now = input.now || new Date();
  const claimToken = randomUUID().replace(/-/g, '');
  const grant = await UgcHistoricalUpgradeGrant.findOneAndUpdate(
    { status: 'queued', handoffReady: true, attemptsStarted: 0, handoffExpiresAt: { $gt: now } },
    {
      $set: {
        status: 'running',
        attemptsStarted: 1,
        claimToken,
        claimExpiresAt: new Date(now.getTime() + (input.leaseMs || LEASE_MS)),
        startedAt: now,
      },
      $push: { events: event('running', { now, actor: input.owner || 'ugc-dispatch', note: 'Dispatcher claimed the single permitted attempt.' }) },
    },
    { sort: { queuedAt: 1 }, new: true }
  ).lean();
  return grant ? { ok: true, grant, claimToken } : { ok: false, code: 'no_queued_upgrade' };
}

async function finishGrant(input = {}) {
  const now = input.now || new Date();
  const status = input.succeeded ? 'succeeded' : 'failed';
  const grant = await UgcHistoricalUpgradeGrant.findOneAndUpdate(
    { code: input.code || GRANT_CODE, status: 'running', claimToken: input.claimToken },
    {
      $set: { status, finishedAt: now, claimToken: null, claimExpiresAt: null, result: input.result || null },
      $push: { events: event(status, { now, actor: input.owner || 'ugc-dispatch', note: input.note || '', detail: input.result || null }) },
    },
    { new: true }
  ).lean();
  return grant ? { ok: true, grant } : { ok: false, code: 'grant_not_running' };
}

/**
 * A running grant whose lease lapsed without a result is failed closed. It is never re-run:
 * a paid submission may have started, and the single use is spent.
 */
async function failStaleRunning(input = {}) {
  const now = input.now || new Date();
  const grant = await UgcHistoricalUpgradeGrant.findOneAndUpdate(
    { status: 'running', claimExpiresAt: { $lte: now } },
    {
      $set: {
        status: 'failed',
        finishedAt: now,
        claimToken: null,
        claimExpiresAt: null,
        result: { outcome: 'abandoned_ambiguous', paidSubmissionPossible: true, authoritativePreserved: true },
      },
      $push: { events: event('failed', { now, actor: 'ugc-dispatch', note: 'Execution lease lapsed without a result. Failed closed; a paid submission may have started. Manual review required.' }) },
    },
    { new: true }
  ).lean();
  return grant ? { ok: true, grant } : { ok: false, code: 'no_stale_running' };
}

/**
 * Lifecycle-side check. Reads the grant from the database; caller-supplied objects are not trusted.
 * True only for the running grant, for that content, against that exact prior classification.
 */
async function verifyRunningGrant(options = {}, row = null) {
  const code = options.upgradeGrantCode;
  if (!code || !mongoReady()) return { ok: false, code: 'grant_not_supplied' };
  const grant = await UgcHistoricalUpgradeGrant.findOne({ code }).lean();
  if (!grant) return { ok: false, code: 'grant_missing' };
  if (grant.status !== 'running' || grant.attemptsStarted !== 1) return { ok: false, code: 'grant_not_running', grant };
  if (options.upgradeGrantClaimToken && grant.claimToken !== options.upgradeGrantClaimToken) {
    return { ok: false, code: 'grant_claim_mismatch', grant };
  }
  if (options.contentId && String(grant.contentId) !== String(options.contentId)) {
    return { ok: false, code: 'grant_content_mismatch', grant };
  }
  if (row) {
    if (String(grant.priorClassificationId) !== String(row._id)) return { ok: false, code: 'grant_prior_mismatch', grant };
    if (Number(row.version) !== Number(grant.expectedPriorVersion)) return { ok: false, code: 'grant_version_mismatch', grant };
  }
  return { ok: true, grant };
}

module.exports = {
  APPROVED_CONTENT_ID,
  APPROVED_PLATFORM_CONTENT_ID,
  GRANT_CODE,
  AUTHORIZATION_CODE,
  TARGET_VERSION,
  EXPECTED_PRIOR_VERSION,
  LEASE_MS,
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
  verifyRunningGrant,
};
