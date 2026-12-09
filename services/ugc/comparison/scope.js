'use strict';

/**
 * Authorization scope for comparisons.
 *
 * A comparison may name at most a handful of subjects, so the requested creators are validated directly
 * against the operational scope instead of loading a (silently truncated) list of every active creator.
 * A creator is authorized when it is active and is not left with only deleted accounts. Accounts under
 * deletion are excluded by the callers' own account lookups.
 */

const UgcCreator = require('../../../models/UgcCreator');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');

const MAX_SCOPE_CHECK = 50;

async function authorizeCreatorIds(candidateIds) {
  const ids = [...new Set((candidateIds || []).map(String))].slice(0, MAX_SCOPE_CHECK);
  if (ids.length === 0) return new Set();
  const [active, operational, deleting] = await Promise.all([
    UgcCreator.find({ _id: { $in: ids }, status: 'active' }).select('_id').lean(),
    UgcCreatorAccount.distinct('creatorId', { creatorId: { $in: ids }, deletionStatus: null }),
    UgcCreatorAccount.distinct('creatorId', { creatorId: { $in: ids }, deletionStatus: { $ne: null } }),
  ]);
  const hasOperational = new Set(operational.map(String));
  const deletedOnly = new Set(deleting.map(String).filter((id) => !hasOperational.has(id)));
  return new Set(active.map((row) => String(row._id)).filter((id) => !deletedOnly.has(id)));
}

module.exports = { authorizeCreatorIds, MAX_SCOPE_CHECK };
