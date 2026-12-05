'use strict';

const UgcProviderExecution = require('../../../models/UgcProviderExecution');
const UgcBudgetDay = require('../../../models/UgcBudgetDay');
const UgcContent = require('../../../models/UgcContent');
const UgcClassificationSpendEntry = require('../../../models/UgcClassificationSpendEntry');
const UgcHistoricalCollection = require('../../../models/UgcHistoricalCollection');
const UgcMediaRecovery = require('../../../models/UgcMediaRecovery');
const { readSpendSummary, fromUnits } = require('../classification/spendLedger');
const { assessUnknownExposure, readInstagramPreflightGate } = require('../operations/readiness');

/**
 * Informational financial view for the dashboard. Nothing here is read by an admission decision: it only reports
 * what the ledgers recorded, so an administrator can compare it with the provider invoices.
 */

const RECOVERY_LEDGER = 'apify-media-recovery';
const SYNC_OPERATIONS = ['instagram_profile', 'instagram_content'];
const HISTORICAL_OPERATIONS = ['instagram_content_history'];

function round(value) {
  return Number((Number(value) || 0).toFixed(6));
}

function dayKeyOf(date) {
  return date.toISOString().slice(0, 10);
}

function monthKeyOf(date) {
  return date.toISOString().slice(0, 7);
}

function emptyApify() {
  return { requests: 0, confirmedUsd: 0, estimatedUsd: 0, unresolvedRequests: 0, unresolvedUsd: 0 };
}

async function executionTotals(match) {
  const rows = await UgcProviderExecution.aggregate([
    { $match: { platform: 'instagram', ...match } },
    {
      $group: {
        _id: { operation: '$operation', known: { $eq: ['$chargeState', 'known'] } },
        requests: { $sum: 1 },
        actual: { $sum: { $ifNull: ['$actualUsd', 0] } },
        estimated: { $sum: { $ifNull: ['$estimatedUsd', 0] } },
        reserved: { $sum: { $ifNull: ['$reservedUsd', 0] } },
      },
    },
  ]);
  const out = { sync: emptyApify(), historical: emptyApify(), other: emptyApify() };
  for (const row of rows) {
    const operation = row._id.operation;
    const bucket = SYNC_OPERATIONS.includes(operation)
      ? out.sync
      : (HISTORICAL_OPERATIONS.includes(operation) ? out.historical : out.other);
    bucket.requests += row.requests;
    if (row._id.known) bucket.confirmedUsd += row.actual;
    else {
      // The provider did not report the charge. The estimate is kept apart as unresolved, never added to spend.
      bucket.estimatedUsd += row.estimated;
      bucket.unresolvedRequests += row.requests;
      bucket.unresolvedUsd += row.reserved || row.estimated;
    }
  }
  for (const bucket of Object.values(out)) {
    for (const key of ['confirmedUsd', 'estimatedUsd', 'unresolvedUsd']) bucket[key] = round(bucket[key]);
  }
  return out;
}

async function recoveryTotals(now) {
  const dayKey = dayKeyOf(now);
  const monthKey = monthKeyOf(now);
  const rows = await UgcBudgetDay.find({ provider: RECOVERY_LEDGER }).select('dayKey settledUsd reservedUsd').lean();
  const sum = (filter) => round(rows.filter(filter).reduce((total, row) => total + Number(row.settledUsd || 0) + Number(row.reservedUsd || 0), 0));
  const [runs, byState] = await Promise.all([
    UgcMediaRecovery.countDocuments({ tier: 'apify_run' }),
    UgcMediaRecovery.aggregate([{ $group: { _id: '$state', count: { $sum: 1 } } }]),
  ]);
  return {
    todayUsd: sum((row) => row.dayKey === dayKey),
    monthUsd: sum((row) => String(row.dayKey).startsWith(monthKey)),
    allTimeUsd: sum(() => true),
    providerRuns: runs,
    byState: Object.fromEntries(byState.map((row) => [row._id || 'none', row.count])),
  };
}

async function ledgerByDay(now) {
  const monthKey = monthKeyOf(now);
  const rows = await UgcBudgetDay.find({ dayKey: { $regex: `^${monthKey}` } })
    .select('dayKey provider settledUsd reservedUsd')
    .sort({ dayKey: -1 })
    .limit(200)
    .lean();
  return rows.map((row) => ({
    dayKey: row.dayKey,
    provider: row.provider,
    settledUsd: round(row.settledUsd),
    reservedUsd: round(row.reservedUsd),
  }));
}

async function openAiBreakdown() {
  const contentCollection = UgcContent.collection.collectionName;
  const [withTranscription, historical] = await Promise.all([
    UgcClassificationSpendEntry.aggregate([
      { $match: { state: { $in: ['settled', 'reserved'] }, 'transcription.submitted': true } },
      { $group: { _id: null, items: { $sum: 1 }, confirmed: { $sum: '$confirmedUnits' }, estimated: { $sum: '$estimatedUnits' } } },
    ]),
    UgcClassificationSpendEntry.aggregate([
      { $match: { state: { $in: ['settled', 'reserved'] } } },
      { $lookup: { from: contentCollection, localField: 'contentId', foreignField: '_id', as: 'content' } },
      { $match: { 'content.collectionSource': 'historical_backfill' } },
      { $group: { _id: null, items: { $sum: 1 }, confirmed: { $sum: '$confirmedUnits' }, estimated: { $sum: '$estimatedUnits' } } },
    ]),
  ]);
  const shape = (rows) => {
    const row = rows[0] || {};
    return {
      items: row.items || 0,
      confirmedUsd: fromUnits(row.confirmed),
      estimatedUsd: fromUnits(row.estimated),
      totalUsd: fromUnits((row.confirmed || 0) + (row.estimated || 0)),
    };
  };
  return { contentWithTranscription: shape(withTranscription), historicalContent: shape(historical) };
}

