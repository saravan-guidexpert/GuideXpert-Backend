'use strict';

const PROFILE_EXECUTION_ID = '6b0d9c7f6485dc04190f76d1';
const CONTENT_EXECUTION_ID = '6b0d9c7f6485dc04190f76d5';
const CLOSED_AUTHORIZATION_KEY = 'phase-1f2-instagram-retry';
const ACCOUNT_ID = '6b0d9c7f6485dc04190f76c8';
const PROVIDER = 'instagram-data-api/instagram-scraper';

const SCOPE = Object.freeze({
  accountId: ACCOUNT_ID,
  creatorId: '6b0d9c7f6485dc04190f76c6',
  handle: '___venkat.__.32',
  platformAccountId: '44314487500',
  profileUrl: 'https://www.instagram.com/___venkat.__.32/',
  provider: PROVIDER,
  actor: PROVIDER,
  profileCollections: 1,
  contentCollections: 1,
  maxContentItems: 5,
  fallbackProvider: false,
  automaticResubmission: false,
  mediaDownloads: false,
  historicalProfileUsd: 0.001193,
  historicalContentUsd: 0.00204,
  historicalCombinedUsd: 0.003233,
  profileCapUsd: 0.1,
  contentCapUsd: 0.4,
  combinedCapUsd: 0.5,
  providerChargeQuery: 'maxTotalChargeUsd',
  includeViews: false,
});

function failure(code, message) {
  return { ok: false, code, message, writes: false, applicable: false };
}

function matchesUnresolved(row, expected) {
  return Boolean(row)
    && String(row._id) === expected.id
    && String(row.accountId) === ACCOUNT_ID
    && row.provider === PROVIDER
    && row.operation === expected.operation
    && row.status === 'failed'
    && row.providerRunId == null
    && row.actualUsd == null
    && row.chargeState === 'unknown'
    && row.budgetStatus === 'unsettled'
    && Math.abs(Number(row.reservedUsd) - expected.reservedUsd) < 1e-9
    && Math.abs(Number(row.maxApprovedUsd) - expected.reservedUsd) < 1e-9;
}

