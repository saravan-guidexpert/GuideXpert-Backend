'use strict';

/**
 * Read-only inventory of collected content by classification state. No writes, no provider call.
 */
const { run } = require('./_ugcScriptBoot');

run(async () => {
  const { buildHistoricalInventory } = require('../services/ugc/classification/historicalInventory');
  const inventory = await buildHistoricalInventory();
  console.log(JSON.stringify(inventory, null, 2));
});
