'use strict';

/**
 * Local UGC validation database. Uses the cached MongoMemoryServer binary.
 * Does not load .env, does not connect to Atlas, and does not call a provider.
 *
 *   node scripts/ugcValidationDatabase.js prepare
 *   node scripts/ugcValidationDatabase.js start
 *   node scripts/ugcValidationDatabase.js stop
 *   node scripts/ugcValidationDatabase.js status
 */
const fs = require('fs');
const net = require('net');
const path = require('path');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');
const { isLocalUri } = require('../config/mongooseSafety');
const { ensureUgcCreatorIndexes } = require('./ensureUgcCreatorIndexes');
const { ensureUgcExecutionIndexes } = require('./ensureUgcExecutionIndexes');
const { verifyRequiredIndexes } = require('../services/ugc/validation/indexes');

const HOST = '127.0.0.1';
const PORT = 27018;
const DB_NAME = 'ugc_validation';
const BINARY_VERSION = '7.0.24';
const ROOT = path.join(__dirname, '..', '.ugc-validation');
const DB_PATH = path.join(ROOT, 'db');
const PID_PATH = path.join(ROOT, 'supervisor.pid');
const URI = `mongodb://${HOST}:${PORT}/${DB_NAME}`;

function serverOptions() {
  return {
    binary: { version: BINARY_VERSION },
    instance: {
      ip: HOST,
      port: PORT,
      portGeneration: false,
      dbName: DB_NAME,
      dbPath: DB_PATH,
      storageEngine: 'wiredTiger',
    },
  };
}

function portOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: HOST, port }, () => {
      socket.end();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
  });
}

async function waitForPort(open, attempts = 40) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if ((await portOpen(PORT)) === open) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(open ? 'The local validation database did not start.' : 'The local validation database did not stop.');
}

async function createServer() {
  fs.mkdirSync(DB_PATH, { recursive: true });
  if (await portOpen(PORT)) {
    throw Object.assign(new Error(`127.0.0.1:${PORT} is already in use.`), { code: 'port_in_use' });
  }
  const server = await MongoMemoryServer.create(serverOptions());
  const uri = server.getUri(DB_NAME);
  if (uri !== URI || !isLocalUri(uri)) {
    await server.stop({ doCleanup: false });
    throw new Error('The validation database did not bind to the localhost URI.');
  }
  return server;
}

async function withConnection(work) {
  await mongoose.connect(URI, { autoIndex: false, serverSelectionTimeoutMS: 5000 });
  try {
    if (mongoose.connection.host !== HOST) {
      throw new Error('The validation connection is not on localhost.');
    }
    if (mongoose.connection.db.databaseName !== DB_NAME) {
      throw new Error('The connected database is not ugc_validation.');
    }
    return await work(mongoose.connection.db);
  } finally {
    await mongoose.disconnect();
  }
}

async function applyIndexes(db) {
  const creators = await ensureUgcCreatorIndexes(db);
  const executions = await ensureUgcExecutionIndexes(db);
  const verified = await verifyRequiredIndexes(db);
  return { created: creators.created.concat(executions.created), verified };
}

function duplicateKey(err) {
  return err && (err.code === 11000 || err.code === 11001);
}

async function expectDuplicate(work) {
  try {
    await work();
  } catch (err) {
    if (duplicateKey(err)) return;
    throw err;
  }
  throw new Error('A required unique index accepted a duplicate.');
}