async function historicalCollectionTotals() {
  const rows = await UgcHistoricalCollection.aggregate([
    {
      $group: {
        _id: null,
        collections: { $sum: 1 },
        spent: { $sum: '$budget.spentUsd' },
        reserved: { $sum: '$budget.reservedUsd' },
        unresolved: { $sum: '$budget.unresolvedUsd' },
      },
    },
  ]);
  const row = rows[0] || {};
  return {
    collections: row.collections || 0,
    spentUsd: round(row.spent),
    reservedUsd: round(row.reserved),
    unresolvedUsd: round(row.unresolved),
  };
}

async function readCreditBalance(options) {
  const env = options.env || process.env;
  const read = options.readCredit || (() => readInstagramPreflightGate(env));
  try {
    const gate = await read(env);
    const snapshot = gate && gate.snapshot;
    if (gate && gate.preflightOk && snapshot) {
      return {
        status: 'available',
        planId: snapshot.planId || null,
        remainingUsd: snapshot.remainingUsd == null ? null : round(snapshot.remainingUsd),
        usageUsd: snapshot.usageUsd == null ? null : round(snapshot.usageUsd),
        includedCreditsUsd: snapshot.includedCreditsUsd == null ? null : round(snapshot.includedCreditsUsd),
      };
    }
    return { status: 'unavailable', reason: (gate && gate.freeCredit && gate.freeCredit.reason) || 'The provider balance could not be read.' };
  } catch {
    return { status: 'unavailable', reason: 'The provider balance could not be read.' };
  }
}

/**
 * options.readCredit is injected by tests so no provider request is made. Without it the balance is read from the
 * provider account endpoint (a read that costs nothing).
 */
async function readFinancialSummary(options = {}) {
  const now = options.now || new Date();
  const dayKey = dayKeyOf(now);
  const monthKey = monthKeyOf(now);
  const startOfDay = new Date(`${dayKey}T00:00:00.000Z`);
  const startOfMonth = new Date(`${monthKey}-01T00:00:00.000Z`);
  const [openai, openaiBreakdown, today, month, allTime, recovery, historicalCollections, exposure, ledgers, credit] = await Promise.all([
    readSpendSummary({ now }),
    openAiBreakdown(),
    executionTotals({ createdAt: { $gte: startOfDay } }),
    executionTotals({ createdAt: { $gte: startOfMonth } }),
    executionTotals({}),
    recoveryTotals(now),
    historicalCollectionTotals(),
    assessUnknownExposure(),
    ledgerByDay(now),
    readCreditBalance(options),
  ]);
  const apifyTotal = (bucketSet) => round(Object.values(bucketSet).reduce((sum, b) => sum + b.confirmedUsd + b.estimatedUsd, 0));
  const apifyRequests = (bucketSet) => Object.values(bucketSet).reduce((sum, b) => sum + b.requests, 0);
  const unresolvedOpenAi = openai.allTime.unresolvedUsd;
  const unresolvedApify = round(allTime.sync.unresolvedUsd + allTime.historical.unresolvedUsd + allTime.other.unresolvedUsd);
  return {
    ok: true,
    informationalOnly: true,
    blocksWork: false,
    asOf: now.toISOString(),
    apify: {
      today: { ...today, totalUsd: apifyTotal(today), requests: apifyRequests(today) },
      month: { ...month, totalUsd: apifyTotal(month), requests: apifyRequests(month) },
      allTime: { ...allTime, totalUsd: apifyTotal(allTime), requests: apifyRequests(allTime) },
      mediaRecovery: recovery,
      historicalCollections,
      credit,
    },
    openai: {
      ...openai,
      breakdown: openaiBreakdown,
      balance: { status: 'unavailable', reason: 'The provider does not expose a spend balance for this key.' },
    },
    estimatedVersusActual: {
      apifyConfirmedUsd: round(Object.values(allTime).reduce((sum, b) => sum + b.confirmedUsd, 0)),
      apifyEstimatedUsd: round(Object.values(allTime).reduce((sum, b) => sum + b.estimatedUsd, 0)),
      openaiConfirmedUsd: openai.allTime.confirmedUsd,
      openaiEstimatedUsd: openai.allTime.estimatedUsd,
    },
    unresolvedExposure: {
      apifyUsd: unresolvedApify,
      openaiUsd: unresolvedOpenAi,
      totalUsd: round(unresolvedApify + unresolvedOpenAi),
      unresolvedProviderRequests: exposure.count,
      note: 'Unresolved amounts are charges whose outcome the provider did not confirm. They are shown for reconciliation and never block work.',
    },
    ledgers,
    providerRequests: 0,
  };
}

module.exports = { readFinancialSummary, RECOVERY_LEDGER };
