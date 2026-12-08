'use strict';

const { randomUUID } = require('crypto');
const mongoose = require('mongoose');
const UgcMediaHandoff = require('../../../models/UgcMediaHandoff');
const { encryptPayload, decryptPayload, encryptionAvailable } = require('./handoffCrypto');

const DEFAULT_TTL_MS = 30 * 60 * 1000;
const CLAIM_LEASE_MS = 90 * 1000;

function handoffKey(platform, platformContentId) {
  return `${platform || 'instagram'}:${String(platformContentId || '').trim()}`;
}

function mongoReady() {
  return mongoose.connection && mongoose.connection.readyState === 1;
}

function itemExpired(item, now = Date.now()) {
  if (!item || !item.expiry) return false;
  const ms = new Date(item.expiry).getTime();
  return Number.isFinite(ms) && ms <= now;
}

function receiptFromDoc(doc) {
  if (!doc) return null;
  return {
    handoffId: doc.handoffId,
    platform: doc.platform,
    platformContentId: doc.platformContentId,
    contentType: doc.contentType || null,
    readyCount: doc.itemCount,
    roles: Array.isArray(doc.roles) ? doc.roles.slice() : [],
    earliestExpiry: doc.earliestItemExpiry ? new Date(doc.earliestItemExpiry).toISOString() : null,
    expiresAt: doc.expiresAt ? new Date(doc.expiresAt).toISOString() : null,
    temporary: true,
    permanentStorage: false,
    durable: true,
    status: doc.status,
  };
}

async function recoverStaleClaims(now = new Date()) {
  if (!mongoReady()) return { recovered: 0 };
  const result = await UgcMediaHandoff.updateMany(
    {
      status: 'claimed',
      claimExpiresAt: { $lte: now },
      expiresAt: { $gt: now },
    },
    {
      $set: {
        status: 'ready',
        claimToken: null,
        claimExpiresAt: null,
        claimedAt: null,
      },
    }
  );
  return { recovered: result.modifiedCount || 0 };
}

