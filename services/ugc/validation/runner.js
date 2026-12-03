'use strict';

const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../../../config/mongooseSafety');
const UgcCreator = require('../../../models/UgcCreator');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const { parseProfileUrl } = require('../profileUrl');
const { createInstagramAdapter } = require('../providers/instagram/adapter');
const { createYouTubeAdapter } = require('../providers/youtube/adapter');
const { createBudgetPolicy } = require('../execution/policy');
const { createExecutionEngine } = require('../execution/engine');
const { reconcileResolvedIdentity } = require('../identity/reconcile');
const { ensureUgcCreatorIndexes } = require('../../../scripts/ensureUgcCreatorIndexes');
const { ensureUgcExecutionIndexes } = require('../../../scripts/ensureUgcExecutionIndexes');
const { ensureUgcContentIndexes } = require('../../../scripts/ensureUgcContentIndexes');
const { ensureUgcSyncIndexes } = require('../../../scripts/ensureUgcSyncIndexes');
const { PLAN, assertApprovedTarget, assertApprovedOperation, assertApprovedCap } = require('./plan');
const { authorizeLive } = require('./authorize');
const { verifyRequiredIndexes } = require('./indexes');
const { createValidationTransport } = require('./transport');
const { buildExecutionReport } = require('./report');

const TERMINAL = new Set(['succeeded', 'failed', 'timed_out', 'ambiguous_submission', 'cancelled']);

function policy() {
  return createBudgetPolicy({
    dailyLimitUsd: PLAN.totalCapUsd,
    dailyQuotaUnits: PLAN.youtubeQuotaUnits,
  });
}

async function seedApprovedAccounts(actorId) {
  const specs = [parseProfileUrl(PLAN.instagramProfileUrl), parseProfileUrl(PLAN.youtubeChannelUrl)];
  const accounts = [];
  for (const spec of specs) {
    const target = assertApprovedTarget(spec.platform, spec.canonicalProfileUrl);
    if (!target.ok) return target;
    let account = await UgcCreatorAccount.findOne({ normalizedAccountKey: spec.normalizedAccountKey }).lean();
    if (!account) {
      const creator = await UgcCreator.create({
        displayName: 'Validation creator',
        createdBy: actorId,
        updatedBy: actorId,
      });
      account = (await UgcCreatorAccount.create({
        creatorId: creator._id,
        platform: spec.platform,
        canonicalProfileUrl: spec.canonicalProfileUrl,
        normalizedAccountKey: spec.normalizedAccountKey,
        handle: spec.handle,
        createdBy: actorId,
        updatedBy: actorId,
      })).toObject();
    }
    accounts.push(account);
  }
  return { ok: true, accounts };
}

function plannedWork(accounts) {
  const instagram = accounts.find((account) => account.platform === 'instagram');
  const youtube = accounts.find((account) => account.platform === 'youtube');
  return [
    { account: instagram, operation: 'instagram_profile', cap: PLAN.profileCapUsd, resultsLimit: null, key: 'validation-instagram-profile' },
    { account: instagram, operation: 'instagram_content', cap: PLAN.contentCapUsd, resultsLimit: PLAN.contentLimit, key: 'validation-instagram-content' },
    { account: youtube, operation: 'youtube_metadata', cap: 0, resultsLimit: null, key: 'validation-youtube-metadata' },
  ];
}

async function createPlannedExecutions(engine, actorId) {
  const seeded = await seedApprovedAccounts(actorId);
  if (!seeded.ok) return seeded;
  const created = [];
  for (const item of plannedWork(seeded.accounts)) {
    const operation = assertApprovedOperation(item.operation);
    if (!operation.ok) return operation;
    const cap = assertApprovedCap(item.operation, item.cap);
    if (!cap.ok) return cap;
    const result = await engine.createExecution({
      creatorId: item.account.creatorId,
      accountId: item.account._id,
      operation: item.operation,
      idempotencyKey: item.key,
      resultsLimit: item.resultsLimit,
      maxApprovedUsd: item.cap,
      actorId,
    });
    if (!result.ok && result.code === 'duplicate_operation') return result;
    if (!result.ok) return result;
    created.push(result.execution);
  }
  return { ok: true, executions: created };
}

async function identityFor(execution) {
  if (!execution.result) return { outcome: 'not_run' };
  const profile = execution.operation === 'youtube_metadata'
    ? execution.result.profile
    : execution.result.profile;
  if (!profile || !profile.platformAccountId || typeof profile.platformAccountId.value !== 'string') {
    return { outcome: 'not_run' };
  }
  if (execution.platform === 'youtube' && profile.platformAccountId.value !== PLAN.youtubeChannelId) {
    return { outcome: 'withheld', reason: 'received_channel_id_differs' };
  }
  return reconcileResolvedIdentity({
    creatorId: execution.creatorId,
    accountId: execution.accountId,
    expectedCanonicalUrl: execution.request.profileUrl,
    resolved: { platform: profile.platform, platformAccountId: profile.platformAccountId.value },
  }).then((result) => ({ outcome: result.ok ? 'reconciled' : result.code }));
}

async function reportExecutions(engine, executions, secrets) {
  const reports = [];
  for (const execution of executions) {
    const current = await engine.readExecution(execution._id);
    const identity = current.status === 'succeeded' ? await identityFor(current) : { outcome: 'not_run' };
    reports.push(buildExecutionReport(current, identity, secrets));
  }
  return reports;
}

