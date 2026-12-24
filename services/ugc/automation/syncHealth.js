'use strict';

const { nextWindowOpen } = require('../sync/cadence');

/**
 * One answer to "is automatic synchronization healthy?", based on what runs actually did and not only on
 * whether it is switched on. Every screen shows this same result.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
// A window's runs are expected to have started by this long after it opens, and to finish within the run limit.
const START_GRACE_MS = 30 * 60 * 1000;
const RUN_LIMIT_MS = 60 * 60 * 1000;

const LABELS = Object.freeze({
  scheduled: 'Automatic sync scheduled',
  running: 'Automatic sync running',
  successful: 'Automatic sync successful',
  failed: 'Automatic sync failing',
  stalled: 'Automatic sync stalled',
  disabled: 'Automatic sync disabled',
});

/** Opening times of the last `count` windows that should already have started, newest first. */
function dueWindows(now, count) {
  const limit = now.getTime() - START_GRACE_MS;
  const opens = [];
  let cursor = new Date(limit - (3 * DAY_MS));
  for (;;) {
    const next = nextWindowOpen(cursor);
    if (!next || next.open.getTime() > limit) break;
    opens.unshift(next.open);
    cursor = next.open;
  }
  return opens.slice(0, count);
}

function health(state, detail, extra) {
  return { state, label: LABELS[state], detail, ...extra };
}

function time(value) {
  return value ? new Date(value).getTime() : null;
}

/**
 * @param accounts  `automaticSync` rows of the Instagram accounts
 * @param activeSince  start of the oldest unfinished Instagram synchronization, or null
 */
function readSyncHealth({ now, decision, environment, accounts, activeSince }) {
  const tracked = accounts.filter((row) => row.enabled && !row.paused);
  const failing = tracked.filter((row) => row.consecutiveFailures > 0);
  const extra = { trackedAccounts: tracked.length, failingAccounts: failing.length };

  if (!decision.ok) return health('disabled', 'Automatic synchronization is stopped or turned off in Automation settings.', extra);
  if (!environment.schedulerEnabled || !environment.dispatcherEnabled) {
    return health('disabled', 'The server is not running the scheduler or the dispatcher.', extra);
  }
  if (!tracked.length) return health('disabled', 'No account has automatic synchronization turned on.', extra);

  if (activeSince && now.getTime() - time(activeSince) > RUN_LIMIT_MS) {
    return health('stalled', 'A synchronization started over an hour ago and has not finished.', extra);
  }
  if (failing.length) {
    const most = Math.max(...failing.map((row) => row.consecutiveFailures));
    return health('failed', `${failing.length} of ${tracked.length} accounts failed their latest run (up to ${most} in a row).`, extra);
  }
  if (activeSince) return health('running', 'A synchronization is in progress.', extra);

  const [latest, previous] = dueWindows(now, 2);
  const attempts = tracked.map((row) => time(row.lastAttemptedAt)).filter((value) => value !== null);
  if (!attempts.length) return health('scheduled', 'No run has happened yet. The first one starts at the next window.', extra);
  if (latest && Math.max(...attempts) < latest.getTime()) {
    return health('stalled', 'The last scheduled window passed without any run starting.', extra);
  }
  const succeeded = tracked.filter((row) => time(row.lastSucceededAt) !== null);
  if (!succeeded.length) return health('scheduled', 'No run has succeeded yet. The next one starts at the next window.', extra);
  if (previous && succeeded.some((row) => time(row.lastSucceededAt) < previous.getTime())) {
    return health('stalled', 'Some accounts have not completed a run in the last two windows.', extra);
  }
  return health('successful', 'The latest run succeeded for every account that has had one.', extra);
}

module.exports = { readSyncHealth };
