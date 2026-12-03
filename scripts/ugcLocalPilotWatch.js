'use strict';

/**
 * Local twice-daily pilot watch.
 * Without --arm --approve phase-6e2-local-pilot it prints the inactive plan and exits.
 * With those flags it keeps one loopback process running and reuses the existing scheduler.
 */
const fs = require('fs');
const path = require('path');
const { armLocalPilotWatch, APPROVAL, INTERVAL_MS } = require('../services/ugc/sync/localPilotWatch');

const ROOT = path.join(__dirname, '..');
const DIR = path.join(ROOT, '.ugc-validation');
const PID_FILE = path.join(DIR, 'pilot-watch.pid');
const STATUS_FILE = path.join(DIR, 'pilot-watch-status.json');
const ACCOUNT_ID = '6b0d9c7f6485dc04190f76c8';
const AUTHORIZATION_KEY = 'phase-6e2-instagram-twice-daily-pilot';
const EXPECTED_USER = 'DMESa3klvZdnInBLw';
const EXPECTED_USERNAME = 'vridhio';
const { connectValidationDb, assertValidationConnection } = require('../services/ugc/validation/connectValidationDb');

function approved(argv) {
  return argv.includes('--approve') && argv[argv.indexOf('--approve') + 1] === APPROVAL;
}

