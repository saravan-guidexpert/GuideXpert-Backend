'use strict';

/**
 * Collection cadence for new policy. A stored authorization without `cadence`
 * keeps the Phase 6E 24-hour interval. twice_daily_ist is opt-in: 06:00 and
 * 16:00 Asia/Kolkata, with a 10-hour minimum gap and a 14-hour overnight gap.
 * It is not a fixed 12-hour interval.
 */

const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MIN_SPACING_MS = 10 * HOUR_MS;
const PERMISSIBLE_MS = 4 * HOUR_MS;
const MAX_FULL_STARTS_PER_IST_DAY = 2;
const MAX_SCHEDULED_STARTS_PER_IST_DAY = 2;

const WINDOWS = Object.freeze([
  Object.freeze({ name: 'morning', hour: 6, minute: 0 }),
  Object.freeze({ name: 'afternoon', hour: 16, minute: 0 }),
]);

const CADENCES = Object.freeze([
  'twice_daily_ist',
  'once_daily',
  'every_48h',
  'every_72h',
  'weekly',
  'manual_only',
]);

const ACTIVE_STATUSES = Object.freeze(['pending', 'processing', 'awaiting_provider', 'awaiting_ingestion']);

function expectedIntervalMs(cadence) {
  if (cadence === 'twice_daily_ist') return MIN_SPACING_MS;
  if (cadence === 'once_daily') return DAY_MS;
  if (cadence === 'every_48h') return 2 * DAY_MS;
  if (cadence === 'every_72h') return 3 * DAY_MS;
  if (cadence === 'weekly') return 7 * DAY_MS;
  return null;
}

