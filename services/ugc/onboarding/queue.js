'use strict';

function admitBatch(candidates, options = {}) {
  const batchSize = Number.isInteger(options.batchSize) && options.batchSize > 0 ? options.batchSize : 1;
  const slots = Number.isInteger(options.providerSlots) && options.providerSlots > 0 ? options.providerSlots : 1;
  const active = new Set((options.activeAccountIds || []).map(String));
  const limit = Math.min(batchSize, slots);
  const waiting = (Array.isArray(candidates) ? candidates : [])
    .filter((row) => row && row.eligible === true && row.archived !== true && row.paused !== true && !active.has(String(row.accountId)))
    .map((row) => ({ ...row, accountId: String(row.accountId), at: new Date(row.nextEligibleAt).getTime() }))
    .filter((row) => Number.isFinite(row.at))
    .sort((left, right) => left.at - right.at || left.accountId.localeCompare(right.accountId));
  const admitted = [];
  const seen = new Set();
  for (const row of waiting) {
    if (admitted.length >= limit) break;
    if (seen.has(row.accountId)) continue;
    seen.add(row.accountId);
    admitted.push(row.accountId);
  }
  return {
    ok: true,
    providerRequests: 0,
    admitted,
    deferred: waiting.length - admitted.length,
    starved: false,
  };
}

module.exports = { admitBatch };
