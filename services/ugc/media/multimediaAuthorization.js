'use strict';

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const mongoose = require('mongoose');
const UgcMultimediaAuthorization = require('../../../models/UgcMultimediaAuthorization');

const PRODUCTION_CODE = 'ugc-production-multimedia-1';
const LOCAL_CODE = 'ugc-first-multimodal-reel-1';
const RESERVATION_USD = 0.0071;
const LOCAL_AUTH_PATH = path.join(__dirname, '../../../.ugc-validation/proposed-multimodal-authorization.json');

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
  if (options.retireLocal !== false) {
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

  const existing = await UgcMultimediaAuthorization.findOne({ code: PRODUCTION_CODE }).lean();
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

  const doc = await UgcMultimediaAuthorization.findOneAndUpdate(
    { code: PRODUCTION_CODE },
    {
      $setOnInsert: {
        code: PRODUCTION_CODE,
        status: 'prepared_inactive',
        reservationUsd: RESERVATION_USD,
        remainingQuota: 1,
        maxQuota: 1,
        platform: 'instagram',
        contentType: 'reel',
        maxDurationSeconds: 30,
        maxFrames: 4,
        maxOutputTokens: 1024,
        promptVersion: 'ugc-genre-prompt-2',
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
          note: 'Replacement production-bound single-use authorization. Not activated.',
        }],
      },
      $set: {
        localAuthorizationRetired: true,
        supersedesLocalCode: LOCAL_CODE,
      },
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
  const auth = await UgcMultimediaAuthorization.findOne({ code: PRODUCTION_CODE }).lean();
  return {
    ok: true,
    productionCode: PRODUCTION_CODE,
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
  const doc = await UgcMultimediaAuthorization.findOneAndUpdate(
    {
      code: PRODUCTION_CODE,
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
    const current = await UgcMultimediaAuthorization.findOne({ code: PRODUCTION_CODE }).lean();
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
  const doc = await UgcMultimediaAuthorization.findOneAndUpdate(
    {
      code: PRODUCTION_CODE,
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

async function releaseMultimediaAuthorizationReservation(options = {}) {
  if (!mongoReady()) return { ok: false, code: 'mongo_unavailable' };
  if (!options.reservationToken) return { ok: false, code: 'reservation_token_required' };
  const now = options.now || new Date();
  const doc = await UgcMultimediaAuthorization.findOneAndUpdate(
    {
      code: PRODUCTION_CODE,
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
  const filter = {
    code: PRODUCTION_CODE,
    status: 'reserved',
  };
  if (options.reservationToken) filter.reservationToken = options.reservationToken;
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
};