async function reservePlan(engine, actorId) {
  const planned = await createPlannedExecutions(engine, actorId);
  if (!planned.ok) return planned;
  for (const execution of planned.executions) {
    const reserved = await engine.reserveOnly(execution._id);
    if (!reserved.ok) return reserved;
  }
  return { ok: true, executions: planned.executions };
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (timer.unref) timer.unref();
  });
}

async function submitAndPoll(engine, executions) {
  const submitted = [];
  for (const execution of executions) {
    const current = await engine.readExecution(execution._id);
    if (current.status !== 'queued') {
      submitted.push(current);
      continue;
    }
    const result = await engine.submitExecution(current._id, 'ugc-validation');
    if (!result.ok) return result;
    submitted.push(result.execution);
  }
  const started = Date.now();
  while (Date.now() - started < PLAN.sessionBudgetMs) {
    const pending = [];
    for (const execution of submitted) {
      const current = await engine.readExecution(execution._id);
      if (current.platform === 'instagram' && current.providerRunId && !TERMINAL.has(current.status)) pending.push(current);
    }
    if (pending.length === 0) break;
    await engine.pollDue({ workerId: 'ugc-validation' });
    const remaining = PLAN.sessionBudgetMs - (Date.now() - started);
    if (remaining <= 0) break;
    await sleep(Math.min(1000, remaining));
  }
  return { ok: true, executions: submitted };
}

async function prepareIndexes(db) {
  await ensureUgcCreatorIndexes(db);
  await ensureUgcExecutionIndexes(db);
  await ensureUgcContentIndexes(db);
  await ensureUgcSyncIndexes(db);
  return verifyRequiredIndexes(db);
}

function engineFor(adapters, secrets) {
  return createExecutionEngine({
    policy: policy(),
    instagram: adapters.instagram,
    youtube: adapters.youtube,
    redactSecrets: secrets,
    invocationBudgetMs: 25000,
  });
}

async function runDry() {
  const mongo = await MongoMemoryServer.create();
  const requests = [];
  const guard = async () => {
    requests.push('request');
    throw new Error('dry_run_transport');
  };
  await mongoose.connect(mongo.getUri(), { dbName: 'ugc_validation_dry_run', autoIndex: false });
  try {
    const indexes = await prepareIndexes(mongoose.connection.db);
    if (!indexes.ok) return { ok: false, mode: 'dry_run', code: 'missing_indexes', indexes, externalRequests: requests.length };
    const actorId = new mongoose.Types.ObjectId();
    const engine = engineFor({
      instagram: createInstagramAdapter({ request: guard }),
      youtube: createYouTubeAdapter({ request: guard }),
    }, []);
    const reserved = await reservePlan(engine, actorId);
    if (!reserved.ok) {
      return { ok: false, mode: 'dry_run', ...reserved, indexes, externalRequests: requests.length };
    }
    const reports = await reportExecutions(engine, reserved.executions, []);
    return {
      ok: true,
      mode: 'dry_run',
      externalRequests: requests.length,
      database: 'disposable',
      policy: { dailyLimitUsd: PLAN.totalCapUsd, dailyQuotaUnits: PLAN.youtubeQuotaUnits, origin: 'validation_plan' },
      indexes,
      reports,
      blockers: [
        'Live authorization has not been granted.',
        'YouTube project quota has not been verified.',
        'Provider credentials were not loaded.',
      ],
    };
  } finally {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  }
}

async function runLive(env, options = {}) {
  const authorization = authorizeLive(env);
  if (!authorization.ok) return { ok: false, mode: 'live', externalRequests: 0, ...authorization };
  let calls = 0;
  const fetchImpl = async (...args) => {
    calls += 1;
    const impl = options.fetchImpl || fetch;
    return impl(...args);
  };
  await mongoose.connect(env.MONGODB_URI, { autoIndex: false });
  try {
    const indexes = await verifyRequiredIndexes(mongoose.connection.db);
    if (!indexes.ok) return { ok: false, mode: 'live', code: 'missing_indexes', indexes, externalRequests: calls };
    const transport = createValidationTransport({ authorization, env, fetchImpl });
    const secrets = [env.APIFY_API_TOKEN, env.YOUTUBE_API_KEY].filter(Boolean);
    const engine = engineFor({
      instagram: createInstagramAdapter({ request: transport.instagramRequest }),
      youtube: createYouTubeAdapter({ request: transport.youtubeRequest }),
    }, secrets);
    const actorId = new mongoose.Types.ObjectId();
    const planned = await createPlannedExecutions(engine, actorId);
    if (!planned.ok) return { ok: false, mode: 'live', ...planned, externalRequests: calls };
    for (const execution of planned.executions) {
      const reserved = await engine.reserveOnly(execution._id);
      if (!reserved.ok) return { ok: false, mode: 'live', ...reserved, externalRequests: calls };
    }
    const submitted = await submitAndPoll(engine, planned.executions);
    if (!submitted.ok) return { ok: false, mode: 'live', ...submitted, externalRequests: calls };
    const reports = await reportExecutions(engine, planned.executions, secrets);
    const blocked = reports.some((report) => report.error && report.error.code === 'budget_restriction');
    return { ok: !blocked, mode: 'live', externalRequests: calls, indexes, reports };
  } finally {
    await mongoose.disconnect();
  }
}

module.exports = {
  runDry,
  runLive,
  prepareIndexes,
  reservePlan,
  createPlannedExecutions,
  policy,
  engineFor,
};
