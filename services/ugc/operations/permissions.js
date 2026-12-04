'use strict';

const UgcOperatorGrant = require('../../../models/UgcOperatorGrant');
const { PERMISSIONS } = require('../../../models/UgcOperatorGrant');

const VIEW_PERMISSIONS = new Set(['view_analytics', 'manage_creators', 'view_operations']);
const LEGACY_EXECUTION = new Set([
  'verify_identity',
  'request_collection',
  'request_refresh',
  'manage_schedules',
]);
const EXPLICIT = new Set([
  'verify_accounts',
  'request_synchronization',
  'manage_schedules',
  'view_financials',
  'approve_provider_execution',
  'manage_privacy',
  'request_ai_comparison',
  'approve_multimedia_upgrade',
  'manage_classification_policy',
]);

function grantsOf(admin) {
  return new Set(Array.isArray(admin && admin.ugcGrants) ? admin.ugcGrants : []);
}

function decideOperation(admin, permission) {
  if (!admin) {
    return { allowed: false, status: 401, code: 'unauthenticated', message: 'Authentication required.' };
  }
  const grants = grantsOf(admin);
  if (permission === 'view_financials' && !grants.has('view_financials')) {
    return {
      allowed: false,
      status: 403,
      code: 'financial_permission_undefined',
      message: 'The current section list has no UGC finance permission. Provider amounts stay off this response.',
    };
  }
  if (LEGACY_EXECUTION.has(permission) && !grants.has(permission)) {
    return {
      allowed: false,
      status: 403,
      code: 'live_execution_disabled',
      message: 'The UGC section does not grant chargeable provider actions. Live execution remains disabled.',
    };
  }
  if (EXPLICIT.has(permission)) {
    if (!grants.has(permission)) {
      return {
        allowed: false,
        status: 403,
        code: 'operational_permission_required',
        message: 'This action is denied until an administrator grant is recorded.',
      };
    }
    return {
      allowed: true,
      providerSubmission: false,
      bypassesLimits: false,
      message: 'The grant does not bypass feature flags, provider restrictions, financial ceilings, or approval requirements.',
    };
  }
  if (!VIEW_PERMISSIONS.has(permission)) {
    return { allowed: false, status: 403, code: 'unknown_permission', message: 'That operational permission is not defined.' };
  }
  const access = Array.isArray(admin.sectionAccess) ? admin.sectionAccess : [];
  if (admin.isSuperAdmin === true || access.includes('ugc')) return { allowed: true, bypassesLimits: false };
  return { allowed: false, status: 403, code: 'section_forbidden', message: 'UGC Analytics access is required.' };
}

async function issueOperatorGrant(input = {}) {
  const permissions = [...new Set(input.permissions || [])];
  if (!input.adminId || !input.issuedBy) {
    return { ok: false, code: 'unauthorized', message: 'A grant requires an administrator and an issuer.' };
  }
  if (permissions.length === 0 || permissions.some((permission) => !PERMISSIONS.includes(permission))) {
    return { ok: false, code: 'unknown_permission', message: 'That operational permission is not defined.' };
  }
  const update = { $set: { permissions, issuedBy: input.issuedBy } };
  if (typeof input.note === 'string' && input.note.trim()) {
    update.$push = {
      audit: {
        action: 'permissions_updated',
        actorId: input.issuedBy,
        at: input.now instanceof Date ? input.now : new Date(),
        note: input.note.trim().slice(0, 200),
      },
    };
  }
  const saved = await UgcOperatorGrant.findOneAndUpdate(
    { adminId: input.adminId },
    update,
    { upsert: true, new: true, setDefaultsOnInsert: true }
  ).lean();
  return { ok: true, grant: saved, bypassesLimits: false };
}

async function attachOperatorGrants(admin) {
  if (!admin || !admin._id) return admin;
  const plain = typeof admin.toObject === 'function' ? admin.toObject() : { ...admin };
  const stored = await UgcOperatorGrant.findOne({ adminId: plain._id }).lean();
  return { ...plain, ugcGrants: stored ? stored.permissions : [] };
}

module.exports = {
  VIEW_PERMISSIONS,
  EXPLICIT,
  decideOperation,
  issueOperatorGrant,
  attachOperatorGrants,
};
