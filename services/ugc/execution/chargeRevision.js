'use strict';

const UgcBudgetDay = require('../../../models/UgcBudgetDay');
const UgcProviderExecution = require('../../../models/UgcProviderExecution');
const UgcChargeRevision = require('../../../models/UgcChargeRevision');
const { isMongoDuplicateKeyError } = require('../../../utils/mongoDuplicateKey');

function failure(code, message) {
  return { ok: false, code, message };
}

async function intentFor(input) {
  try {
    return await UgcChargeRevision.create({
      revisionKey: input.revisionKey,
      executionId: input.executionId,
      provider: input.provider,
      dayKey: input.dayKey,
      previousActualUsd: input.previousActualUsd,
      revisedActualUsd: input.revisedActualUsd,
      maxApprovedUsd: input.maxApprovedUsd,
      status: 'pending',
    });
  } catch (err) {
    if (!isMongoDuplicateKeyError(err)) throw err;
    return UgcChargeRevision.findOne({ revisionKey: input.revisionKey });
  }
}

async function applyChargeRevision(input, options = {}) {
  if (!input || typeof input.revisionKey !== 'string' || input.revisionKey === '') {
    return failure('invalid_revision', 'A charge revision key is required.');
  }
  if (!Number.isFinite(input.previousActualUsd) || !Number.isFinite(input.revisedActualUsd)) {
    return failure('charge_mismatch', 'The original and revised amounts must be finite numbers.');
  }
  if (input.revisedActualUsd + 1e-9 < input.previousActualUsd) {
    return failure('charge_decreased', 'A revision cannot reduce a settled charge.');
  }
  const intent = await intentFor(input);
  if (!intent) return failure('invalid_revision', 'The charge revision could not be recorded.');
  if (String(intent.executionId) !== String(input.executionId) || intent.previousActualUsd !== input.previousActualUsd || intent.revisedActualUsd !== input.revisedActualUsd) {
    return failure('revision_conflict', 'That revision key belongs to a different charge.');
  }
  if (intent.status === 'completed') return { ok: true, already: true, revision: intent.toObject ? intent.toObject() : intent };

  const execution = await UgcProviderExecution.findOneAndUpdate(
    {
      _id: input.executionId,
      chargeState: 'known',
      budgetStatus: 'settled',
      actualUsd: input.previousActualUsd,
      maxApprovedUsd: input.maxApprovedUsd,
    },
    { $set: { actualUsd: input.revisedActualUsd } },
    { new: true }
  ).lean();
  const current = execution || await UgcProviderExecution.findById(input.executionId).lean();
  if (!current || current.actualUsd !== input.revisedActualUsd) {
    return failure('charge_mismatch', 'The execution charge does not match this revision.');
  }
  if (intent.status === 'pending') {
    await UgcChargeRevision.updateOne({ _id: intent._id, status: 'pending' }, { $set: { status: 'execution_applied' } });
  }
  if (options.interruptAfter === 'execution') {
    throw Object.assign(new Error('Charge revision stopped after the execution update.'), { code: 'interrupted', step: 'execution' });
  }
  const delta = input.revisedActualUsd - input.previousActualUsd;
  const overCap = input.revisedActualUsd - input.maxApprovedUsd > 1e-9;
  const day = await UgcBudgetDay.findOneAndUpdate(
    {
      dayKey: input.dayKey,
      provider: input.provider,
      executionIds: input.executionId,
      settledExecutionIds: input.executionId,
      appliedRevisionIds: { $ne: intent._id },
    },
    {
      $inc: { settledUsd: delta },
      $addToSet: { appliedRevisionIds: intent._id },
      ...(overCap ? { $set: { spendingRestricted: true } } : {}),
    },
    { new: true }
  ).lean();
  if (!day) {
    const existing = await UgcBudgetDay.findOne({ dayKey: input.dayKey, provider: input.provider, appliedRevisionIds: intent._id }).lean();
    if (!existing) return failure('budget_missing', 'The budget day for this revision does not exist.');
  }
  const completed = await UgcChargeRevision.findOneAndUpdate(
    { _id: intent._id, status: { $in: ['pending', 'execution_applied'] } },
    { $set: { status: 'completed' } },
    { new: true }
  ).lean();
  return { ok: true, already: false, restricted: overCap, revision: completed || intent };
}

module.exports = { applyChargeRevision };
