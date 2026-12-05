'use strict';

const { assertBudgetPolicy } = require('../execution/policy');
const { assertOffline } = require('./policy');
const { runSynchronization } = require('./run');

async function requestManualRefresh(input = {}) {
  assertOffline(input);
  if (input.budget) assertBudgetPolicy(input.budget);
  if (!input.actorId) return { ok: false, code: 'unauthorized', message: 'A manual refresh requires an authorized actor.' };
  return runSynchronization({ ...input, intent: 'manual' });
}

module.exports = { requestManualRefresh };
