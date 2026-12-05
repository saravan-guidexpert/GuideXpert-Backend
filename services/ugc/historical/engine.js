'use strict';

const { createLiveExecutionEngine } = require('../execution/live');

/**
 * The execution engine the dispatcher uses for historical batches. It is the same durable engine and the same
 * provider adapter as the scheduled one. Spend is recorded in the ledger and never refused.
 */
function createHistoricalExecutionEngine(env = process.env) {
  return createLiveExecutionEngine(env);
}

module.exports = { createHistoricalExecutionEngine };
