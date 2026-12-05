'use strict';

const { randomUUID } = require('crypto');
const UgcClassificationSpendEntry = require('../../../models/UgcClassificationSpendEntry');
const UgcBudgetDay = require('../../../models/UgcBudgetDay');
const { classificationExposure } = require('../media/cost');
const { estimateTranscriptionUsd } = require('../media/transcribe');
const { LIMITS } = require('../media/limits');

/**
 * Record-only spend ledger for automatic classification and media work.
 *
 * It never refuses work. It records, per content item, what was reserved as a worst-case estimate, what was
 * confirmed by the provider, what was only estimated, and what is unresolved (a paid request whose outcome is
 * unknown). Concurrency is limited per content item only, so one post is never processed by two workers at once.
 * Amounts are integer units of 1e-8 USD so increments never drift.
 */

const LEDGER_PROVIDER = 'openai-multimedia-classification';
const POLICY_CODE = 'unrestricted';
const UNITS_PER_USD = 1e8;
const LEASE_MS = 15 * 60 * 1000;

function toUnits(usd) {
  const value = Number(usd);
  return Number.isFinite(value) && value > 0 ? Math.round(value * UNITS_PER_USD) : 0;
}

function fromUnits(units) {
  return Number((Number(units || 0) / UNITS_PER_USD).toFixed(8));
}

function dayKeyOf(date) {
  return date.toISOString().slice(0, 10);
}

function monthKeyOf(date) {
  return date.toISOString().slice(0, 7);
}

function isDuplicateKey(err) {
  return Boolean(err && (err.code === 11000 || /E11000/.test(String(err.message || ''))));
}

/** Worst case for one item: every allowed frame, a full-length speech reel, every token billed as a cache write. */
function defaultEstimateUsd() {
  const classification = classificationExposure({ images: LIMITS.maxFrames });
  const transcription = estimateTranscriptionUsd(LIMITS.maxDurationSeconds);
  return Number((classification.maximumReservationUsd + (transcription.ok ? transcription.maximumUsd : 0)).toFixed(6));
}

/**
 * Takes the processing claim for one content item and records its worst-case estimate.
 * A content item can be reserved again after an earlier reservation was settled or released. A reservation that is
 * still inside its lease means another worker holds the item.
 */
async function reserveSpend(options = {}) {
  const now = options.now || new Date();
  if (!options.contentId || !options.platformContentId) {
    return { ok: false, code: 'content_identity_required', reservationToken: null };
  }
  const platformContentId = String(options.platformContentId);
  const units = toUnits(options.estimateUsd != null ? options.estimateUsd : defaultEstimateUsd());
  const reservationToken = randomUUID().replace(/-/g, '');
  const lease = new Date(now.getTime() + LEASE_MS);
  const audit = { action: 'reserved', at: now, note: String(options.note || 'Reserved before multimedia processing.').slice(0, 200) };
  try {
    const entry = await UgcClassificationSpendEntry.create({
      policyCode: POLICY_CODE,
      contentId: options.contentId,
      platformContentId,
      dayKey: dayKeyOf(now),
      monthKey: monthKeyOf(now),
      state: 'reserved',
      phase: 'admitted',
      reservationToken,
      reservedUnits: units,
      leaseExpiresAt: lease,
      audit: [audit],
    });
    return reserved(entry, reservationToken, units);
  } catch (err) {
    if (!isDuplicateKey(err)) throw err;
  }
  const reopened = await UgcClassificationSpendEntry.findOneAndUpdate(
    {
      platformContentId,
      'finalization.pending': { $ne: true },
      $or: [{ state: { $in: ['settled', 'released'] } }, { state: 'reserved', leaseExpiresAt: { $lte: now } }],
    },
    {
      $set: {
        policyCode: POLICY_CODE,
        contentId: options.contentId,
        dayKey: dayKeyOf(now),
        monthKey: monthKeyOf(now),
        state: 'reserved',
        phase: 'admitted',
        reservationToken,
        reservedUnits: units,
        outcomeCode: null,
        releasedAt: null,
        leaseExpiresAt: lease,
        finalization: { pending: false },
      },
      $push: { audit: { $each: [{ ...audit, action: 'reserved_again' }], $slice: -20 } },
    },
    { new: true }
  );
  if (!reopened) return { ok: false, code: 'content_in_progress', reservationToken: null };
  return reserved(reopened, reservationToken, units);
}

