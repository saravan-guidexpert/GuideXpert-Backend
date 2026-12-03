'use strict';

const OBSERVED_USD = Object.freeze({
  profile: 0.001193,
  content: 0.00204,
  full: 0.003233,
});
const RESERVATION_USD = Object.freeze({ profile: 0.1, content: 0.4, full: 0.5 });
const MONTHLY_COLLECTIONS = Object.freeze({
  twice_daily_ist: 60,
  once_daily: 30,
  every_48h: 15,
  every_72h: 10,
  weekly: 4,
  manual_only: 0,
});
const GLOBAL_DAILY_USD = 0.5;
const PILOT_DAILY_USD = 1;
const BUFFER_USD = 1;
const HISTORICAL_USD = 0.5;

function money(value) {
  return Number(Number(value).toFixed(6));
}

function planSharedBudget(input = {}) {
  const accounts = Array.isArray(input.accounts) ? input.accounts : [];
  const unresolvedUsd = Number.isFinite(input.unresolvedExposureUsd) ? input.unresolvedExposureUsd : HISTORICAL_USD;
  const bufferUsd = Number.isFinite(input.bufferUsd) ? input.bufferUsd : BUFFER_USD;
  const remainingUsd = Number.isFinite(input.remainingUsd) ? input.remainingUsd : 0;
  const activeReservationUsd = Number.isFinite(input.activeReservationUsd) ? input.activeReservationUsd : 0;
  const settledUsd = Number.isFinite(input.settledUsd) ? input.settledUsd : 0;
  const concurrentSlots = Number.isInteger(input.concurrentSlots) && input.concurrentSlots > 0 ? input.concurrentSlots : 1;
  const concurrentCapacityUsd = money(concurrentSlots * RESERVATION_USD.full);
  const rows = accounts.map((account) => {
    const collections = MONTHLY_COLLECTIONS[account.cadence] || 0;
    const proposedCumulativeUsd = Number.isFinite(account.proposedCumulativeUsd)
      ? account.proposedCumulativeUsd
      : (collections > 0 ? RESERVATION_USD.full : 0);
    return {
      accountId: String(account.accountId || ''),
      cadence: account.cadence || 'manual_only',
      paused: account.paused === true,
      archived: account.archived === true,
      expired: account.expired === true,
      estimatedCollections: collections,
      estimatedUsageUsd: money(collections * OBSERVED_USD.full),
      proposedCumulativeUsd,
    };
  });
  const estimatedUsageUsd = money(rows.reduce((sum, row) => sum + row.estimatedUsageUsd, 0));
  const availableForAuthorizationUsd = money(Math.max(0, remainingUsd - unresolvedUsd - bufferUsd - activeReservationUsd));
  let remainingAuthorizationUsd = availableForAuthorizationUsd;
  const runnable = [];
  const queued = [];
  const blocked = [];
  let providerDayRemaining = money(GLOBAL_DAILY_USD - settledUsd - activeReservationUsd);
  for (const row of rows) {
    if (row.archived) {
      blocked.push({ ...row, reason: 'account_archived' });
      continue;
    }
    if (row.paused) {
      blocked.push({ ...row, reason: 'automatic_paused' });
      continue;
    }
    if (row.expired) {
      blocked.push({ ...row, reason: 'authorization_expired' });
      continue;
    }
    if (row.proposedCumulativeUsd <= 0) {
      queued.push({ ...row, reason: 'manual_only' });
      continue;
    }
    if (row.proposedCumulativeUsd - remainingAuthorizationUsd > 1e-9) {
      blocked.push({ ...row, reason: 'cumulative_authorization_ceiling' });
      continue;
    }
    remainingAuthorizationUsd = money(remainingAuthorizationUsd - row.proposedCumulativeUsd);
    const needsReservation = RESERVATION_USD.full;
    if (needsReservation - providerDayRemaining > 1e-9) {
      queued.push({ ...row, reason: 'provider_daily_cap' });
      continue;
    }
    if (activeReservationUsd + (runnable.length * needsReservation) + needsReservation - concurrentCapacityUsd > 1e-9) {
      queued.push({ ...row, reason: 'concurrent_reservation_capacity' });
      continue;
    }
    providerDayRemaining = money(providerDayRemaining - needsReservation);
    runnable.push({ ...row, reason: 'runnable' });
  }
  return {
    ok: true,
    providerRequests: 0,
    observedUsd: OBSERVED_USD,
    reservationUsd: RESERVATION_USD,
    globalDailyCapUsd: GLOBAL_DAILY_USD,
    pilotDailyCapUsd: PILOT_DAILY_USD,
    pilotCapScope: 'phase-6e2-instagram-twice-daily-pilot only',
    estimatedUsageUsd,
    estimatedCollections: rows.reduce((sum, row) => sum + row.estimatedCollections, 0),
    actualUsageUsd: Number.isFinite(input.actualUsageUsd) ? input.actualUsageUsd : null,
    settledUsd,
    activeReservationUsd,
    unresolvedExposureUsd: unresolvedUsd,
    bufferUsd,
    remainingUsd,
    concurrentCapacityUsd,
    availableForAuthorizationUsd,
    maximumRunnable: runnable.length,
    runnable,
    queued,
    blocked,
    admitted: runnable.length > 0 && blocked.length === 0 && queued.length === 0,
    reasons: [
      unresolvedUsd > 0 ? 'historical_exposure_preserved' : null,
      estimatedUsageUsd <= remainingUsd ? 'estimate_within_remaining_credit' : 'estimate_exceeds_remaining_credit',
      queued.some((row) => row.reason === 'provider_daily_cap') ? 'provider_daily_cap' : null,
      queued.some((row) => row.reason === 'concurrent_reservation_capacity') ? 'concurrent_reservation_capacity' : null,
      blocked.some((row) => row.reason === 'cumulative_authorization_ceiling') ? 'cumulative_authorization_ceiling' : null,
    ].filter(Boolean),
    sustainedOperation: 'One full reservation of $0.50 fits the global provider-day cap. After it settles, the unused reservation is released, but the next $0.50 reservation still exceeds that cap while any settled usage remains. Further accounts wait for the next provider day. The pilot $1 allowance is not shared.',
  };
}

