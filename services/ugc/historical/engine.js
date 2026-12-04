'use strict';

const { createLiveExecutionEngine } = require('../execution/live');
const { MAX_AUTHORIZED_USD } = require('./constants');

/**
 * The execution engine the dispatcher uses for historical batches. It is the same durable engine and the same
 * provider adapter as the scheduled one, but its daily ledger row belongs to the historical collection, so a
 * batch can neither draw on nor consume the scheduled-synchronization allowance.
 */
function createHistoricalExecutionEngine(env = process.env) {
  const configured = Number(env.UGC_HISTORICAL_DAILY_LIMIT_USD);
  const dailyLimitUsd = Number.isFinite(configured) && configured > 0 ? Math.min(configured, MAX_AUTHORIZED_USD) : MAX_AUTHORIZED_USD;
  return createLiveExecutionEngine(env, { dailyLimitUsd });
}

module.exports = { createHistoricalExecutionEngine };