function reserved(entry, reservationToken, units) {
  return {
    ok: true,
    code: 'reserved',
    reservationToken,
    entryId: String(entry._id),
    estimatedUsd: fromUnits(units),
    authorization: { code: POLICY_CODE, kind: 'unrestricted', reservationUsd: fromUnits(units) },
  };
}

async function markPaidRisk(options = {}) {
  if (!options.reservationToken) return { ok: false, code: 'reservation_token_required' };
  const now = options.now || new Date();
  const updated = await UgcClassificationSpendEntry.findOneAndUpdate(
    { reservationToken: options.reservationToken, state: 'reserved' },
    { $set: { phase: 'paid_risk', leaseExpiresAt: new Date(now.getTime() + LEASE_MS) } },
    { new: true }
  ).lean();
  return { ok: Boolean(updated), code: updated ? 'paid_risk_marked' : 'reservation_not_held' };
}

/** Releases a reservation when no provider request began (or the caller proves none did). */
async function releaseSpend(options = {}) {
  if (!options.reservationToken) return { ok: false, code: 'reservation_token_required' };
  const now = options.now || new Date();
  const claimed = await UgcClassificationSpendEntry.findOneAndUpdate(
    { reservationToken: options.reservationToken, state: 'reserved', ...(options.provenUnpaid === true ? {} : { phase: 'admitted' }) },
    {
      $set: {
        state: 'released',
        releasedAt: now,
        outcomeCode: String(options.reason || 'released_unpaid').slice(0, 80),
        reservationToken: null,
        leaseExpiresAt: null,
        finalization: { pending: false },
      },
      $push: { audit: { $each: [{ action: 'released', at: now, note: String(options.note || 'Released before any provider request.').slice(0, 200) }], $slice: -20 } },
    },
    { new: true }
  ).lean();
  if (!claimed) {
    const held = await UgcClassificationSpendEntry.findOne({ reservationToken: options.reservationToken }).lean();
    if (held && held.state === 'reserved' && held.phase === 'paid_risk') return { ok: false, code: 'paid_risk_cannot_release' };
    return { ok: false, code: 'reservation_not_held' };
  }
  return { ok: true, code: 'reservation_released' };
}

/**
 * Records the outcome of a paid path. The ledger never invents a charge: confirmed and estimated amounts come from
 * the settlement, and an ambiguous outcome keeps the worst-case estimate as unresolved.
 */
async function settleSpend(options = {}) {
  if (!options.reservationToken) return { ok: false, code: 'reservation_token_required' };
  const now = options.now || new Date();
  const entry = await UgcClassificationSpendEntry.findOne({ reservationToken: options.reservationToken, state: 'reserved' }).lean();
  if (!entry) return { ok: false, code: 'reservation_not_held' };
  const settlement = options.settlement || null;
  const confirmed = toUnits(settlement && settlement.confirmedUsd);
  const estimated = settlement ? toUnits(settlement.estimatedUsd) : toUnits(options.spentUsd);
  const explicitUnresolved = toUnits(settlement && settlement.unresolvedExposureUsd);
  const ambiguous = !settlement || explicitUnresolved > 0 || options.ambiguous === true;
  const known = confirmed + estimated;
  const unresolved = ambiguous ? Math.max(explicitUnresolved, entry.reservedUnits - known, 0) : 0;
  const classificationSubmitted = Boolean(settlement && settlement.classification && settlement.classification.submitted);
  const transcriptionSubmitted = Boolean(settlement && settlement.transcription && settlement.transcription.submitted);

  const claimed = await UgcClassificationSpendEntry.findOneAndUpdate(
    { _id: entry._id, state: 'reserved', reservationToken: options.reservationToken },
    {
      $set: {
        state: 'settled',
        settledAt: now,
        reservationToken: null,
        leaseExpiresAt: null,
        dayKey: dayKeyOf(now),
        monthKey: monthKeyOf(now),
        outcomeCode: String(options.outcomeCode || (ambiguous ? 'retained_unresolved' : 'settled')).slice(0, 80),
        finalization: { pending: false, ambiguous },
        'transcription.submitted': transcriptionSubmitted || Boolean(entry.transcription && entry.transcription.submitted),
        'transcription.state': settlement && settlement.transcription ? settlement.transcription.state || null : null,
        'transcription.transcriptState': settlement && settlement.transcription ? settlement.transcription.transcriptState || null : null,
        'classification.submitted': classificationSubmitted || Boolean(entry.classification && entry.classification.submitted),
        'classification.state': settlement && settlement.classification ? settlement.classification.state || null : null,
      },
      // Spend accumulates across reservations of the same item (a retry after a transient failure adds to it).
      $inc: { confirmedUnits: confirmed, estimatedUnits: estimated, unresolvedUnits: unresolved },
      $push: { audit: { $each: [{ action: ambiguous ? 'settled_unresolved' : 'settled', at: now, note: String(options.note || '').slice(0, 200) }], $slice: -20 } },
    },
    { new: true }
  ).lean();
  if (!claimed) return { ok: false, code: 'reservation_not_held' };
  await UgcBudgetDay.updateOne(
    { dayKey: dayKeyOf(now), provider: LEDGER_PROVIDER },
    {
      $inc: {
        settledUsd: fromUnits(confirmed + estimated),
        consumedQuota: classificationSubmitted || transcriptionSubmitted ? 1 : 0,
      },
    },
    { upsert: true }
  ).catch(() => null);
  return {
    ok: true,
    code: ambiguous ? 'settled_unresolved' : 'settled',
    confirmedUsd: fromUnits(confirmed),
    estimatedUsd: fromUnits(estimated),
    unresolvedUsd: fromUnits(unresolved),
  };
}

