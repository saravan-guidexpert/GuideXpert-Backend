'use strict';

/**
 * READ-ONLY financial variance report. Writes nothing, calls no provider (no Apify, no OpenAI).
 *
 *   node scripts/ugcFinancialVariancesReport.js
 *   node scripts/ugcFinancialVariancesReport.js --execution <id> --provider-usd 0.001193
 *
 * It lays the recorded charges next to the day ledger and the multimedia settlements so that every
 * variance is visible and itemized. It never changes a confirmed amount and never converts unresolved
 * exposure into a confirmed charge. The second form only PRINTS the revision that an owner-supplied
 * provider figure would imply; applying it needs the existing audited charge-revision mechanism and a
 * separate approval, and is deliberately not done here.
 */

const { run, arg } = require('./_ugcScriptBoot');

const round = (value) => Number((Number(value) || 0).toFixed(8));

run(async () => {
  const UgcProviderExecution = require('../models/UgcProviderExecution');
  const UgcBudgetDay = require('../models/UgcBudgetDay');
  const UgcChargeRevision = require('../models/UgcChargeRevision');
  const UgcMultimediaAuthorization = require('../models/UgcMultimediaAuthorization');

  const [executions, days, revisions, authorizations] = await Promise.all([
    UgcProviderExecution.find({}).select('provider operation providerRunId status chargeState actualUsd maxApprovedUsd estimatedUsd budgetStatus budgetDayKey completedAt').sort({ completedAt: 1 }).lean(),
    UgcBudgetDay.find({}).select('dayKey provider settledUsd reservedUsd unknownChargeCount unsettledChargeCount').lean(),
    UgcChargeRevision.find({}).select('revisionKey executionId previousActualUsd revisedActualUsd status').lean(),
    UgcMultimediaAuthorization.find({}).select('code status spentUsd reservationUsd boundContentId settlement').lean(),
  ]);

  const ledger = new Map();
  for (const day of days) ledger.set(`${day.dayKey}|${day.provider}`, day);
  const sums = new Map();
  for (const execution of executions) {
    if (execution.chargeState !== 'known' || execution.actualUsd == null) continue;
    const key = `${execution.budgetDayKey}|${execution.provider}`;
    sums.set(key, round((sums.get(key) || 0) + execution.actualUsd));
  }
  const dayReconciliation = [...ledger.entries()].map(([key, day]) => ({
    dayKey: day.dayKey,
    provider: day.provider,
    ledgerSettledUsd: round(day.settledUsd),
    sumOfKnownExecutionChargesUsd: sums.get(key) || 0,
    differenceUsd: round(day.settledUsd - (sums.get(key) || 0)),
    unknownCharges: day.unknownChargeCount || 0,
    unsettledCharges: day.unsettledChargeCount || 0,
  }));

  const multimedia = authorizations.map((auth) => {
    const settlement = auth.settlement || {};
    return {
      code: auth.code,
      status: auth.status,
      recordedSpentUsd: round(auth.spentUsd),
      confirmedUsd: round(settlement.confirmedUsd),
      estimatedUsd: round(settlement.estimatedUsd),
      unresolvedExposureUsd: round(settlement.unresolvedExposureUsd),
      treatment: round(settlement.unresolvedExposureUsd) > 0
        ? 'unresolved exposure retained as recorded; it is not a confirmed charge and is not overwritten'
        : 'no unresolved exposure recorded',
    };
  });

  const report = {
    ok: true,
    readOnly: true,
    providerRequests: 0,
    collectionExecutions: executions
      .filter((execution) => /instagram-data-api|apify/i.test(execution.provider))
      .map((execution) => ({
        executionId: String(execution._id),
        runIdPresent: Boolean(execution.providerRunId),
        status: execution.status,
        chargeState: execution.chargeState,
        recordedActualUsd: execution.actualUsd == null ? null : round(execution.actualUsd),
        maxApprovedUsd: round(execution.maxApprovedUsd),
        dayKey: execution.budgetDayKey,
      })),
    chargeRevisions: revisions.map((row) => ({ revisionKey: row.revisionKey, executionId: String(row.executionId), previousUsd: row.previousActualUsd, revisedUsd: row.revisedActualUsd, status: row.status })),
    dayReconciliation,
    multimedia,
    notes: [
      'Recorded charges are never lowered: the revision mechanism only allows an increase, and only against owner-supplied provider evidence.',
      'Unresolved multimedia exposure cannot be recovered from stored records and is never presented as a confirmed charge.',
    ],
  };

  const executionId = arg('--execution');
  const providerUsd = Number(arg('--provider-usd'));
  if (executionId && Number.isFinite(providerUsd)) {
    const execution = executions.find((row) => String(row._id) === executionId);
    if (!execution || execution.chargeState !== 'known') {
      report.proposal = { ok: false, code: 'execution_not_found_or_charge_not_known' };
    } else {
      const delta = round(providerUsd - execution.actualUsd);
      report.proposal = {
        ok: delta > 0,
        executionId,
        recordedUsd: round(execution.actualUsd),
        ownerSuppliedProviderUsd: round(providerUsd),
        varianceUsd: delta,
        withinApprovedCap: providerUsd <= execution.maxApprovedUsd + 1e-9,
        action: delta > 0
          ? 'A revision could be applied through the audited charge-revision mechanism after separate approval. Nothing was written.'
          : 'No increase is implied; a recorded charge is never reduced.',
      };
    }
  }

  console.log(JSON.stringify(report, null, 2));
});