async function proveIndexRules(db) {
  const accountId = new mongoose.Types.ObjectId();
  const executions = db.collection('ugc_provider_executions');
  const accounts = db.collection('ugc_creator_accounts');
  const days = db.collection('ugc_budget_days');
  const probeKeys = ['probe-idempotency', 'probe-active-1', 'probe-active-2', 'probe-active-3', 'probe-active-4', 'probe-run-1', 'probe-run-2', 'probe-run-null-1', 'probe-run-null-2'];
  await executions.deleteMany({ idempotencyKey: { $in: probeKeys } });
  await accounts.deleteMany({ normalizedAccountKey: { $in: ['probe:account', 'probe:verified'] } });
  await days.deleteMany({ provider: 'probe-provider' });

  await executions.insertOne({ idempotencyKey: 'probe-idempotency', status: 'succeeded', accountId, operation: 'instagram_profile' });
  await expectDuplicate(() => executions.insertOne({
    idempotencyKey: 'probe-idempotency',
    status: 'succeeded',
    accountId: new mongoose.Types.ObjectId(),
    operation: 'instagram_content',
  }));

  await executions.insertOne({ idempotencyKey: 'probe-active-1', status: 'queued', accountId, operation: 'instagram_profile' });
  await executions.insertOne({ idempotencyKey: 'probe-active-2', status: 'queued', accountId, operation: 'instagram_content' });
  await expectDuplicate(() => executions.insertOne({
    idempotencyKey: 'probe-active-3',
    status: 'timed_out',
    accountId,
    operation: 'instagram_profile',
  }));
  await executions.insertOne({ idempotencyKey: 'probe-active-4', status: 'succeeded', accountId, operation: 'instagram_profile' });

  await executions.insertOne({
    idempotencyKey: 'probe-run-1',
    status: 'succeeded',
    accountId: new mongoose.Types.ObjectId(),
    operation: 'instagram_profile',
    provider: 'probe-provider',
    providerRunId: 'probe-run',
  });
  await expectDuplicate(() => executions.insertOne({
    idempotencyKey: 'probe-run-2',
    status: 'succeeded',
    accountId: new mongoose.Types.ObjectId(),
    operation: 'instagram_profile',
    provider: 'probe-provider',
    providerRunId: 'probe-run',
  }));
  await executions.insertOne({
    idempotencyKey: 'probe-run-null-1',
    status: 'succeeded',
    accountId: new mongoose.Types.ObjectId(),
    operation: 'instagram_profile',
    provider: 'probe-provider',
    providerRunId: null,
  });
  await executions.insertOne({
    idempotencyKey: 'probe-run-null-2',
    status: 'succeeded',
    accountId: new mongoose.Types.ObjectId(),
    operation: 'instagram_profile',
    provider: 'probe-provider',
    providerRunId: null,
  });

  await accounts.insertOne({ platform: 'instagram', normalizedAccountKey: 'probe:account', identityStatus: 'pending_verification' });
  await expectDuplicate(() => accounts.insertOne({
    platform: 'instagram',
    normalizedAccountKey: 'probe:account',
    identityStatus: 'archived',
  }));
  await accounts.insertOne({
    platform: 'instagram',
    normalizedAccountKey: 'probe:verified',
    identityStatus: 'verified',
    platformAccountId: 'probe-platform-id',
  });
  await expectDuplicate(() => accounts.insertOne({
    platform: 'instagram',
    normalizedAccountKey: 'probe:verified-2',
    identityStatus: 'verified',
    platformAccountId: 'probe-platform-id',
  }));

  await days.insertOne({ dayKey: '2099-01-01', provider: 'probe-provider', limitUsd: 0, limitQuota: 0 });
  await expectDuplicate(() => days.insertOne({ dayKey: '2099-01-01', provider: 'probe-provider', limitUsd: 1, limitQuota: 1 }));

  await executions.deleteMany({ idempotencyKey: { $in: probeKeys } });
  await accounts.deleteMany({ normalizedAccountKey: { $in: ['probe:account', 'probe:verified', 'probe:verified-2'] } });
  await days.deleteMany({ provider: 'probe-provider' });
}

async function readBinding(db) {
  const opts = await db.admin().command({ getCmdLineOpts: 1 });
  const argv = opts.argv || [];
  const bindIndex = argv.indexOf('--bind_ip');
  const bindIp = bindIndex === -1 ? '' : argv[bindIndex + 1];
  return { bindIp, argvHasAllInterfaces: argv.includes('0.0.0.0') || argv.includes('--bind_ip_all') };
}

