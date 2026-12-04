'use strict';

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const mongoose = require('mongoose');
const UgcMultimediaAuthorization = require('../../../models/UgcMultimediaAuthorization');
const { PROMPT_VERSION } = require('../classification/prompt');

const PRODUCTION_CODE = 'ugc-production-multimedia-1';
const LOCAL_CODE = 'ugc-first-multimodal-reel-1';
const RESERVATION_USD = 0.0071;
const LOCAL_AUTH_PATH = path.join(__dirname, '../../../.ugc-validation/proposed-multimodal-authorization.json');

/**
 * Which authorization a call refers to. An explicit code always wins. Otherwise the general
 * (unbound) authorization is used: the newest active or reserved one, falling back to the original
 * production code. A bound historical authorization can never be picked up implicitly.
 */
async function resolveCode(options = {}) {
  if (options.code) return options.code;
  const general = await UgcMultimediaAuthorization.findOne({
    boundContentId: null,
    status: { $in: ['active', 'reserved'] },
  }).sort({ createdAt: -1 }).select('code').lean();
  return general ? general.code : PRODUCTION_CODE;
}

function mongoReady() {
  return mongoose.connection && mongoose.connection.readyState === 1;
}

function isVercelRuntime(env = process.env) {
  return Boolean(env.VERCEL || env.VERCEL_ENV);
}

function mayWriteLocalAuthorizationFile(env = process.env) {
  // Vercel deployments are read-only outside /tmp. Never mkdir/write .ugc-validation there.
  return !isVercelRuntime(env);
}

function retireLocalAuthorizationFile(now = new Date(), env = process.env) {
  if (!mayWriteLocalAuthorizationFile(env)) {
    return {
      skipped: true,
      code: 'local_authorization_write_skipped_vercel',
      status: 'retired_superseded',
      codeName: LOCAL_CODE,
    };
  }
  let previous = null;
  try {
    previous = JSON.parse(fs.readFileSync(LOCAL_AUTH_PATH, 'utf8'));
  } catch {
    previous = null;
  }
  const retired = {
    ...(previous || {}),
    status: 'retired_superseded',
    code: LOCAL_CODE,
    armed: false,
    executed: false,
    retiredAt: now.toISOString(),
    updateReason: 'Superseded by production-bound ugc-production-multimedia-1. Local gate cannot execute independently.',
    productionTransfer: {
      transferable: false,
      supersededBy: PRODUCTION_CODE,
      requiresReplacementOwnerApproval: true,
      localScriptRefused: true,
      at: now.toISOString(),
    },
  };
  fs.mkdirSync(path.dirname(LOCAL_AUTH_PATH), { recursive: true, mode: 0o700 });
  fs.writeFileSync(LOCAL_AUTH_PATH, `${JSON.stringify(retired, null, 2)}\n`, { mode: 0o600 });
  return retired;
}