async function persistDurableHandoff(entry, options = {}) {
  if (!entry || !entry.platformContentId || !Array.isArray(entry.items) || !entry.items.length) {
    return { ok: false, code: 'media_reference_missing' };
  }
  if (!mongoReady()) return { ok: false, code: 'mongo_unavailable', durable: false };
  const env = options.env || process.env;
  if (!encryptionAvailable(env)) return { ok: false, code: 'media_handoff_secret_missing', durable: false };

  const now = Date.now();
  const readyItems = entry.items.filter((item) => item && item.url && !itemExpired(item, now));
  if (!readyItems.length) return { ok: false, code: 'media_reference_expired' };

  const key = handoffKey(entry.platform, entry.platformContentId);
  const expiresAtMs = entry.expiresAtMs || (now + DEFAULT_TTL_MS);
  const earliestItemExpiry = readyItems
    .map((item) => item.expiry)
    .filter(Boolean)
    .map((value) => new Date(value).getTime())
    .filter((ms) => Number.isFinite(ms))
    .sort((a, b) => a - b)[0] || null;

  const encrypted = encryptPayload({
    items: readyItems.map((item) => ({
      role: item.role,
      url: item.url,
      expiry: item.expiry || null,
      redacted: item.redacted || null,
    })),
  }, env);

  const handoffId = entry.handoffId || randomUUID().replace(/-/g, '');
  // A consumed handoff stays consumed (duplicate protection) unless an explicitly authorized
  // re-arm replaces it, for example the single-use historical upgrade grant.
  // A live claim is never overwritten: replacing it would reset the lease and allow a second holder.
  const notLiveClaim = { $nor: [{ status: 'claimed', claimExpiresAt: { $gt: new Date(now) } }] };
  const replaceFilter = options.rearmConsumed === true
    ? { handoffKey: key, ...notLiveClaim }
    : { handoffKey: key, status: { $nin: ['consumed'] }, ...notLiveClaim };
  let doc;
  try {
    doc = await UgcMediaHandoff.findOneAndUpdate(
    replaceFilter,
    {
      $set: {
        handoffKey: key,
        handoffId,
        platform: entry.platform || 'instagram',
        platformContentId: String(entry.platformContentId),
        contentType: entry.contentType || null,
        ...(entry.contentId ? { contentId: entry.contentId } : {}),
        status: 'ready',
        claimToken: null,
        claimExpiresAt: null,
        claimedAt: null,
        consumedAt: null,
        expiresAt: new Date(expiresAtMs),
        earliestItemExpiry: earliestItemExpiry ? new Date(earliestItemExpiry) : null,
        itemCount: readyItems.length,
        roles: readyItems.map((item) => item.role),
        redactedRoles: readyItems.map((item) => item.role),
        ciphertext: encrypted.ciphertext,
        iv: encrypted.iv,
        authTag: encrypted.authTag,
        keyVersion: encrypted.keyVersion,
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true, session: options.session }
    ).lean();
  } catch (error) {
    if (error && error.code === 11000 && !options.session) {
      const state = await durableHandoffState(entry.platform, entry.platformContentId, { now: new Date(now) });
      if (state && state.status === 'claimed' && state.leaseLive) {
        return { ok: false, durable: false, code: 'handoff_claim_in_progress' };
      }
      return { ok: false, durable: false, code: 'handoff_already_consumed' };
    }
    throw error;
  }

  return { ok: true, durable: true, receipt: receiptFromDoc(doc), rearmed: options.rearmConsumed === true };
}

/** Lifecycle state only (never the encrypted payload). Used to refuse duplicate claims. */
async function durableHandoffState(platform, platformContentId, options = {}) {
  if (!mongoReady()) return null;
  const now = options.now || new Date();
  const doc = await UgcMediaHandoff.findOne({
    handoffKey: handoffKey(platform, platformContentId),
  }).select('status claimExpiresAt expiresAt').lean();
  if (!doc) return null;
  const leaseLive = doc.status === 'claimed'
    && doc.claimExpiresAt
    && new Date(doc.claimExpiresAt).getTime() > now.getTime();
  return { status: doc.status, leaseLive };
}

async function peekDurableHandoff(platform, platformContentId, options = {}) {
  if (!mongoReady()) return null;
  await recoverStaleClaims(options.now || new Date());
  const now = options.now || new Date();
  const doc = await UgcMediaHandoff.findOne({
    handoffKey: handoffKey(platform, platformContentId),
    status: { $in: ['ready', 'claimed'] },
    expiresAt: { $gt: now },
  }).lean();
  if (!doc) return null;
  if (doc.earliestItemExpiry && new Date(doc.earliestItemExpiry).getTime() <= now.getTime()) {
    await UgcMediaHandoff.updateOne(
      { _id: doc._id, status: { $in: ['ready', 'claimed'] } },
      { $set: { status: 'expired', ciphertext: '', iv: '', authTag: '', claimToken: null, claimExpiresAt: null } }
    );
    return null;
  }
  if (doc.status === 'claimed' && doc.claimExpiresAt && new Date(doc.claimExpiresAt).getTime() > now.getTime()) {
    return { ...receiptFromDoc(doc), claimHeld: true };
  }
  return receiptFromDoc(doc);
}

async function claimDurableHandoff(platform, platformContentId, options = {}) {
  if (!mongoReady()) return { ok: false, code: 'mongo_unavailable', items: [] };
  const env = options.env || process.env;
  if (!encryptionAvailable(env)) return { ok: false, code: 'media_handoff_secret_missing', items: [] };
  await recoverStaleClaims(options.now || new Date());
  const now = options.now || new Date();
  const claimToken = randomUUID().replace(/-/g, '');
  const leaseMs = Math.max(30 * 1000, Number(options.claimLeaseMs) || CLAIM_LEASE_MS);

  const filter = {
    handoffKey: handoffKey(platform, platformContentId),
    status: 'ready',
    expiresAt: { $gt: now },
    $or: [
      { earliestItemExpiry: null },
      { earliestItemExpiry: { $gt: now } },
    ],
  };

  let doc;
  if (options.consume === false) {
    doc = await UgcMediaHandoff.findOne(filter).lean();
  } else {
    doc = await UgcMediaHandoff.findOneAndUpdate(
      filter,
      {
        $set: {
          status: 'claimed',
          claimToken,
          claimExpiresAt: new Date(now.getTime() + leaseMs),
          claimedAt: now,
        },
      },
      { new: true }
    ).lean();
  }

  if (!doc) return { ok: false, code: 'media_handoff_missing', items: [] };

  let payload;
  try {
    payload = decryptPayload(doc, env);
  } catch (error) {
    if (options.consume !== false) {
      await releaseDurableClaim(platform, platformContentId, claimToken, { env });
    }
    return { ok: false, code: error.code || 'media_handoff_decrypt_failed', items: [] };
  }

  const items = (payload.items || []).filter((item) => item && item.url && !itemExpired(item, now.getTime()));
  if (!items.length) {
    if (options.consume !== false) {
      await markDurableConsumed(platform, platformContentId, claimToken, { env, reason: 'items_expired' });
    }
    return { ok: false, code: 'media_reference_expired', items: [] };
  }

  return {
    ok: true,
    code: 'durable_media_claimed',
    durable: true,
    acquire: false,
    downloads: false,
    handoffId: doc.handoffId,
    platform: doc.platform,
    platformContentId: doc.platformContentId,
    contentType: doc.contentType,
    claimToken: options.consume === false ? null : claimToken,
    items: items.map((item) => ({
      role: item.role,
      url: item.url,
      expiry: item.expiry || null,
      redacted: item.redacted || null,
    })),
    receipt: receiptFromDoc(doc),
  };
}

async function releaseDurableClaim(platform, platformContentId, claimToken, options = {}) {
  if (!mongoReady() || !claimToken) return { ok: false, code: 'claim_token_required' };
  const result = await UgcMediaHandoff.findOneAndUpdate(
    {
      handoffKey: handoffKey(platform, platformContentId),
      status: 'claimed',
      claimToken,
    },
    {
      $set: {
        status: 'ready',
        claimToken: null,
        claimExpiresAt: null,
        claimedAt: null,
      },
    },
    { new: true }
  ).lean();
  return { ok: Boolean(result), code: result ? 'claim_released' : 'claim_not_held' };
}

async function markDurableConsumed(platform, platformContentId, claimToken, options = {}) {
  if (!mongoReady()) return { ok: false, code: 'mongo_unavailable' };
  const filter = {
    handoffKey: handoffKey(platform, platformContentId),
  };
  if (claimToken) {
    filter.status = 'claimed';
    filter.claimToken = claimToken;
  } else {
    filter.status = { $in: ['ready', 'claimed'] };
  }
  const result = await UgcMediaHandoff.findOneAndUpdate(
    filter,
    {
      $set: {
        status: options.reason === 'discarded' ? 'discarded' : 'consumed',
        consumedAt: new Date(),
        ciphertext: '',
        iv: '',
        authTag: '',
        claimToken: null,
        claimExpiresAt: null,
        itemCount: 0,
        roles: [],
      },
    },
    { new: true }
  ).lean();
  return { ok: Boolean(result), code: result ? 'durable_consumed' : 'durable_missing' };
}

async function discardDurableHandoff(platform, platformContentId) {
  return markDurableConsumed(platform, platformContentId, null, { reason: 'discarded' });
}

async function listReadyDurableHandoffs(options = {}) {
  if (!mongoReady()) return [];
  await recoverStaleClaims(options.now || new Date());
  const now = options.now || new Date();
  const limit = Math.min(20, Math.max(1, Number(options.limit) || 5));
  const rows = await UgcMediaHandoff.find({
    status: 'ready',
    expiresAt: { $gt: now },
    $or: [
      { earliestItemExpiry: null },
      { earliestItemExpiry: { $gt: now } },
    ],
  }).sort({ createdAt: 1 }).limit(limit).lean();
  return rows.map(receiptFromDoc);
}

async function resetDurableHandoffsForTests() {
  if (!mongoReady()) return;
  await UgcMediaHandoff.deleteMany({});
}

module.exports = {
  CLAIM_LEASE_MS,
  handoffKey,
  persistDurableHandoff,
  peekDurableHandoff,
  durableHandoffState,
  claimDurableHandoff,
  releaseDurableClaim,
  markDurableConsumed,
  discardDurableHandoff,
  listReadyDurableHandoffs,
  recoverStaleClaims,
  resetDurableHandoffsForTests,
  receiptFromDoc,
};