async function prepare() {
  if (!isLocalUri(URI)) throw new Error('Refusing a non-local validation URI.');
  const first = await createServer();
  let created = [];
  let verified;
  let binding;
  try {
    await withConnection(async (db) => {
      const applied = await applyIndexes(db);
      created = applied.created;
      verified = applied.verified;
      binding = await readBinding(db);
      await proveIndexRules(db);
      await db.collection('ugc_validation_probe').updateOne(
        { _id: 'persistence' },
        { $set: { purpose: 'phase-1f-local-validation', createdAt: new Date() } },
        { upsert: true }
      );
    });
  } finally {
    await first.stop({ doCleanup: false });
  }
  await waitForPort(false);

  const second = await createServer();
  let probe = null;
  let verifiedAgain;
  try {
    await withConnection(async (db) => {
      probe = await db.collection('ugc_validation_probe').findOne({ _id: 'persistence' });
      verifiedAgain = await verifyRequiredIndexes(db);
    });
  } finally {
    await second.stop({ doCleanup: false });
  }
  await waitForPort(false);

  const ok = Boolean(probe && probe.purpose === 'phase-1f-local-validation')
    && verified.ok
    && verifiedAgain.ok
    && binding.bindIp === HOST
    && !binding.argvHasAllInterfaces
    && verified.names.length === 11;
  return {
    ok,
    uri: URI,
    host: HOST,
    port: PORT,
    database: DB_NAME,
    binaryVersion: BINARY_VERSION,
    dbPath: DB_PATH,
    bindIp: binding.bindIp,
    indexesCreated: created,
    indexes: verified.names,
    missing: verified.missing,
    persisted: Boolean(probe),
    running: false,
  };
}

async function start() {
  if (await portOpen(PORT)) {
    process.stdout.write(`${JSON.stringify({ ok: true, alreadyRunning: true, uri: URI })}\n`);
    return;
  }
  const server = await createServer();
  fs.writeFileSync(PID_PATH, `${process.pid}\n`);
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    await server.stop({ doCleanup: false });
    fs.rmSync(PID_PATH, { force: true });
    process.exit(0);
  };
  process.on('SIGINT', () => { shutdown(); });
  process.on('SIGTERM', () => { shutdown(); });
  process.stdout.write(`${JSON.stringify({ ok: true, alreadyRunning: false, uri: URI, pid: process.pid })}\n`);
  await new Promise(() => {});
}

async function stop() {
  if (!fs.existsSync(PID_PATH)) {
    if (!(await portOpen(PORT))) {
      process.stdout.write(`${JSON.stringify({ ok: true, stopped: true, uri: URI })}\n`);
      return;
    }
    throw new Error('The validation port is open, but this script did not start it.');
  }
  const pid = Number(fs.readFileSync(PID_PATH, 'utf8'));
  process.kill(pid, 'SIGTERM');
  await waitForPort(false);
  process.stdout.write(`${JSON.stringify({ ok: true, stopped: true, uri: URI })}\n`);
}

async function status() {
  const running = await portOpen(PORT);
  process.stdout.write(`${JSON.stringify({ ok: true, running, uri: URI, dbPath: DB_PATH })}\n`);
}

async function main() {
  const command = process.argv[2] || 'status';
  if (command === 'prepare') {
    const result = await prepare();
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exit(result.ok ? 0 : 2);
  }
  if (command === 'start') return start();
  if (command === 'stop') return stop();
  if (command === 'status') return status();
  throw new Error('Use prepare, start, stop, or status.');
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`${err && err.message ? err.message : 'validation database failed'}\n`);
    process.exit(2);
  });
}

module.exports = { URI, HOST, PORT, DB_NAME, DB_PATH };