function istParts(date) {
  const shifted = new Date(date.getTime() + IST_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth();
  const day = shifted.getUTCDate();
  return {
    year,
    month,
    day,
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    isoDate: `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
  };
}

function fromIst(year, month, day, hour, minute) {
  return new Date(Date.UTC(year, month, day, hour, minute) - IST_OFFSET_MS);
}

function windowOn(year, month, day, window) {
  const open = fromIst(year, month, day, window.hour, window.minute);
  return {
    name: window.name,
    open,
    close: new Date(open.getTime() + PERMISSIBLE_MS),
    istDate: istParts(open).isoDate,
  };
}

function activeWindow(now) {
  const parts = istParts(now);
  for (const window of WINDOWS) {
    const bounds = windowOn(parts.year, parts.month, parts.day, window);
    if (now.getTime() >= bounds.open.getTime() && now.getTime() < bounds.close.getTime()) return bounds;
  }
  return null;
}

function nextWindowOpen(now) {
  const parts = istParts(now);
  const start = Date.UTC(parts.year, parts.month, parts.day);
  const found = [];
  for (let delta = 0; delta <= 2; delta += 1) {
    const day = new Date(start + (delta * DAY_MS));
    for (const window of WINDOWS) {
      const bounds = windowOn(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), window);
      if (bounds.open.getTime() > now.getTime()) found.push(bounds);
    }
  }
  found.sort((left, right) => left.open - right.open);
  return found[0];
}

// Permanent automation has no authorization, so its occurrence key is account + IST date + window. The older
// pilot key (which also carried an authorization key) is still produced when one is supplied, so a window the
// pilot already collected is recognised as done.
function windowOccurrenceKey(accountId, authorizationKey, istDate, windowName) {
  if (!authorizationKey) return `scheduled:${accountId}:${istDate}:${windowName}`;
  return `scheduled:${accountId}:${authorizationKey}:${istDate}:${windowName}`;
}

function legacyOccurrenceKey(authorization) {
  const slot = Number(authorization.maxProfileExecutions) - Number(authorization.remainingProfile) + 1;
  return `scheduled:${authorization.authorizationKey}:${slot}`;
}

function startTimestamp(sync) {
  if (!sync || sync.scope !== 'full') return null;
  if (sync.status === 'cancelled' || sync.status === 'skipped') return null;
  const reservedOnly = sync.notBefore
    && new Date(sync.notBefore).getTime() > new Date(sync.startedAt || 0).getTime()
    && (!sync.executionIds || sync.executionIds.length === 0)
    && ACTIVE_STATUSES.includes(sync.status);
  if (reservedOnly) return null;
  if (sync.startedAt) return new Date(sync.startedAt);
  if (sync.status === 'completed' && sync.completedAt && Array.isArray(sync.executionIds) && sync.executionIds.length > 0) {
    return new Date(sync.completedAt);
  }
  return null;
}

function countsAsStart(sync) {
  return startTimestamp(sync) != null;
}

function latestActualStart(starts, exceptId) {
  let latest = null;
  for (const sync of starts || []) {
    if (exceptId && String(sync._id) === String(exceptId)) continue;
    const at = startTimestamp(sync);
    if (!at) continue;
    if (!latest || at.getTime() > latest.getTime()) latest = at;
  }
  return latest;
}

function evaluateCollectionStart({ now, starts, intent }) {
  const clock = now instanceof Date ? now : new Date(now);
  if ((starts || []).some((sync) => ACTIVE_STATUSES.includes(sync.status))) {
    return {
      ok: false,
      code: 'synchronization_in_progress',
      message: 'A synchronization is already active for this account.',
    };
  }
  const day = istParts(clock).isoDate;
  const dayStarts = (starts || []).filter((sync) => {
    const at = startTimestamp(sync);
    return at && istParts(at).isoDate === day;
  });
  if (dayStarts.length >= MAX_FULL_STARTS_PER_IST_DAY) {
    return {
      ok: false,
      code: 'daily_collection_limit',
      message: 'This account already has two full collection starts on this IST calendar day.',
    };
  }
  if (intent === 'scheduled' && dayStarts.filter((sync) => sync.intent === 'scheduled').length >= MAX_SCHEDULED_STARTS_PER_IST_DAY) {
    return {
      ok: false,
      code: 'daily_schedule_limit',
      message: 'This account already has two scheduled full syncs on this IST calendar day.',
    };
  }
  const last = latestActualStart(starts);
  if (last && clock.getTime() - last.getTime() < MIN_SPACING_MS) {
    const earliest = new Date(last.getTime() + MIN_SPACING_MS);
    return {
      ok: false,
      code: 'minimum_spacing',
      earliestAt: earliest,
      message: `The next full collection cannot start before ${earliest.toISOString()}. The minimum spacing is 10 hours.`,
    };
  }
  return { ok: true };
}

function evaluateScheduledWindow({ now, starts, accountId, authorizationKey }) {
  const clock = now instanceof Date ? now : new Date(now);
  const window = activeWindow(clock);
  if (!window) {
    const next = nextWindowOpen(clock);
    return {
      action: 'advance',
      code: 'window_not_open',
      nextEligibleAt: next.open,
      message: 'No morning or afternoon window is open. Missed windows are not collected later.',
    };
  }
  const key = windowOccurrenceKey(accountId, authorizationKey, window.istDate, window.name);
  const nextEligibleAt = nextWindowOpen(new Date(window.close.getTime() - 1)).open;
  const decision = evaluateCollectionStart({ now: clock, starts, intent: 'scheduled' });
  if (!decision.ok && (decision.code === 'daily_collection_limit' || decision.code === 'daily_schedule_limit' || decision.code === 'synchronization_in_progress')) {
    return { action: 'block', code: decision.code, message: decision.message, window, key };
  }
  if (!decision.ok && decision.code === 'minimum_spacing') {
    if (decision.earliestAt.getTime() < window.close.getTime()) {
      return {
        action: 'defer',
        code: 'spacing_deferred',
        notBefore: decision.earliestAt,
        nextEligibleAt,
        window,
        key,
        message: `The ${window.name} collection waits until ${decision.earliestAt.toISOString()} so the 10-hour spacing holds inside the permissible window.`,
      };
    }
    return {
      action: 'skip',
      code: 'spacing_skipped',
      nextEligibleAt,
      window,
      message: `The ${window.name} occurrence was skipped. Starting it inside the permissible window would break the 10-hour spacing.`,
    };
  }
  return { action: 'create', code: null, notBefore: null, nextEligibleAt, window, key };
}

function evaluateDeferredSubmission(sync, now, starts) {
  if (!sync || !sync.occurrenceWindow) return { action: 'submit' };
  const clock = now instanceof Date ? now : new Date(now);
  const closes = sync.occurrenceClosesAt ? new Date(sync.occurrenceClosesAt).getTime() : null;
  const hasExecution = Array.isArray(sync.executionIds) && sync.executionIds.length > 0;
  if (!hasExecution && sync.notBefore && clock.getTime() < new Date(sync.notBefore).getTime()) {
    return {
      action: 'wait',
      code: 'spacing_deferred',
      message: 'This occurrence stays inside the permissible window until the 10-hour spacing is satisfied.',
    };
  }
  const last = latestActualStart(starts || [], sync._id);
  if (!hasExecution && last && clock.getTime() - last.getTime() < MIN_SPACING_MS) {
    const earliest = last.getTime() + MIN_SPACING_MS;
    if (closes != null && earliest < closes) {
      return {
        action: 'wait',
        code: 'spacing_deferred',
        message: 'Submission waited because a full collection started less than 10 hours ago.',
      };
    }
    return {
      action: 'cancel',
      code: 'window_elapsed',
      message: 'The permissible window closed before this occurrence could start. It was not submitted and it will not be caught up.',
    };
  }
  if (!hasExecution && closes != null && clock.getTime() >= closes) {
    return {
      action: 'cancel',
      code: 'window_elapsed',
      message: 'The permissible window closed before this occurrence could start. It was not submitted and it will not be caught up.',
    };
  }
  return { action: 'submit' };
}

module.exports = {
  IST_OFFSET_MS,
  MIN_SPACING_MS,
  PERMISSIBLE_MS,
  DAY_MS,
  MAX_FULL_STARTS_PER_IST_DAY,
  CADENCES,
  WINDOWS,
  expectedIntervalMs,
  istParts,
  activeWindow,
  nextWindowOpen,
  windowOccurrenceKey,
  legacyOccurrenceKey,
  startTimestamp,
  countsAsStart,
  evaluateCollectionStart,
  evaluateScheduledWindow,
  evaluateDeferredSubmission,
};
