'use strict';

const UgcBudgetDay = require('../../../models/UgcBudgetDay');
const UgcProviderExecution = require('../../../models/UgcProviderExecution');
const { isMongoDuplicateKeyError } = require('../../../utils/mongoDuplicateKey');

function dayKeyFrom(date) {
  return new Date(date).toISOString().slice(0, 10);
}

async function findExistingReservation(provider, executionId, session = null) {
  return UgcBudgetDay.findOne({ provider, executionIds: executionId }).sort({ dayKey: 1 }).session(session).lean();
}

/**
 * Record-only reservation. It writes the estimated amount to the daily ledger so expenditure stays visible
 * (reserved, then settled or unsettled), and it never refuses work because of a dollar or quota ceiling.
 * Existing day rows may still carry old limit fields. They are ignored and left as history.
 * The signature keeps the old policy argument so callers do not change; its limits are not read.
 */
async function reserveExecution({ dayKey, provider, executionId, usd, quota, session = null }) {
  const amount = Number.isFinite(usd) && usd > 0 ? usd : 0;
  const units = Number.isFinite(quota) && quota > 0 ? quota : 0;
  const existing = await UgcBudgetDay.findOne({ dayKey, provider, executionIds: executionId }).session(session).lean();
  if (existing) return { ok: true, already: true, day: existing };
  const filter = { dayKey, provider, executionIds: { $ne: executionId } };
  const update = {
    $inc: { reservedUsd: amount, reservedQuota: units },
    $addToSet: { executionIds: executionId },
  };
  if (session) {
    const day = await UgcBudgetDay.findOneAndUpdate(filter, update, { new: true, session });
    if (day) return { ok: true, day };
  }
  try {
    const day = await UgcBudgetDay.findOneAndUpdate(filter, update, { new: true, upsert: true, setDefaultsOnInsert: true, session });
    return { ok: true, day };
  } catch (err) {
    if (session || !isMongoDuplicateKeyError(err)) throw err;
  }
  // The day row exists (a concurrent reservation created it, or this execution is already on it).
  const raced = await UgcBudgetDay.findOneAndUpdate(filter, update, { new: true });
  if (raced) return { ok: true, day: raced };
  const afterRace = await UgcBudgetDay.findOne({ dayKey, provider, executionIds: executionId }).session(session).lean();
  if (afterRace) return { ok: true, already: true, day: afterRace };
  return { ok: false, code: 'budget_ledger_unavailable' };
}

async function accountQuota(input, attempt = 0) {
  const { dayKey, provider, executionId, knownUnits } = input;
  const id = String(executionId);
  const day = await UgcBudgetDay.findOne({ dayKey, provider, executionIds: executionId });
  if (!day) return { ok: false, code: 'budget_missing' };
  const already = Number(day.quotaAccounted.get(id) || 0);
  if (knownUnits < already) return { ok: false, code: 'quota_conflict' };
  const delta = knownUnits - already;
  if (delta === 0) return { ok: true, day, delta: 0 };
  const release = Math.min(delta, day.reservedQuota);
  const missingOrSame = already === 0
    ? { $or: [{ [`quotaAccounted.${id}`]: { $exists: false } }, { [`quotaAccounted.${id}`]: 0 }] }
    : { [`quotaAccounted.${id}`]: already };
  const updated = await UgcBudgetDay.findOneAndUpdate(
    { _id: day._id, ...missingOrSame },
    {
      $set: { [`quotaAccounted.${id}`]: knownUnits },
      $inc: { reservedQuota: -release, consumedQuota: delta },
    },
    { new: true }
  );
  if (updated) return { ok: true, day: updated, delta };
  if (attempt >= 2) return { ok: false, code: 'quota_conflict' };
  return accountQuota(input, attempt + 1);
}

async function closeUnsubmittedReservation(execution, session) {
  const provider = execution.ledgerProvider || execution.provider;
  const day = await findExistingReservation(provider, execution._id, session);
  if (!day) return;
  await UgcBudgetDay.updateOne(
    { _id: day._id, settledExecutionIds: { $ne: execution._id } },
    {
      $inc: {
        reservedUsd: -(execution.reservedUsd || execution.maxApprovedUsd || 0),
        reservedQuota: -(execution.reservedQuotaUnits || execution.estimatedQuotaUnits || 0),
      },
      $addToSet: { settledExecutionIds: execution._id },
    },
    { session },
  );
}

async function settleKnownCharge({ dayKey, provider, executionId, reservedUsd, actualUsd }) {
  const updated = await UgcBudgetDay.findOneAndUpdate(
    {
      dayKey,
      provider,
      executionIds: executionId,
      settledExecutionIds: { $ne: executionId },
    },
    {
      $inc: { reservedUsd: -reservedUsd, settledUsd: actualUsd },
      $addToSet: { settledExecutionIds: executionId },
    },
    { new: true }
  );
  if (updated) return { ok: true, day: updated };
  const existing = await UgcBudgetDay.findOne({ dayKey, provider, settledExecutionIds: executionId }).lean();
  if (existing) return { ok: false, code: 'already_settled', day: existing };
  return { ok: false, code: 'budget_missing' };
}

