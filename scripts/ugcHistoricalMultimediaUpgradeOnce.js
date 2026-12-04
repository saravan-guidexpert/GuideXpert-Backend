'use strict';

/**
 * Local execution of the historical multimedia upgrade has been removed.
 * The upgrade now runs only as a queued, single-use grant in the Vercel dispatcher
 * (POST /api/admin/ugc/operations/historical-multimedia-upgrade/queue). This stub performs no work.
 */
console.error(JSON.stringify({
  ok: false,
  code: 'local_execution_removed',
  message: 'The historical multimedia upgrade runs only through the protected admin queue and the Vercel dispatcher.',
  providerRequests: 0,
}));
process.exitCode = 2;
