'use strict';

const UgcMultimediaAuthorization = require('../../../models/UgcMultimediaAuthorization');
const UgcClassificationAttempt = require('../../../models/UgcClassificationAttempt');
const UgcBudgetDay = require('../../../models/UgcBudgetDay');
const { LEDGER_PROVIDER, verifyRecurringLedger } = require('./recurringPolicy');

function usd(value) {
  return Number(Number(value || 0).toFixed(8));
}

/**
 * Verifies multimedia expenditure against ugc_budget_days. Read-only; never corrects anything.
 *
 * Single-use authorizations predate the daily ledger: their spend lives on the authorization document and was
 * never written to ugc_budget_days. That is reported as an explicit, itemized gap (not an error and not
 * invented spend). Recurring-policy spend is written to the ledger as it happens, so those rows must reconcile
 * exactly with the per-content entries and the monthly counters.
 */
async function verifyMultimediaExpenditure(options = {}) {
  const [authorizations, ledgerRows] = await Promise.all([
    UgcMultimediaAuthorization.find({}).select('code status spentUsd settlement consumedAt boundContentId').lean(),
    UgcBudgetDay.find({ provider: LEDGER_PROVIDER }).select('dayKey reservedUsd settledUsd limitUsd limitQuota reservedQuota consumedQuota unsettledExecutionIds').lean(),
  ]);
  const singleUse = [];
  for (const auth of authorizations) {
    const settlement = auth.settlement || {};
    const attempt = auth.boundContentId
      ? await UgcClassificationAttempt.findOne({ contentId: auth.boundContentId }).select('usage chargeState').lean()
      : null;
    const attemptUsd = attempt && attempt.usage && attempt.usage.usageDerivedCostUsd != null ? attempt.usage.usageDerivedCostUsd : null;
    const confirmed = settlement.confirmedUsd != null ? settlement.confirmedUsd : (settlement.classification && settlement.classification.usd) || 0;
    singleUse.push({
      code: auth.code,
      status: auth.status,
      dayKey: auth.consumedAt ? new Date(auth.consumedAt).toISOString().slice(0, 10) : null,
      recordedSpentUsd: usd(auth.spentUsd),
      confirmedUsd: usd(confirmed),
      estimatedUsd: usd(settlement.estimatedUsd || (settlement.transcription && settlement.transcription.usd) || 0),
      unresolvedExposureUsd: usd(settlement.unresolvedExposureUsd),
      mirroredToBudgetDays: false,
      // When the attempt still holds the same content, its usage must agree with the authorization's confirmed amount.
      attemptUsageUsd: attemptUsd,
      attemptAgreesWithAuthorization: attemptUsd == null || confirmed === 0 ? null : Math.abs(attemptUsd - confirmed) < 1e-8,
    });
  }
  const recurring = await verifyRecurringLedger({ code: options.policyCode });
  const recurringLedger = ledgerRows.map((row) => ({
    dayKey: row.dayKey,
    reservedUsd: usd(row.reservedUsd),
    settledUsd: usd(row.settledUsd),
    limitUsd: usd(row.limitUsd),
    classificationRequests: (row.reservedQuota || 0) + (row.consumedQuota || 0),
    unsettledCharges: (row.unsettledExecutionIds || []).length,
  }));
  const unmirroredSpentUsd = usd(singleUse.reduce((total, row) => total + row.recordedSpentUsd, 0));
  return {
    ok: recurring.ok,
    code: recurring.ok ? 'recurring_ledger_consistent' : 'recurring_ledger_mismatch',
    ledgerProvider: LEDGER_PROVIDER,
    recurringLedger,
    recurringReconciliation: recurring,
    singleUseAuthorizations: singleUse,
    unmirroredSingleUseSpentUsd: unmirroredSpentUsd,
    unresolvedSingleUseExposureUsd: usd(singleUse.reduce((total, row) => total + row.unresolvedExposureUsd, 0)),
    note: 'Single-use authorization spend predates the daily ledger and is reported here as an itemized gap. It is not copied into ugc_budget_days, and no unresolved amount is altered.',
    writes: false,
    providerRequests: 0,
  };
}

module.exports = { verifyMultimediaExpenditure };
