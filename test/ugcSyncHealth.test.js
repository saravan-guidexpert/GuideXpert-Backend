'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readSyncHealth } = require('../services/ugc/automation/syncHealth');

// 24 December, 17:00 IST: the 16:00 window is due, and 06:00 the one before it.
const NOW = new Date('2026-12-24T11:30:00.000Z');
const AFTERNOON = '2026-12-24T10:30:21.000Z';
const MORNING = '2026-12-24T00:30:21.000Z';
const OLD = '2026-12-08T01:00:28.000Z';
const row = (fields = {}) => ({ enabled: true, paused: false, consecutiveFailures: 0, lastAttemptedAt: AFTERNOON, lastSucceededAt: AFTERNOON, ...fields });
const read = (input = {}) => readSyncHealth({
  now: NOW,
  decision: { ok: true },
  environment: { schedulerEnabled: true, dispatcherEnabled: true },
  accounts: [row(), row()],
  activeSince: null,
  ...input,
});

test('repeated failures are reported as failing, even while a run is in progress', () => {
  const accounts = [row({ consecutiveFailures: 32, lastSucceededAt: OLD }), row()];
  assert.equal(read({ accounts }).state, 'failed');
  const running = read({ accounts, activeSince: AFTERNOON.replace('10:30', '11:25') });
  assert.equal(running.state, 'failed');
  assert.equal(running.failingAccounts, 1);
});

test('each other state is distinguished', () => {
  assert.equal(read().state, 'successful');
  assert.equal(read({ activeSince: '2026-12-24T11:25:00.000Z' }).state, 'running');
  assert.equal(read({ accounts: [row({ lastAttemptedAt: null, lastSucceededAt: null })] }).state, 'scheduled');
  assert.equal(read({ activeSince: '2026-12-24T09:00:00.000Z' }).state, 'stalled');
  assert.equal(read({ accounts: [row({ lastAttemptedAt: MORNING, lastSucceededAt: MORNING })] }).state, 'stalled');
  assert.equal(read({ accounts: [row({ lastSucceededAt: OLD })] }).state, 'stalled');
});

test('switched off, not running on the server, or nothing to sync is disabled', () => {
  assert.equal(read({ decision: { ok: false, code: 'automation_paused' } }).state, 'disabled');
  assert.equal(read({ environment: { schedulerEnabled: true, dispatcherEnabled: false } }).state, 'disabled');
  assert.equal(read({ accounts: [row({ paused: true })] }).state, 'disabled');
});

test('accounts switched off do not make the status fail', () => {
  assert.equal(read({ accounts: [row(), row({ enabled: false, consecutiveFailures: 9 })] }).state, 'successful');
});

test('YouTube live synchronization is reported from the settings that actually run it', () => {
  const { publicPolicy, resolveCapabilities } = require('../services/ugc/policy/capabilities');
  const env = { UGC_YOUTUBE_PUBLIC_COLLECTION_ENABLED: 'true', UGC_YOUTUBE_PROJECT_QUOTA_VERIFIED: 'true', UGC_DISPATCHER_ENABLED: 'true', YOUTUBE_API_KEY: 'test' };
  const label = (input) => publicPolicy(resolveCapabilities({}), input).liveSynchronization;
  assert.equal(label(env), 'enabled');
  assert.equal(label({ ...env, UGC_DISPATCHER_ENABLED: 'false' }), 'disabled');
  assert.equal(label({}), 'disabled');
});