async function prepareProductionMultimediaAuthorization(options = {}) {
  const now = options.now || new Date();
  const env = options.env || process.env;
  let retiredLocal = null;
  if (options.retireLocal !== false && !options.code) {
    retiredLocal = retireLocalAuthorizationFile(now, env);
  }
  if (!mongoReady()) {
    return {
      ok: false,
      code: 'mongo_unavailable',
      localRetired: Boolean(retiredLocal && !retiredLocal.skipped),
      localWriteSkipped: Boolean(retiredLocal && retiredLocal.skipped),
      authorization: null,
    };
  }

  const code = options.code || PRODUCTION_CODE;
  const reservationUsd = Number.isFinite(Number(options.reservationUsd)) && Number(options.reservationUsd) > 0
    ? Number(options.reservationUsd)
    : RESERVATION_USD;
  const maxDurationSeconds = Number.isFinite(Number(options.maxDurationSeconds))
    ? Math.min(180, Math.max(1, Math.floor(Number(options.maxDurationSeconds))))
    : 30;
  const maxFrames = Number.isFinite(Number(options.maxFrames))
    ? Math.min(12, Math.max(1, Math.floor(Number(options.maxFrames))))
    : 4;
  const existing = await UgcMultimediaAuthorization.findOne({ code }).lean();
  if (existing && (existing.status === 'active' || existing.status === 'reserved' || existing.status === 'consumed')) {
    return {
      ok: true,
      code: 'already_present',
      created: false,
      activated: existing.status === 'active' || existing.status === 'reserved',
      localRetired: Boolean(retiredLocal && !retiredLocal.skipped),
      localWriteSkipped: Boolean(retiredLocal && retiredLocal.skipped),
      authorization: existing,
    };
  }

  const bound = options.boundContentId
    ? {
      boundContentId: options.boundContentId,
      boundPlatformContentId: options.boundPlatformContentId || null,
      historicalUpgrade: true,
      upgradeGrantCode: options.upgradeGrantCode || null,
      upgradeReason: options.upgradeReason || null,
      upgradeBoundAt: now,
    }
    : {};
  const doc = await UgcMultimediaAuthorization.findOneAndUpdate(
    { code },
    {
      $setOnInsert: {
        code,
        ...bound,
        status: 'prepared_inactive',
        reservationUsd,
        remainingQuota: 1,
        maxQuota: 1,
        platform: 'instagram',
        contentType: 'reel',
        maxDurationSeconds,
        maxFrames,
        requiresContentBinding: options.requiresContentBinding === true,
        maxOutputTokens: 1024,
        promptVersion: PROMPT_VERSION,
        taxonomyVersion: 'ugc-genres-1',
        classificationModel: 'gpt-6-luna',
        transcriptionModel: 'gpt-transcribe',
        retries: 0,
        providerFallback: false,
        storeProviderPayload: false,
        notes: 'Prepared inactive. Owner must explicitly activate before any multimedia spend.',
        audit: [{
          action: 'prepared_inactive',
          at: now,
          actorId: options.actorId || null,
          note: (options.preparedNote || 'Replacement production-bound single-use authorization. Not activated.').slice(0, 200),
        }],
      },
      ...(code === PRODUCTION_CODE
        ? { $set: { localAuthorizationRetired: true, supersedesLocalCode: LOCAL_CODE } }
        : {}),
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  ).lean();

  return {
    ok: true,
    code: 'prepared_inactive',
    created: !existing,
    activated: false,
    localRetired: Boolean(retiredLocal && !retiredLocal.skipped),
    localWriteSkipped: Boolean(retiredLocal && retiredLocal.skipped),
    authorization: doc,
    message: 'Production multimedia authorization is prepared but inactive. Explicit owner activation is required before spend.',
  };
}

async function readMultimediaAuthorizationStatus(options = {}) {
  if (!mongoReady()) {
    return {
      ok: false,
      code: 'mongo_unavailable',
      productionCode: PRODUCTION_CODE,
      status: null,
      executable: false,
    };
  }
  const code = await resolveCode(options);
  const auth = await UgcMultimediaAuthorization.findOne({ code }).lean();
  return {
    ok: true,
    productionCode: code,
    localCode: LOCAL_CODE,
    status: auth ? auth.status : 'missing',
    executable: Boolean(auth && auth.status === 'active' && auth.remainingQuota > 0),
    reservationUsd: auth ? auth.reservationUsd : RESERVATION_USD,
    remainingQuota: auth ? auth.remainingQuota : null,
    activatedAt: auth && auth.activatedAt ? auth.activatedAt.toISOString() : null,
    authorization: auth || null,
  };
}

/**
 * Fail-closed execution gate. Env UGC_MULTIMEDIA_APPROVAL alone is not enough.
 */
async function assertMultimediaExecutionAuthorized(options = {}) {
  const env = options.env || process.env;
  if (env.UGC_MULTIMEDIA_APPROVAL !== 'owner-approved') {
    return { ok: false, code: 'multimedia_env_not_approved', executable: false };
  }
  const status = await readMultimediaAuthorizationStatus(options);
  if (!status.ok) return { ok: false, code: status.code, executable: false };
  if (status.status === 'missing' || status.status === 'prepared_inactive') {
    return {
      ok: false,
      code: 'multimedia_authorization_inactive',
      executable: false,
      status: status.status,
      message: 'Production multimedia authorization exists only as prepared_inactive. Owner activation required.',
    };
  }
  if (status.status === 'reserved') {
    return { ok: false, code: 'multimedia_authorization_reserved', executable: false, status: status.status };
  }
  if (status.status === 'consumed' || status.status === 'revoked' || status.status === 'retired_superseded') {
    return { ok: false, code: 'multimedia_authorization_closed', executable: false, status: status.status };
  }
  if (status.status !== 'active' || !status.executable) {
    return { ok: false, code: 'multimedia_authorization_not_executable', executable: false, status: status.status };
  }
  return { ok: true, code: 'multimedia_authorization_active', executable: true, authorization: status.authorization };
}

async function activateMultimediaAuthorization(options = {}) {
  if (options.explicitOwnerApproval !== true) {
    return {
      ok: false,
      code: 'explicit_owner_approval_required',
      message: 'Activation requires explicitOwnerApproval: true from the owner.',
    };
  }
  if (!mongoReady()) return { ok: false, code: 'mongo_unavailable' };
  const now = options.now || new Date();
  const code = options.code || PRODUCTION_CODE;
  const current = await UgcMultimediaAuthorization.findOne({ code }).lean();
  if (current && current.requiresContentBinding === true && !current.boundContentId) {
    return {
      ok: false,
      code: 'content_binding_required',
      message: 'This authorization must be bound to one piece of content before it can be activated.',
      authorization: current,
    };
  }
  const doc = await UgcMultimediaAuthorization.findOneAndUpdate(
    {
      code,
      status: 'prepared_inactive',
      remainingQuota: { $gt: 0 },
    },
    {
      $set: {
        status: 'active',
        activatedAt: now,
        activatedBy: options.actorId || null,
      },
      $push: {
        audit: {
          action: 'activated',
          at: now,
          actorId: options.actorId || null,
          note: options.note || 'Owner explicitly activated production multimedia authorization.',
        },
      },
    },
    { new: true }
  ).lean();
  if (!doc) {
    const current = await UgcMultimediaAuthorization.findOne({ code: options.code || PRODUCTION_CODE }).lean();
    return {
      ok: false,
      code: current ? `cannot_activate_from_${current.status}` : 'multimedia_authorization_missing',
      authorization: current,
    };
  }
  return { ok: true, code: 'activated', authorization: doc };
}

/**
 * Atomically reserve the single-use grant before any paid provider submission.
 */
async function reserveMultimediaAuthorization(options = {}) {
  if (!mongoReady()) return { ok: false, code: 'mongo_unavailable' };
  const now = options.now || new Date();
  const reservationToken = randomUUID().replace(/-/g, '');
  const code = await resolveCode(options);
  const current = await UgcMultimediaAuthorization.findOne({ code }).lean();
  if (!current) {
    return { ok: false, code: 'multimedia_authorization_missing', reservationToken: null, authorization: null };
  }
  if (current.boundContentId) {
    const requested = options.contentId ? String(options.contentId) : null;
    if (!requested || requested !== String(current.boundContentId)) {
      return {
        ok: false,
        code: 'multimedia_authorization_content_mismatch',
        reservationToken: null,
        authorization: current,
        message: 'Authorization is bound to a specific historical content id and cannot reserve another.',
      };
    }
  }
  const doc = await UgcMultimediaAuthorization.findOneAndUpdate(
    {
      code,
      status: 'active',
      remainingQuota: { $gte: 1 },
      $or: [{ reservationToken: null }, { reservationToken: { $exists: false } }],
    },
    {
      $set: {
        status: 'reserved',
        remainingQuota: 0,
        reservationToken,
        reservedAt: now,
        reservedContentId: options.contentId || null,
        reservedPlatformContentId: options.platformContentId || null,
      },
      $push: {
        audit: {
          action: 'reserved',
          at: now,
          actorId: options.actorId || null,
          note: options.note || 'Single-use multimedia authorization reserved before paid submission.',
        },
      },
    },
    { new: true }
  ).lean();
  return {
    ok: Boolean(doc),
    code: doc ? 'reserved' : 'multimedia_authorization_not_reservable',
    reservationToken: doc ? reservationToken : null,
    authorization: doc || null,
  };
}

/**
 * Bind the active single-use authorization to one owner-approved historical content id.
 * Does not increase quota. Refuses if already bound to a different content or closed.
 */
async function bindMultimediaAuthorizationToContent(options = {}) {
  if (options.explicitOwnerApproval !== true) {
    return { ok: false, code: 'explicit_owner_approval_required' };
  }
  if (!mongoReady()) return { ok: false, code: 'mongo_unavailable' };
  if (!options.contentId || !options.platformContentId) {
    return { ok: false, code: 'content_identity_required' };
  }
  const now = options.now || new Date();
  const contentId = options.contentId;
  const platformContentId = String(options.platformContentId).trim();
  const code = await resolveCode(options);
  const current = await UgcMultimediaAuthorization.findOne({ code }).lean();
  if (!current) return { ok: false, code: 'multimedia_authorization_missing' };
  // A binding-required grant is bound while it is still inactive, so it can never be activated as a general authorization.
  const speechBinding = current.requiresContentBinding === true;
  const bindable = speechBinding ? ['prepared_inactive', 'active'] : ['active'];
  if (!bindable.includes(current.status) || !(current.remainingQuota > 0)) {
    return { ok: false, code: `cannot_bind_from_${current.status}`, authorization: current };
  }
  if (current.boundContentId && String(current.boundContentId) !== String(contentId)) {
    return {
      ok: false,
      code: 'multimedia_authorization_already_bound',
      authorization: current,
      message: 'Authorization is already bound to a different content id.',
    };
  }
  if (current.boundContentId && String(current.boundContentId) === String(contentId)) {
    return { ok: true, code: 'already_bound', authorization: current, created: false };
  }
  const doc = await UgcMultimediaAuthorization.findOneAndUpdate(
    {
      code,
      status: { $in: bindable },
      remainingQuota: { $gte: 1 },
      $or: [{ boundContentId: null }, { boundContentId: { $exists: false } }],
    },
    {
      $set: {
        boundContentId: contentId,
        boundPlatformContentId: platformContentId,
        ...(speechBinding ? {} : {
          historicalUpgrade: true,
          upgradeReason: options.reason || 'Owner-approved historical multimedia upgrade.',
          upgradeBoundAt: now,
        }),
      },
      $push: {
        audit: {
          action: speechBinding ? 'content_bound' : 'historical_upgrade_bound',
          at: now,
          actorId: options.actorId || null,
          note: options.reason || `Bound single-use multimedia authorization to content ${platformContentId}.`,
        },
      },
    },
    { new: true }
  ).lean();
  if (!doc) {
    const again = await UgcMultimediaAuthorization.findOne({ code }).lean();
    return { ok: false, code: 'multimedia_authorization_bind_failed', authorization: again };
  }
  return { ok: true, code: 'bound', authorization: doc, created: true };
}

async function releaseMultimediaAuthorizationReservation(options = {}) {
  if (!mongoReady()) return { ok: false, code: 'mongo_unavailable' };
  if (!options.reservationToken) return { ok: false, code: 'reservation_token_required' };
  const now = options.now || new Date();
  const doc = await UgcMultimediaAuthorization.findOneAndUpdate(
    {
      status: 'reserved',
      reservationToken: options.reservationToken,
    },
    {
      $set: {
        status: 'active',
        remainingQuota: 1,
        reservationToken: null,
        reservedAt: null,
        reservedContentId: null,
        reservedPlatformContentId: null,
      },
      $push: {
        audit: {
          action: 'reservation_released',
          at: now,
          actorId: options.actorId || null,
          note: options.note || 'Multimedia authorization reservation released after failed unpaid path.',
        },
      },
    },
    { new: true }
  ).lean();
  return {
    ok: Boolean(doc),
    code: doc ? 'reservation_released' : 'reservation_not_held',
    authorization: doc || null,
  };
}

async function consumeMultimediaAuthorization(options = {}) {
  if (!mongoReady()) return { ok: false, code: 'mongo_unavailable' };
  const now = options.now || new Date();
  const filter = { status: 'reserved' };
  if (options.reservationToken) filter.reservationToken = options.reservationToken;
  else filter.code = await resolveCode(options);
  const doc = await UgcMultimediaAuthorization.findOneAndUpdate(
    filter,
    {
      $set: {
        status: 'consumed',
        remainingQuota: 0,
        reservationToken: null,
        consumedAt: now,
        consumedContentId: options.contentId || null,
        consumedPlatformContentId: options.platformContentId || null,
        spentUsd: Number(options.spentUsd) || 0,
        settlement: options.settlement || null,
      },
      $push: {
        audit: {
          action: 'consumed',
          at: now,
          actorId: options.actorId || null,
          note: options.note || 'Single-use multimedia authorization consumed after reserved paid path.',
        },
      },
    },
    { new: true }
  ).lean();
  return {
    ok: Boolean(doc),
    code: doc ? 'consumed' : 'multimedia_authorization_not_reserved',
    authorization: doc || null,
  };
}

module.exports = {
  resolveCode,
  PRODUCTION_CODE,
  LOCAL_CODE,
  RESERVATION_USD,
  LOCAL_AUTH_PATH,
  isVercelRuntime,
  mayWriteLocalAuthorizationFile,
  retireLocalAuthorizationFile,
  prepareProductionMultimediaAuthorization,
  readMultimediaAuthorizationStatus,
  assertMultimediaExecutionAuthorized,
  activateMultimediaAuthorization,
  reserveMultimediaAuthorization,
  releaseMultimediaAuthorizationReservation,
  consumeMultimediaAuthorization,
  bindMultimediaAuthorizationToContent,
};