async function restrictForOverCap({ dayKey, provider, executionId, reservedUsd, actualUsd }) {
  const updated = await UgcBudgetDay.findOneAndUpdate(
    {
      dayKey,
      provider,
      executionIds: executionId,
      settledExecutionIds: { $ne: executionId },
    },
    {
      $inc: { reservedUsd: -reservedUsd, settledUsd: actualUsd },
      $addToSet: { settledExecutionIds: executionId },
      $set: { spendingRestricted: true },
    },
    { new: true }
  );
  if (updated) return { ok: true, restricted: true, day: updated };
  const existing = await UgcBudgetDay.findOne({ dayKey, provider, settledExecutionIds: executionId }).lean();
  if (!existing) return { ok: false, code: 'budget_missing' };
  if (!existing.spendingRestricted) {
    await UgcBudgetDay.updateOne({ _id: existing._id }, { $set: { spendingRestricted: true } });
  }
  return { ok: true, restricted: true, code: 'already_settled', day: existing };
}

async function markChargeUnsettled({ dayKey, provider, executionId }) {
  const updated = await UgcBudgetDay.findOneAndUpdate(
    {
      dayKey,
      provider,
      executionIds: executionId,
      settledExecutionIds: { $ne: executionId },
      unsettledExecutionIds: { $ne: executionId },
    },
    { $addToSet: { unsettledExecutionIds: executionId } },
    { new: true }
  );
  if (updated) return { ok: true, day: updated };
  const existing = await UgcBudgetDay.findOne({
    dayKey,
    provider,
    $or: [{ unsettledExecutionIds: executionId }, { settledExecutionIds: executionId }],
  }).lean();
  if (existing) return { ok: true, already: true, day: existing };
  return { ok: false, code: 'budget_missing' };
}

async function reviseSettledCharge(input) {
  if (!input || input.allowLegacy !== true) {
    return {
      ok: false,
      code: 'legacy_charge_revision',
      message: 'Use applyChargeRevision. This legacy path can revise an execution before the ledger and is closed to new callers.',
    };
  }
  const { dayKey, provider, executionId, previousActualUsd, revisedActualUsd, maxApprovedUsd } = input;
  if (!Number.isFinite(previousActualUsd) || !Number.isFinite(revisedActualUsd)) return { ok: false, code: 'charge_mismatch' };
  if (revisedActualUsd + 1e-9 < previousActualUsd) return { ok: false, code: 'charge_decreased' };
  if (revisedActualUsd - maxApprovedUsd > 1e-9) return { ok: false, code: 'budget_restriction' };
  const delta = revisedActualUsd - previousActualUsd;
  const execution = await UgcProviderExecution.findOneAndUpdate(
    {
      _id: executionId,
      chargeState: 'known',
      budgetStatus: 'settled',
      actualUsd: previousActualUsd,
      maxApprovedUsd,
    },
    { $set: { actualUsd: revisedActualUsd } },
    { new: true }
  );
  if (!execution) return { ok: false, code: 'charge_mismatch' };
  if (delta === 0) return { ok: true, already: true, execution };
  const day = await UgcBudgetDay.findOneAndUpdate(
    {
      dayKey,
      provider,
      executionIds: executionId,
      settledExecutionIds: executionId,
    },
    { $inc: { settledUsd: delta } },
    { new: true }
  );
  if (!day) return { ok: false, code: 'budget_missing', execution };
  return { ok: true, execution, day };
}

async function readDay(dayKey, provider) {
  return UgcBudgetDay.findOne({ dayKey, provider }).lean();
}

async function recordCombinedExposure({ dayKey, provider, priorLimitUsd, combinedLimitUsd, unsettledExecutionIds }) {
  const ids = unsettledExecutionIds;
  const updated = await UgcBudgetDay.findOneAndUpdate(
    {
      dayKey,
      provider,
      limitUsd: priorLimitUsd,
      settledUsd: 0,
      spendingRestricted: { $ne: true },
      unsettledExecutionIds: { $all: ids },
      $expr: { $eq: [{ $size: '$unsettledExecutionIds' }, ids.length] },
    },
    { $set: { limitUsd: combinedLimitUsd } },
    { new: true }
  );
  if (updated) return { ok: true, day: updated };
  const existing = await UgcBudgetDay.findOne({
    dayKey,
    provider,
    limitUsd: combinedLimitUsd,
    settledUsd: 0,
    spendingRestricted: { $ne: true },
  }).lean();
  if (existing) return { ok: true, already: true, day: existing };
  return { ok: false, code: 'budget_mismatch' };
}

module.exports = {
  dayKeyFrom,
  findExistingReservation,
  reserveExecution,
  accountQuota,
  settleKnownCharge,
  closeUnsubmittedReservation,
  restrictForOverCap,
  markChargeUnsettled,
  readDay,
  recordCombinedExposure,
  reviseSettledCharge,
};
