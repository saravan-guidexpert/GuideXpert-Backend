'use strict';

const { applyChargeRevision } = require('./chargeRevision');

const HISTORICAL_EXECUTION_IDS = new Set([
  '6b0d9c7f6485dc04190f76d1',
  '6b0d9c7f6485dc04190f76d5',
]);

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function classifyProviderCharge(input = {}) {
  const provisionalUsd = finite(input.pollUsageUsd);
  const finalizedUsd = input.runStatus === 'SUCCEEDED' ? finite(input.finalUsageUsd) : null;
  return {
    provisionalUsd,
    finalizedUsd,
    unknown: provisionalUsd == null && finalizedUsd == null,
    accountUsageUsd: finite(input.accountUsageUsd),
    actorChargeUsd: finalizedUsd,
  };
}

async function settleFinalCharge(input = {}) {
  const classified = classifyProviderCharge(input);
  if (HISTORICAL_EXECUTION_IDS.has(String(input.executionId))) {
    return { ok: false, code: 'historical_charge_preserved', submissions: 0, classified };
  }
  if (classified.finalizedUsd == null) {
    return { ok: false, code: classified.unknown ? 'charge_unknown' : 'charge_not_finalized', submissions: 0, classified };
  }
  if (!Number.isFinite(input.previousActualUsd)) {
    return { ok: false, code: 'charge_unknown', submissions: 0, classified };
  }
  if (input.previousActualUsd === classified.finalizedUsd) {
    return { ok: true, already: true, submissions: 0, classified };
  }
  const revised = await applyChargeRevision({
    revisionKey: input.revisionKey,
    executionId: input.executionId,
    provider: input.provider,
    dayKey: input.dayKey,
    previousActualUsd: input.previousActualUsd,
    revisedActualUsd: classified.finalizedUsd,
    maxApprovedUsd: input.maxApprovedUsd,
  });
  return { ...revised, submissions: 0, classified };
}

module.exports = {
  HISTORICAL_EXECUTION_IDS,
  classifyProviderCharge,
  settleFinalCharge,
};
