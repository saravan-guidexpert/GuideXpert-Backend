'use strict';

/**
 * Local twice-daily watch. It stays inactive until the owner passes the
 * approval flag. It reuses the existing scheduler and dispatcher services.
 */

const APPROVAL = 'phase-6e2-local-pilot';
const INTERVAL_MS = 5 * 60 * 1000;

function localPilotWatchPlan() {
  return {
    armed: false,
    approval: APPROVAL,
    intervalMs: INTERVAL_MS,
    scheduler: 'reserveDueOccurrences',
    dispatcher: 'dispatchDurableOperations',
    processMustStayRunning: true,
    sleepsOrStops: 'A sleeping Mac or a stopped process does not fire the interval. After it returns, the next pass uses the existing scheduler. A window that already closed is skipped and is not caught up. A run that was already submitted stays in the database and the next dispatch can settle it without submitting another occurrence.',
    pauseAfterFirstOccurrence: 'continuationApproved remains false until the first live occurrence is reviewed. Already submitted runs stay recoverable. New occurrences are not reserved while that review is pending.',
    paidInfrastructure: false,
    providerRequests: 0,
  };
}

function armLocalPilotWatch(argv = [], env = process.env) {
  const { refuseLocalWatcher } = require('./watcherHandover');
  const refused = refuseLocalWatcher(env);
  if (refused.refuse) {
    return {
      ...localPilotWatchPlan(),
      armed: false,
      started: false,
      code: refused.code,
      soleOwner: 'vercel_cron',
      message: 'Local Instagram watcher ownership was transferred to Vercel. Refusing to arm.',
    };
  }
  const approved = argv.includes('--arm') && argv.includes('--approve') && argv[argv.indexOf('--approve') + 1] === APPROVAL;
  if (!approved) {
    return { ...localPilotWatchPlan(), started: false, code: 'pilot_inactive' };
  }
  return {
    ...localPilotWatchPlan(),
    armed: true,
    started: false,
    code: 'owner_approval_recorded_not_started_by_preparation',
  };
}

module.exports = {
  APPROVAL,
  INTERVAL_MS,
  localPilotWatchPlan,
  armLocalPilotWatch,
};
