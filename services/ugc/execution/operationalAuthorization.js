'use strict';

const UgcOperationalAuthorization = require('../../../models/UgcOperationalAuthorization');
const { PRIMARY_ACTOR } = require('../providers/instagram/adapter');
const { PROPOSED_INTERVAL_MS } = require('../sync/scheduleEligibility');

const CLOSED_KEYS = new Set([
  'phase-6b5-instagram-operational',
  'phase-1f2-instagram-retry',
]);

function failure(code, message) {
  return { ok: false, code, message, writes: false };
}

function closedKey(key) {
  return CLOSED_KEYS.has(key) || key.startsWith('phase-1f2-') || key.startsWith('phase-6b5-');
}

function validSpec(spec, now) {
  if (!spec || typeof spec.authorizationKey !== 'string' || spec.authorizationKey.length < 8) return false;
  if (closedKey(spec.authorizationKey)) return false;
  if (spec.platform !== 'instagram' || spec.provider !== PRIMARY_ACTOR) return false;
  if (!Array.isArray(spec.operations) || spec.operations.length === 0) return false;
  if (!Number.isInteger(spec.maxContentItems) || spec.maxContentItems < 1 || spec.maxContentItems > 5) return false;
  if (!Number.isInteger(spec.maxProfileExecutions) || spec.maxProfileExecutions < 0 || spec.maxProfileExecutions > 20) return false;
  if (!Number.isInteger(spec.maxContentExecutions) || spec.maxContentExecutions < 0 || spec.maxContentExecutions > 20) return false;
  if (!Number.isFinite(spec.maxExposureUsd) || spec.maxExposureUsd <= 0 || spec.maxExposureUsd > 1) return false;
  if (!(spec.expiresAt instanceof Date) || spec.expiresAt.getTime() <= now.getTime()) return false;
  if (spec.scope !== 'single_use' && spec.scope !== 'recurring') return false;
  if (spec.scope === 'recurring' && (!Number.isFinite(spec.intervalMs) || spec.intervalMs < PROPOSED_INTERVAL_MS)) return false;
  if (spec.scope === 'single_use' && (spec.maxProfileExecutions > 1 || spec.maxContentExecutions > 1)) return false;
  return true;
}

async function issueOperationalAuthorization(spec, actorId, now = new Date()) {
  if (!spec || closedKey(spec.authorizationKey || '')) {
    return failure('closed_authorization_permanent', 'A consumed historical authorization cannot be reopened.');
  }
  if (spec.platform === 'youtube') return failure('youtube_operational_restricted', 'YouTube synchronization is not authorized.');
  if (!actorId) return failure('unauthorized', 'An issuing administrator is required.');
  if (!validSpec(spec, now)) return failure('invalid_authorization', 'The authorization scope is not valid.');
  const existing = await UgcOperationalAuthorization.findOne({ authorizationKey: spec.authorizationKey }).lean();
  if (existing) {
    return {
      ok: false,
      code: existing.status === 'active' ? 'authorization_exists' : 'authorization_closed',
      message: 'An existing authorization was not reopened.',
      authorization: existing,
      writes: false,
    };
  }
  const created = await UgcOperationalAuthorization.create({
    ...spec,
    remainingProfile: spec.maxProfileExecutions,
    remainingContent: spec.maxContentExecutions,
    issuedBy: actorId,
    status: 'active',
    audit: [{ action: 'issued', actorId, at: now, note: spec.scope }],
  });
  return { ok: true, authorization: created.toObject(), writes: true };
}

async function consumeOperationalAuthorization(input = {}) {
  const now = input.now instanceof Date ? input.now : new Date();
  const field = input.operation === 'profile' ? 'remainingProfile' : input.operation === 'content' ? 'remainingContent' : null;
  if (!field || typeof input.idempotencyKey !== 'string' || input.idempotencyKey === '') {
    return failure('invalid_authorization', 'The consumption request is not valid.');
  }
  const current = await UgcOperationalAuthorization.findOne({ authorizationKey: input.authorizationKey }).lean();
  if (!current) return failure('authorization_missing', 'The authorization does not exist.');
  if (current.status !== 'active') return failure('authorization_closed', 'A closed authorization cannot be consumed.');
  if (new Date(current.expiresAt).getTime() <= now.getTime()) {
    await UgcOperationalAuthorization.updateOne(
      { _id: current._id, status: 'active' },
      { $set: { status: 'expired', closeReason: 'expired' }, $push: { audit: { action: 'expired', actorId: input.actorId || null, at: now, note: '' } } }
    );
    return failure('authorization_expired', 'The authorization has expired.');
  }
  const updated = await UgcOperationalAuthorization.findOneAndUpdate(
    { _id: current._id, status: 'active', [field]: { $gte: 1 } },
    {
      $inc: { [field]: -1 },
      $push: {
        consumed: { operation: input.operation, idempotencyKey: input.idempotencyKey, at: now },
        audit: { action: 'consumed', actorId: input.actorId || null, at: now, note: input.operation },
      },
    },
    { new: true }
  ).lean();
  if (!updated) return failure('authorization_exhausted', 'That authorization has no remaining use.');
  if (updated.remainingProfile === 0 && updated.remainingContent === 0) {
    await UgcOperationalAuthorization.updateOne(
      { _id: updated._id, status: 'active' },
      { $set: { status: 'consumed', closeReason: 'completed' } }
    );
    updated.status = 'consumed';
  }
  return { ok: true, authorization: updated };
}

async function revokeOperationalAuthorization(authorizationKey, actorId, now = new Date()) {
  const updated = await UgcOperationalAuthorization.findOneAndUpdate(
    { authorizationKey, status: 'active' },
    {
      $set: { status: 'revoked', closeReason: 'revoked' },
      $push: { audit: { action: 'revoked', actorId: actorId || null, at: now, note: '' } },
    },
    { new: true }
  ).lean();
  if (!updated) return failure('authorization_closed', 'Only an active authorization can be revoked.');
  return { ok: true, authorization: updated };
}

module.exports = {
  CLOSED_KEYS,
  issueOperationalAuthorization,
  consumeOperationalAuthorization,
  revokeOperationalAuthorization,
};
