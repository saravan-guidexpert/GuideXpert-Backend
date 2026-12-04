'use strict';

/**
 * Repairs account syncStatus / lastSyncedAt from ingestions that actually completed.
 * Dry run unless --apply is passed. Moves lastSyncedAt forward only, never invents a sync time,
 * never touches accounts that have no completed or partially completed ingestion. No provider call.
 */
const { run } = require('./_ugcScriptBoot');

run(async () => {
  const apply = process.argv.includes('--apply');
  const UgcIngestion = require('../models/UgcIngestion');
  const UgcCreatorAccount = require('../models/UgcCreatorAccount');
  const { recordAccountSyncOutcome } = require('../services/ugc/ingestion/accountSyncStatus');
  const rows = await UgcIngestion.aggregate([
    { $match: { status: { $in: ['completed', 'partially_completed'] }, completedAt: { $ne: null } } },
    { $sort: { completedAt: -1 } },
    { $group: { _id: '$accountId', completedAt: { $first: '$completedAt' }, status: { $first: '$status' }, ingestions: { $sum: 1 } } },
  ]);
  const report = [];
  for (const row of rows) {
    const account = await UgcCreatorAccount.findById(row._id).select('handle platform syncStatus lastSyncedAt').lean();
    if (!account) continue;
    const stale = !account.lastSyncedAt || new Date(account.lastSyncedAt).getTime() < new Date(row.completedAt).getTime();
    const entry = {
      handle: account.handle,
      platform: account.platform,
      before: { syncStatus: account.syncStatus, lastSyncedAt: account.lastSyncedAt || null },
      derived: { syncStatus: row.status === 'completed' ? 'synced' : 'partially_synced', lastSyncedAt: row.completedAt, basedOnIngestions: row.ingestions },
      stale,
      applied: false,
    };
    if (apply && stale) {
      const result = await recordAccountSyncOutcome(row._id, row.status, row.completedAt);
      entry.applied = Boolean(result.ok && result.matched);
    }
    report.push(entry);
  }
  console.log(JSON.stringify({ apply, accountsWithCompletedIngestion: rows.length, staleAccounts: report.filter((r) => r.stale).length, providerRequests: 0, report }, null, 2));
});