function proposeInstagramReconciliation(input = {}) {
  const executions = Array.isArray(input.executions) ? input.executions : [];
  const profile = executions.find((row) => String(row && row._id) === PROFILE_EXECUTION_ID);
  const content = executions.find((row) => String(row && row._id) === CONTENT_EXECUTION_ID);
  const profileOk = matchesUnresolved(profile, { id: PROFILE_EXECUTION_ID, operation: 'instagram_profile', reservedUsd: 0.1 });
  const contentOk = matchesUnresolved(content, { id: CONTENT_EXECUTION_ID, operation: 'instagram_content', reservedUsd: 0.4 });
  const budget = input.budget || null;
  const budgetOk = Boolean(budget)
    && budget.provider === PROVIDER
    && budget.dayKey === '2026-11-30'
    && Math.abs(Number(budget.reservedUsd) - 0.5) < 1e-9
    && Math.abs(Number(budget.settledUsd) - 0.003233) < 1e-9
    && budget.spendingRestricted !== true
    && Array.isArray(budget.unsettledExecutionIds)
    && budget.unsettledExecutionIds.map(String).sort().join(',') === [PROFILE_EXECUTION_ID, CONTENT_EXECUTION_ID].sort().join(',');
  const authorization = input.authorization || null;
  const authorizationClosed = Boolean(authorization)
    && authorization.authorizationKey === CLOSED_AUTHORIZATION_KEY
    && authorization.status === 'closed'
    && authorization.closeReason === 'completed'
    && authorization.ownerAcceptance === 'unresolved_exposure_retained'
    && Number(authorization.priorExposureUsd) === 0.5
    && authorization.remaining
    && authorization.remaining.instagram_profile === 0
    && authorization.remaining.instagram_content === 0;
  if (!profileOk || !contentOk || !budgetOk || !authorizationClosed) {
    return failure('evidence_mismatch', 'The stored Instagram financial evidence does not match the unresolved exposure.');
  }
  const availableCreditsUsd = input.ownerStatement ? input.ownerStatement.availableCreditsUsd : null;
  const providerRuns = Array.isArray(input.providerRuns) ? input.providerRuns : null;
  const failedWindow = {
    start: '2026-11-30T15:50:00.000Z',
    end: '2026-11-30T16:00:00.000Z',
  };
  const runsInWindow = providerRuns
    ? providerRuns.filter((run) => {
      const started = Date.parse(run && run.startedAt);
      return Number.isFinite(started)
        && started >= Date.parse(failedWindow.start)
        && started <= Date.parse(failedWindow.end);
    })
    : null;
  const neverSubmittedEvidence = {
    stored: profile.providerRunId == null
      && content.providerRunId == null
      && profile.submittedAt == null
      && content.submittedAt == null
      && profile.status === 'failed'
      && content.status === 'failed',
    providerWindowChecked: Array.isArray(runsInWindow),
    providerRunsInFailedWindow: Array.isArray(runsInWindow) ? runsInWindow.length : null,
    conclusion: Array.isArray(runsInWindow) && runsInWindow.length === 0 && profile.providerRunId == null && content.providerRunId == null
      ? 'never_submitted_no_provider_run_in_window'
      : 'charge_not_established',
  };
  const recurring = input.recurringAuthorization || null;
  const recurringAccounts = Boolean(recurring)
    && String(recurring.accountId) === ACCOUNT_ID
    && recurring.status === 'active'
    && recurring.historicalExposure
    && Array.isArray(recurring.historicalExposure.executionIds)
    && recurring.historicalExposure.executionIds.map(String).sort().join(',') === [PROFILE_EXECUTION_ID, CONTENT_EXECUTION_ID].sort().join(',')
    && Math.abs(Number(recurring.historicalExposure.amountUsd) - 0.5) < 1e-9;
  return {
    ok: true,
    applicable: false,
    writes: false,
    code: 'charge_not_established',
    retainExposure: true,
    reopenClosedAuthorization: false,
    newAuthorizationSupported: false,
    revision: null,
    reason: 'Both failed executions have a null actual charge and no provider run id. applyChargeRevision requires a known settled amount and cannot reduce one. A displayed credit balance does not identify these executions. Exposure stays retained; an active recurring authorization may account for it without clearing the ledger.',
    exposureUsd: 0.5,
    settledUsd: 0.003233,
    availableCreditsAreNotProof: availableCreditsUsd != null,
    billingCycle: 'unverified',
    neverSubmittedEvidence,
    accountedByRecurringAuthorization: recurringAccounts,
    scope: SCOPE,
  };
}

function operationalPlan() {
  return {
    ok: true,
    executed: false,
    writesDatabase: false,
    providerRequests: 0,
    liveSynchronization: 'disabled',
    reconciliation: 'charge_not_established',
    scope: SCOPE,
    expectedCreditUsd: {
      historical: SCOPE.historicalCombinedUsd,
      guaranteed: false,
    },
    maximumCreditUsd: {
      profile: SCOPE.profileCapUsd,
      content: SCOPE.contentCapUsd,
      combined: SCOPE.combinedCapUsd,
      internalCapIsSufficient: false,
      providerControl: 'The Actor submission must send maxTotalChargeUsd, and the Apify plan must still be FREE with the usage ceiling equal to included credits.',
    },
    command: 'node scripts/ugcInstagramOperationalSync.js',
    executeCommand: 'node scripts/ugcInstagramOperationalSync.js --execute --approve phase-6b4-instagram-one-profile-latest-5',
    executeResult: 'financial_blocker_retained',
  };
}

function runCli(argv) {
  const args = Array.isArray(argv) ? argv : [];
  if (args.includes('--execute') || args.includes('--approve')) {
    return {
      exitCode: 2,
      body: {
        ok: false,
        code: 'financial_blocker_retained',
        executed: false,
        writesDatabase: false,
        providerRequests: 0,
        message: 'The unresolved $0.50 exposure is retained. This command does not submit an Actor run.',
      },
    };
  }
  return { exitCode: 0, body: operationalPlan() };
}

module.exports = {
  PROFILE_EXECUTION_ID,
  CONTENT_EXECUTION_ID,
  CLOSED_AUTHORIZATION_KEY,
  SCOPE,
  proposeInstagramReconciliation,
  operationalPlan,
  runCli,
};
