'use strict';

const HISTORICAL_EXECUTIONS = ['6b0d9c7f6485dc04190f76d1', '6b0d9c7f6485dc04190f76d5'];
const DAY_MS = 86400000;

const PILOT = Object.freeze({
  authorizationKey: 'phase-6e-instagram-recurring-pilot',
  accountId: '6b0d9c7f6485dc04190f76c8',
  platformAccountId: '44314487500',
  handle: '___venkat.__.32',
  provider: 'instagram-data-api/instagram-scraper',
  platform: 'instagram',
  operations: Object.freeze(['profile', 'content']),
  scope: 'recurring',
  maxOccurrences: 3,
  maxProfileExecutions: 3,
  maxContentExecutions: 3,
  maxContentItems: 5,
  profileCapUsd: 0.1,
  contentCapUsd: 0.4,
  maxExposureUsd: 0.5,
  cumulativeExposureUsd: 1.5,
  historicalExposureUsd: 0.5,
  intervalMs: DAY_MS,
  expiresInMs: 7 * DAY_MS,
  paidExpenditureInr: 0,
  fallback: false,
  automaticResubmission: false,
  estimatedActorChargeUsd: 0.009699,
  issued: false,
});

function proposedRecurringPilot(now = new Date()) {
  return {
    ...PILOT,
    operations: [...PILOT.operations],
    historicalExposure: {
      executionIds: [...HISTORICAL_EXECUTIONS],
      amountUsd: PILOT.historicalExposureUsd,
    },
    startsAt: now,
    expiresAt: new Date(now.getTime() + PILOT.expiresInMs),
    issued: false,
  };
}

const MIN_SPACING_MS = 10 * 60 * 60 * 1000;

const ESTIMATES = Object.freeze({
  label: 'estimate_not_authorization',
  oneFullSyncUsd: 0.003233,
  twoPerDayUsd: 0.006466,
  thirtyDayOneInfluencerUsd: 0.19398,
  profileCapUsd: 0.1,
  contentCapUsd: 0.4,
  perSyncCapUsd: 0.5,
  dailyCapUsd: 0.5,
  historicalExposureUsd: 0.5,
});

const TWICE_DAILY_PILOT = Object.freeze({
  authorizationKey: 'phase-6e2-instagram-twice-daily-pilot',
  accountId: '6b0d9c7f6485dc04190f76c8',
  platformAccountId: '44314487500',
  handle: '___venkat.__.32',
  provider: 'instagram-data-api/instagram-scraper',
  platform: 'instagram',
  operations: Object.freeze(['profile', 'content']),
  scope: 'recurring',
  cadence: 'twice_daily_ist',
  maxOccurrences: 3,
  occurrenceCapMeaning: 'pilot_only',
  productCadence: 'twice_daily_ist',
  maxProfileExecutions: 3,
  maxContentExecutions: 3,
  maxContentItems: 5,
  profileCapUsd: 0.1,
  contentCapUsd: 0.4,
  maxExposureUsd: 0.5,
  cumulativeExposureUsd: 1.5,
  historicalExposureUsd: 0.5,
  combinedPotentialUsd: 2,
  intervalMs: MIN_SPACING_MS,
  spacingMeaning: 'minimum_gap_not_a_fixed_12_hour_period',
  windowsIst: Object.freeze(['06:00', '16:00']),
  maxFullCollectionsPerIstDay: 2,
  dailyAccountCapUsd: 1,
  dailyProviderAllowanceUsd: 1,
  globalDailyCapUsd: 0.5,
  pilotCapMeaning: 'proposed_for_this_account_only_not_issued',
  expiresInMs: 7 * DAY_MS,
  paidExpenditureInr: 0,
  fallback: false,
  automaticResubmission: false,
  continuationApproved: false,
  firstOccurrenceReviewRequired: true,
  issued: false,
  persisted: false,
});

function proposedTwiceDailyPilot(now = new Date()) {
  return {
    ...TWICE_DAILY_PILOT,
    operations: [...TWICE_DAILY_PILOT.operations],
    windowsIst: [...TWICE_DAILY_PILOT.windowsIst],
    requiredHistoricalExposure: {
      executionIds: [...HISTORICAL_EXECUTIONS],
      amountUsd: TWICE_DAILY_PILOT.historicalExposureUsd,
      persisted: false,
      approved: false,
    },
    estimates: { ...ESTIMATES },
    startsAt: now,
    expiresAt: new Date(now.getTime() + TWICE_DAILY_PILOT.expiresInMs),
    issued: false,
    persisted: false,
    approvalSteps: [
      'Confirm phase-6e-instagram-recurring-pilot remains unissued and its 24-hour record is not converted.',
      'Review the first full collection before any later occurrence. continuationApproved stays false until that review.',
      'Persist historical execution ids 6b0d9c7f6485dc04190f76d1 and 6b0d9c7f6485dc04190f76d5 and the $0.50 amount on the authorization at issuance. Constants are not approval.',
      'Issue phase-6e2-instagram-twice-daily-pilot only after that evidence is stored, for administrator review, with 3 occurrences, 10-hour minimum spacing, and a 7-day expiry.',
      'Keep the global daily cap at $0.50. The proposed $1.00 account cap and $1.00 provider allowance apply only to this unissued pilot and stay inactive until the owner approves issuance.',
      'Add the proposed cron only in a separate production change. vercel.json is not part of this preparation.',
      'Set no scheduler, dispatcher, or provider execution flag from this preparation.',
    ],
  };
}

function sharedMonthlyPlan(input = {}) {
  if (input.preflightPresent !== true) {
    return {
      ok: false,
      code: 'preflight_failed',
      message: 'Monthly planning fails closed when provider preflight is missing.',
      historicalExposureUsd: ESTIMATES.historicalExposureUsd,
      additionalPaidInr: 0,
      estimateLabel: ESTIMATES.label,
    };
  }
  return {
    ok: true,
    historicalExposureUsd: ESTIMATES.historicalExposureUsd,
    thirtyDayEstimateUsd: ESTIMATES.thirtyDayOneInfluencerUsd,
    combinedPlanningUsd: Number((ESTIMATES.historicalExposureUsd + ESTIMATES.thirtyDayOneInfluencerUsd).toFixed(5)),
    dailyCapUsd: ESTIMATES.dailyCapUsd,
    perSyncCapUsd: ESTIMATES.perSyncCapUsd,
    additionalPaidInr: 0,
    estimateLabel: ESTIMATES.label,
    doubleCounted: false,
  };
}

module.exports = {
  HISTORICAL_EXECUTIONS,
  PILOT,
  ESTIMATES,
  TWICE_DAILY_PILOT,
  proposedRecurringPilot,
  proposedTwiceDailyPilot,
  sharedMonthlyPlan,
};