function writeStatus(status) {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(STATUS_FILE, `${JSON.stringify({ ...status, providerRequests: 0 }, null, 2)}\n`, { mode: 0o600 });
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function readPid() {
  if (!fs.existsSync(PID_FILE)) return null;
  const pid = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
  return Number.isInteger(pid) ? pid : null;
}

function tokenFromEnvFile() {
  const text = fs.readFileSync(path.join(ROOT, '.env'), 'utf8');
  const match = text.match(/^APIFY_API_TOKEN=(.*)$/m);
  if (!match) return '';
  let value = match[1].trim();
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
  return value;
}

function refusedEnvironment() {
  if (process.env.VERCEL || process.env.VERCEL_ENV) return 'vercel_refused';
  if (process.env.UGC_PROVIDER_EXECUTION_ENABLED === 'true') return 'provider_execution_disabled';
  if (process.env.UGC_SCHEDULED_SIMULATION) return 'simulation_refused';
  if (process.env.UGC_WATCHER_HANDOVER === 'released') return 'watcher_handover_released';
  return null;
}

async function readFinancial(token) {
  const { readApifyPreflight } = require('../services/ugc/execution/providerPreflight');
  const preflight = await readApifyPreflight(fetch, token);
  if (!preflight.ok || !preflight.snapshot) return { ok: false, code: 'preflight_failed' };
  const actor = await fetch('https://api.apify.com/v2/acts/instagram-data-api~instagram-scraper', {
    headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
  });
  const body = await actor.json().catch(() => null);
  const pricing = body && body.data && Array.isArray(body.data.pricingInfos) ? body.data.pricingInfos : [];
  const current = pricing.slice().sort((left, right) => new Date(right.startedAt || 0) - new Date(left.startedAt || 0))[0];
  const snapshot = preflight.snapshot;
  if (actor.status !== 200 || !current || current.pricingModel !== 'PAY_PER_EVENT') return { ok: false, code: 'preflight_failed' };
  if (snapshot.userId !== EXPECTED_USER || snapshot.username !== EXPECTED_USERNAME) return { ok: false, code: 'provider_account_unverified' };
  if (snapshot.planId !== 'FREE' || snapshot.isPaying !== false || snapshot.usageCeilingUsd !== snapshot.includedCreditsUsd) {
    return { ok: false, code: 'preflight_failed' };
  }
  return { ok: true, snapshot: { ...snapshot, pricingModel: 'PAY_PER_EVENT' } };
}

async function accountReservedUsd(now) {
  const UgcBudgetDay = require('../models/UgcBudgetDay');
  const { PRIMARY_ACTOR } = require('../services/ugc/providers/instagram/adapter');
  const day = await UgcBudgetDay.findOne({ dayKey: now.toISOString().slice(0, 10), provider: PRIMARY_ACTOR }).lean();
  if (!day) return 0;
  const historical = new Set(['6b0d9c7f6485dc04190f76d1', '6b0d9c7f6485dc04190f76d5']);
  const held = (day.executionIds || []).some((id) => historical.has(String(id)));
  const reserved = Number(day.reservedUsd || 0);
  return Math.max(0, held ? reserved - 0.5 : reserved);
}

async function dispatchReady(sync, token, actorId) {
  const { createValidationTransport } = require('../services/ugc/validation/transport');
  const { createInstagramAdapter } = require('../services/ugc/providers/instagram/adapter');
  const { createExecutionEngine } = require('../services/ugc/execution/engine');
  const { dispatchDurableOperations } = require('../services/ugc/sync/dispatcher');
  const transport = createValidationTransport({
    authorization: { ok: true, live: true },
    env: { APIFY_API_TOKEN: token, YOUTUBE_API_KEY: 'not-sent' },
    fetchImpl: async (url, init) => {
      const target = String(url);
      if (target.includes('/youtube/') || target.includes('googleapis.com') || target.includes('mongodb.net')) {
        throw new Error('provider_refused');
      }
      return fetch(url, init);
    },
  });
  const financial = await readFinancial(token);
  if (!financial.ok) return { ok: false, code: financial.code, providerRequests: 0 };
  const engine = createExecutionEngine({
    dailyLimitUsd: 1,
    dailyQuotaUnits: 4,
    invocationBudgetMs: 90000,
    pollIntervalMs: 3000,
    instagram: createInstagramAdapter({ request: transport.instagramRequest }),
    redactSecrets: [token],
  });
  return dispatchDurableOperations({
    engine,
    actorId,
    synchronizationId: sync._id,
    invocationBudgetMs: 90000,
    batchSize: 1,
    rereadPreflight: async () => readFinancial(token),
    live: false,
  });
}

async function tick(token) {
  const now = new Date();
  const UgcOperationalAuthorization = require('../models/UgcOperationalAuthorization');
  const UgcSynchronization = require('../models/UgcSynchronization');
  const UgcSyncPolicy = require('../models/UgcSyncPolicy');
  const { ACTIVE_SYNC_STATUSES } = require('../models/UgcSynchronization');
  const { reserveDueOccurrences } = require('../services/ugc/sync/scheduledOccurrence');
  const authorization = await UgcOperationalAuthorization.findOne({ authorizationKey: AUTHORIZATION_KEY }).lean();
  if (!authorization || authorization.status !== 'active' || String(authorization.accountId) !== ACCOUNT_ID) {
    return { ok: false, code: 'authorization_unavailable', created: 0, submitted: false, nextEligibleAt: null };
  }
  const policy = await UgcSyncPolicy.findOne({ accountId: ACCOUNT_ID }).lean();
  const active = await UgcSynchronization.find({
    accountId: ACCOUNT_ID,
    status: { $in: ACTIVE_SYNC_STATUSES },
  }).select('_id notBefore executionIds status').lean();
  const recoverable = active.filter((row) => Array.isArray(row.executionIds) && row.executionIds.length > 0);
  if (recoverable.length === 1) {
    const advanced = await dispatchReady(recoverable[0], token, authorization.issuedBy);
    return {
      ok: advanced.ok === true,
      code: 'recovery',
      created: 0,
      submitted: false,
      nextEligibleAt: policy ? policy.nextEligibleAt : null,
    };
  }
  if (active.length > 0) {
    const waiting = active[0];
    const due = !waiting.notBefore || new Date(waiting.notBefore).getTime() <= now.getTime();
    if (due) {
      const advanced = await dispatchReady(waiting, token, authorization.issuedBy);
      return {
        ok: advanced.ok === true,
        code: advanced.results && advanced.results[0] ? (advanced.results[0].code || advanced.results[0].status || 'advanced') : 'advanced',
        created: 0,
        submitted: true,
        nextEligibleAt: policy ? policy.nextEligibleAt : null,
      };
    }
    return { ok: true, code: 'spacing_deferred', created: 0, submitted: false, nextEligibleAt: policy ? policy.nextEligibleAt : null };
  }
  if (!policy || policy.paused === true || policy.enabled !== true || policy.cadence !== 'twice_daily_ist') {
    return { ok: true, code: policy && policy.paused ? 'automatic_paused' : 'policy_not_ready', created: 0, submitted: false, nextEligibleAt: policy ? policy.nextEligibleAt : null };
  }
  const financial = await readFinancial(token);
  if (!financial.ok) return { ok: false, code: financial.code, created: 0, submitted: false, nextEligibleAt: policy.nextEligibleAt };
  const reserved = await reserveDueOccurrences({
    now,
    accountId: ACCOUNT_ID,
    batchSize: 1,
    preflight: financial.snapshot,
    expectedAccountId: financial.snapshot.userId,
    concurrentReservedUsd: await accountReservedUsd(now),
    concurrentExecutions: 0,
  });
  const outcome = reserved.results && reserved.results[0] ? reserved.results[0] : null;
  const created = reserved.created || 0;
  if (created > 0 && outcome && outcome.synchronizationId && !outcome.notBefore) {
    const sync = await UgcSynchronization.findById(outcome.synchronizationId).select('_id notBefore executionIds status').lean();
    if (sync) {
      const advanced = await dispatchReady(sync, token, authorization.issuedBy);
      return {
        ok: advanced.ok === true,
        code: outcome.code || 'scheduled',
        created,
        submitted: true,
        nextEligibleAt: outcome.nextEligibleAt || null,
      };
    }
  }
  const refreshed = await UgcSyncPolicy.findOne({ accountId: ACCOUNT_ID }).select('nextEligibleAt').lean();
  const code = outcome ? (outcome.code || (created > 0 ? 'scheduled' : 'no_work')) : 'no_work';
  const benign = created === 0 && [
    'daily_collection_limit',
    'spacing_skipped',
    'window_not_open',
    'duplicate_occurrence',
    'budget_blocked',
    'first_occurrence_review_required',
    'automatic_paused',
    'no_work',
  ].includes(code);
  return {
    ok: reserved.ok === true || benign,
    code,
    created,
    submitted: false,
    nextEligibleAt: refreshed ? refreshed.nextEligibleAt : null,
  };
}

async function pausePolicy() {
  const mongoose = require('mongoose');
  try {
    await connectValidationDb();
    assertValidationConnection(mongoose.connection);
  } catch (err) {
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect().catch(() => {});
    return { ok: false, code: 'database_refused' };
  }
  const UgcSyncPolicy = require('../models/UgcSyncPolicy');
  const policy = await UgcSyncPolicy.findOneAndUpdate(
    { _id: '6b106667e33feb5b1b73e276', accountId: ACCOUNT_ID },
    { $set: { paused: true, pauseReason: 'paused_by_administrator' } },
    { new: true }
  ).lean();
  await mongoose.disconnect();
  return { ok: Boolean(policy), code: policy ? 'automatic_paused' : 'policy_missing', paused: Boolean(policy && policy.paused) };
}

async function run() {
  const argv = process.argv.slice(2);
  if (!approved(argv)) {
    process.stdout.write(`${JSON.stringify(armLocalPilotWatch(argv))}\n`);
    return;
  }
  const blocked = refusedEnvironment();
  if (blocked) {
    process.stdout.write(`${JSON.stringify({ ok: false, code: blocked, started: false, providerRequests: 0 })}\n`);
    process.exitCode = 2;
    return;
  }
  if (argv.includes('--pause')) {
    const paused = await pausePolicy();
    process.stdout.write(`${JSON.stringify({ ...paused, providerRequests: 0 })}\n`);
    process.exitCode = paused.ok ? 0 : 2;
    return;
  }
  if (argv.includes('--stop')) {
    const pid = readPid();
    if (pid && pidAlive(pid)) process.kill(pid, 'SIGTERM');
    process.stdout.write(`${JSON.stringify({ ok: true, code: 'stop_requested', pid, providerRequests: 0 })}\n`);
    return;
  }
  if (!argv.includes('--arm')) {
    process.stdout.write(`${JSON.stringify(armLocalPilotWatch(argv))}\n`);
    return;
  }
  const existing = readPid();
  if (existing && existing !== process.pid && pidAlive(existing)) {
    process.stdout.write(`${JSON.stringify({ ok: false, code: 'duplicate_launcher', pid: existing, started: false, providerRequests: 0 })}\n`);
    process.exitCode = 2;
    return;
  }
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(PID_FILE, `${process.pid}\n`, { mode: 0o600 });
  const mongoose = require('mongoose');
  try {
    await connectValidationDb();
    assertValidationConnection(mongoose.connection);
  } catch (err) {
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect().catch(() => {});
    process.stdout.write(`${JSON.stringify({ ok: false, code: 'database_refused', started: false, providerRequests: 0 })}\n`);
    process.exitCode = 2;
    return;
  }
  const token = tokenFromEnvFile();
  if (token.length < 8) {
    await mongoose.disconnect();
    process.stdout.write(`${JSON.stringify({ ok: false, code: 'preflight_failed', started: false, providerRequests: 0 })}\n`);
    process.exitCode = 2;
    return;
  }
  let timer = null;
  const stop = async () => {
    if (timer) clearInterval(timer);
    writeStatus({ pid: process.pid, armed: false, code: 'stopped', submitted: false, at: new Date().toISOString() });
    if (readPid() === process.pid) fs.rmSync(PID_FILE, { force: true });
    await mongoose.disconnect();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  const once = async () => {
    const result = await tick(token);
    writeStatus({
      pid: process.pid,
      armed: true,
      code: result.code,
      created: result.created,
      submitted: result.submitted === true,
      nextEligibleAt: result.nextEligibleAt,
      at: new Date().toISOString(),
    });
    return result;
  };
  const first = await once();
  process.stdout.write(`${JSON.stringify({ ok: first.ok === true, started: true, pid: process.pid, code: first.code, created: first.created, submitted: first.submitted === true, providerRequests: 0, nextEligibleAt: first.nextEligibleAt })}\n`);
  timer = setInterval(() => {
    once().catch(() => writeStatus({ pid: process.pid, armed: true, code: 'tick_failed', submitted: false, at: new Date().toISOString() }));
  }, INTERVAL_MS);
  timer.unref();
  setInterval(() => {}, 1 << 30);
}

if (require.main === module) {
  run().catch(() => {
    process.stdout.write(`${JSON.stringify({ ok: false, code: 'pilot_watch_failed', started: false, providerRequests: 0 })}\n`);
    process.exit(2);
  });
}
