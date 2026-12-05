'use strict';

const UgcMultimediaAuthorization = require('../../../models/UgcMultimediaAuthorization');
const UgcClassificationAttempt = require('../../../models/UgcClassificationAttempt');
const UgcBudgetDay = require('../../../models/UgcBudgetDay');
const UgcClassificationSpendEntry = require('../../../models/UgcClassificationSpendEntry');
const { LEDGER_PROVIDER } = require('../classification/spendLedger');

function usd(value) {
  return Number(Number(value || 0).toFixed(8));
}

/**
 * Reports multimedia expenditure from ugc_budget_days and the per-content spend entries. Read-only; never
 * corrects anything and never gates work.
 *
 * Single-use authorizations predate the daily ledger: their spend lives on the authorization document and was
 * never written to ugc_budget_days. That is reported as an explicit, itemized gap (not an error and not
 * invented spend).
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
  const entryRows = await UgcClassificationSpendEntry.aggregate([
    { $match: { state: 'settled' } },
    { $group: { _id: '$dayKey', confirmed: { $sum: '$confirmedUnits' }, estimated: { $sum: '$estimatedUnits' }, unresolved: { $sum: '$unresolvedUnits' }, items: { $sum: 1 } } },
    { $sort: { _id: 1 } },
  ]);
  const ledger = ledgerRows.map((row) => ({
    dayKey: row.dayKey,
    reservedUsd: usd(row.reservedUsd),
    settledUsd: usd(row.settledUsd),
    classificationRequests: (row.reservedQuota || 0) + (row.consumedQuota || 0),
    unsettledCharges: (row.unsettledExecutionIds || []).length,
  }));
  const entries = entryRows.map((row) => ({
    dayKey: row._id,
    confirmedUsd: usd(row.confirmed / 1e8),
    estimatedUsd: usd(row.estimated / 1e8),
    unresolvedUsd: usd(row.unresolved / 1e8),
    items: row.items,
  }));
  const unmirroredSpentUsd = usd(singleUse.reduce((total, row) => total + row.recordedSpentUsd, 0));
  return {
    ok: true,
    code: 'ledger_recorded',
    ledgerProvider: LEDGER_PROVIDER,
    dailyLedger: ledger,
    perContentEntries: entries,
    singleUseAuthorizations: singleUse,
    unmirroredSingleUseSpentUsd: unmirroredSpentUsd,
    unresolvedSingleUseExposureUsd: usd(singleUse.reduce((total, row) => total + row.unresolvedExposureUsd, 0)),
    note: 'Informational. Spend is recorded and never limits work. Confirmed, estimated and unresolved amounts are kept apart. Single-use authorization spend predates the ledger and is itemized as a gap.',
    writes: false,
    providerRequests: 0,
  };
}

module.exports = { verifyMultimediaExpenditure };