async function recordCleanup(options = {}) {
  if (!options.entryId && !options.contentId) return { ok: false, code: 'entry_required' };
  const filter = options.entryId ? { _id: options.entryId } : { contentId: options.contentId };
  const state = options.state === 'cleanup_completed' ? 'cleanup_completed' : 'cleanup_failed';
  const result = await UgcClassificationSpendEntry.updateOne(filter, {
    $set: {
      'cleanup.state': state,
      'cleanup.remainingEntries': Number.isFinite(Number(options.remainingEntries)) ? Number(options.remainingEntries) : null,
      'cleanup.recordedAt': options.now || new Date(),
    },
  });
  return { ok: result.matchedCount > 0 };
}

/**
 * Informational totals from the ledger. Used by the dashboard and never by an admission decision.
 */
async function readSpendSummary(options = {}) {
  const now = options.now || new Date();
  const dayKey = dayKeyOf(now);
  const monthKey = monthKeyOf(now);
  const totals = async (match) => {
    const rows = await UgcClassificationSpendEntry.aggregate([
      { $match: { state: { $in: ['settled', 'reserved'] }, ...match } },
      {
        $group: {
          _id: null,
          confirmed: { $sum: '$confirmedUnits' },
          estimated: { $sum: '$estimatedUnits' },
          unresolved: { $sum: '$unresolvedUnits' },
          items: { $sum: 1 },
          classifications: { $sum: { $cond: ['$classification.submitted', 1, 0] } },
          transcriptions: { $sum: { $cond: ['$transcription.submitted', 1, 0] } },
        },
      },
    ]);
    const row = rows[0] || {};
    return {
      confirmedUsd: fromUnits(row.confirmed),
      estimatedUsd: fromUnits(row.estimated),
      unresolvedUsd: fromUnits(row.unresolved),
      totalUsd: fromUnits((row.confirmed || 0) + (row.estimated || 0)),
      items: row.items || 0,
      classificationRequests: row.classifications || 0,
      transcriptionRequests: row.transcriptions || 0,
    };
  };
  const [today, month, all] = await Promise.all([totals({ dayKey }), totals({ monthKey }), totals({})]);
  const costPerContent = all.items > 0 ? Number((all.totalUsd / all.items).toFixed(6)) : null;
  return { dayKey, monthKey, today, month, allTime: all, costPerContentUsd: costPerContent };
}

module.exports = {
  LEDGER_PROVIDER,
  POLICY_CODE,
  defaultEstimateUsd,
  reserveSpend,
  markPaidRisk,
  releaseSpend,
  settleSpend,
  recordCleanup,
  readSpendSummary,
  toUnits,
  fromUnits,
};