function settleReservation(input = {}) {
  const reservedUsd = Number(input.reservedUsd);
  if (!Number.isFinite(reservedUsd) || reservedUsd < 0) {
    return { ok: false, code: 'exposure_unverified', releasedUsd: 0, retainedUsd: 0 };
  }
  if (input.chargeState === 'unknown' || input.actualUsd == null || !Number.isFinite(Number(input.actualUsd))) {
    return {
      ok: true,
      releasedUsd: 0,
      retainedUsd: reservedUsd,
      reason: 'unresolved_charge_retained',
    };
  }
  const actualUsd = money(input.actualUsd);
  return {
    ok: true,
    releasedUsd: money(Math.max(0, reservedUsd - actualUsd)),
    retainedUsd: actualUsd,
    reason: 'settled',
  };
}

function utcDay(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toISOString().slice(0, 10);
}

function nextUtcDay(value) {
  const date = new Date(value);
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1));
}

function describeCollectionAdmission(input = {}) {
  const now = input.now instanceof Date ? input.now : new Date();
  const limitUsd = Number.isFinite(input.limitUsd) ? input.limitUsd : GLOBAL_DAILY_USD;
  const settledUsd = Number.isFinite(input.settledUsd) ? input.settledUsd : 0;
  const reservedUsd = Number.isFinite(input.reservedUsd) ? input.reservedUsd : 0;
  const requestedUsd = RESERVATION_USD.full;
  const roomUsd = money(limitUsd - settledUsd - reservedUsd);
  const pilotNext = input.pilotNextEligibleAt ? new Date(input.pilotNextEligibleAt) : null;
  const pilotScheduled = input.pilotScheduled === true && pilotNext && !Number.isNaN(pilotNext.getTime());
  const base = {
    estimateUsd: OBSERVED_USD.full,
    reservationUsd: requestedUsd,
    financialDetails: 'withheld',
    providerRequests: 0,
  };
  if (roomUsd + 1e-9 >= requestedUsd && !(pilotScheduled && utcDay(now) === utcDay(pilotNext))) {
    return { ...base, eligible: true, reason: null, nextEligibleAt: null, message: 'A full initial collection fits the current provider day. Remaining credit stays withheld.' };
  }
  const dailyBlocked = roomUsd + 1e-9 < requestedUsd;
  let next = nextUtcDay(now);
  let pilotKeepsNextDay = false;
  if (pilotScheduled && utcDay(next) === utcDay(pilotNext)) {
    next = nextUtcDay(next);
    pilotKeepsNextDay = true;
  }
  const reason = dailyBlocked ? 'provider_daily_cap' : 'pilot_priority';
  const message = pilotKeepsNextDay
    ? 'A full initial collection is queued. The existing recurring pilot keeps the earlier provider day.'
    : 'A full initial collection does not fit the current provider day. Initial collection stays queued.';
  return { ...base, eligible: false, reason, nextEligibleAt: next.toISOString(), message };
}

module.exports = {
  OBSERVED_USD,
  RESERVATION_USD,
  MONTHLY_COLLECTIONS,
  GLOBAL_DAILY_USD,
  planSharedBudget,
  settleReservation,
  describeCollectionAdmission,
};
