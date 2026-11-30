'use strict';

const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');
const UgcCreator = require('../models/UgcCreator');
const UgcCreatorAccount = require('../models/UgcCreatorAccount');
const UgcProviderExecution = require('../models/UgcProviderExecution');
const { createInstagramAdapter } = require('../services/ugc/providers/instagram/adapter');
const { createYouTubeAdapter } = require('../services/ugc/providers/youtube/adapter');
const { createExecutionEngine } = require('../services/ugc/execution/engine');
const { assertTransition } = require('../services/ugc/execution/states');
const { pollingDelay, createPoller } = require('../services/ugc/execution/poller');
const { settleKnownCharge } = require('../services/ugc/execution/budget');
const { createLiveExecutionEngine } = require('../services/ugc/execution/live');
const { assertCliAllowed } = require('../scripts/ensureUgcCreatorIndexes');
const { ensureUgcExecutionIndexes } = require('../scripts/ensureUgcExecutionIndexes');

describe('UGC durable provider execution', { timeout: 180000, concurrency: 1 }, () => {
  let mongo;
  let adminId;
  let current;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_execution_test' });
    adminId = new mongoose.Types.ObjectId();
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  beforeEach(async () => {
    current = new Date('2026-11-30T00:00:00.000Z');
    await Promise.all([
      UgcCreator.deleteMany({}),
      UgcCreatorAccount.deleteMany({}),
      UgcProviderExecution.deleteMany({}),
      mongoose.connection.collection('ugc_budget_days').deleteMany({}),
    ]);
  });

  function advance(ms) {
    current = new Date(current.getTime() + ms);
  }

  async function seed(platform, key) {
    const creator = await UgcCreator.create({ displayName: 'Creator', createdBy: adminId, updatedBy: adminId });
    const account = await UgcCreatorAccount.create({
      creatorId: creator._id,
      platform,
      canonicalProfileUrl: platform === 'instagram' ? 'https://www.instagram.com/example/' : 'https://www.youtube.com/@example',
      normalizedAccountKey: key,
      handle: 'example',
      createdBy: adminId,
      updatedBy: adminId,
    });
    return { creator, account };
  }

  function engineFor(extra = {}) {
    return createExecutionEngine({
      dailyLimitUsd: 1,
      dailyQuotaUnits: 20,
      now: () => current,
      leaseMs: 1000,
      pollIntervalMs: 1000,
      maxBackoffMs: 4000,
      maxPollDurationMs: 10000,
      ...extra,
    });
  }

  async function queueInstagram(engine, account, key) {
    return engine.createExecution({
      creatorId: account.creatorId,
      accountId: account._id,
      operation: 'instagram_profile',
      idempotencyKey: key,
      maxApprovedUsd: 0.1,
      actorId: adminId,
    });
  }

  test('state changes are explicit and terminal executions do not restart', () => {
    assertTransition('queued', 'submitting');
    assert.throws(() => assertTransition('succeeded', 'queued'), (err) => err.code === 'invalid_transition');
    assert.throws(() => assertTransition('ambiguous_submission', 'submitting'), (err) => err.code === 'invalid_transition');
    assertTransition('ambiguous_submission', 'submitted', { manual: true });
    assert.equal(pollingDelay({ pollCount: 2, pollIntervalMs: 1000, maxBackoffMs: 4000, retryAfterMs: 5000 }), 5000);
  });

  test('creates one queued execution and does not submit it twice', async () => {
    const { account } = await seed('instagram', 'instagram:handle:once');
    const calls = [];
    const engine = engineFor({ instagram: createInstagramAdapter({ request: async (options) => { calls.push(options); return { status: 201, body: { data: { id: 'run-1', status: 'RUNNING' } } }; } }) });
    const first = await queueInstagram(engine, account, 'profile-once');
    const second = await queueInstagram(engine, account, 'profile-once');
    assert.equal(first.created, true);
    assert.equal(first.execution.status, 'queued');
    assert.equal(second.created, false);
    assert.equal(String(second.execution._id), String(first.execution._id));
    assert.equal(calls.length, 0);
    const other = await engine.createExecution({
      creatorId: account.creatorId,
      accountId: account._id,
      operation: 'instagram_content',
      idempotencyKey: 'profile-once',
      resultsLimit: 1,
      maxApprovedUsd: 0.1,
      actorId: adminId,
    });
    assert.equal(other.code, 'duplicate_execution');
  });

  test('only one concurrent worker can submit a paid run', async () => {
    const { account } = await seed('instagram', 'instagram:handle:claim');
    let posts = 0;
    const engine = engineFor({
      instagram: createInstagramAdapter({
        request: async (options) => {
          if (options.method === 'POST') {
            posts += 1;
            const stored = await UgcProviderExecution.findOne({ idempotencyKey: 'claim' }).lean();
            assert.equal(stored.status, 'submitting');
            return { status: 201, body: { data: { id: 'run-claim', status: 'RUNNING', defaultDatasetId: 'data' } } };
          }
          return { status: 200, body: { data: { id: 'run-claim', status: 'RUNNING', defaultDatasetId: 'data' } } };
        },
      }),
    });
    const created = await queueInstagram(engine, account, 'claim');
    const results = await Promise.all([
      engine.submitExecution(created.execution._id, 'worker-a'),
      engine.submitExecution(created.execution._id, 'worker-b'),
    ]);
    assert.equal(posts, 1);
    assert.equal(results.filter((result) => result.ok).length, 1);
    assert.equal(results.some((result) => result.code === 'claim_rejected'), true);
    const stored = await engine.readExecution(created.execution._id);
    assert.equal(stored.providerRunId, 'run-claim');
    assert.equal(stored.attemptCount, 1);
  });

  test('an active lease blocks polling and an expired lease can be recovered', async () => {
    const { account } = await seed('instagram', 'instagram:handle:lease');
    let gets = 0;
    const engine = engineFor({
      instagram: createInstagramAdapter({
        request: async (options) => {
          if (options.method === 'POST') return { status: 201, body: { data: { id: 'run-lease', status: 'RUNNING', defaultDatasetId: 'data' } } };
          gets += 1;
          return { status: 200, body: { data: { id: 'run-lease', status: 'RUNNING', defaultDatasetId: 'data' } } };
        },
      }),
    });
    const created = await queueInstagram(engine, account, 'lease');
    await engine.submitExecution(created.execution._id, 'worker-a');
    await UgcProviderExecution.updateOne({ _id: created.execution._id }, {
      $set: { leaseToken: 'held', leaseExpiresAt: new Date(current.getTime() + 5000), nextPollAt: current },
    });
    const blocked = await engine.pollDue({ workerId: 'worker-b' });
    assert.equal(blocked.length, 0);
    assert.equal(gets, 0);
    advance(5001);
    const recovered = await engine.recoverInterrupted();
    assert.equal(recovered.length, 0);
    const polled = await createPoller(engine).runOnce('worker-b');
    assert.equal(polled[0].ok, true);
    assert.equal(gets, 1);
  });

  test('a stale worker cannot overwrite a newer lease', async () => {
    const { account } = await seed('instagram', 'instagram:handle:stale');
    let gets = 0;
    const engine = engineFor({
      hooks: {
        afterPollClaim: async (claimed) => {
          await UgcProviderExecution.updateOne({ _id: claimed._id }, { $set: { leaseToken: 'newer', leaseExpiresAt: new Date(current.getTime() + 60000) } });
        },
      },
      instagram: createInstagramAdapter({
        request: async (options) => {
          if (options.method === 'POST') return { status: 201, body: { data: { id: 'run-stale', status: 'RUNNING', defaultDatasetId: 'data' } } };
          gets += 1;
          return { status: 200, body: { data: { id: 'run-stale', status: 'SUCCEEDED', defaultDatasetId: 'data', usageTotalUsd: 0.001193 } } };
        },
      }),
    });
    const created = await queueInstagram(engine, account, 'stale');
    await engine.submitExecution(created.execution._id, 'worker-a');
    advance(1001);
    const polled = await engine.pollDue({ workerId: 'worker-a' });
    assert.equal(polled[0].code, 'stale_worker');
    assert.equal(gets, 0);
    const stored = await engine.readExecution(created.execution._id);
    assert.equal(stored.status, 'submitted');
    assert.equal(stored.leaseToken, 'newer');
  });

  test('polls a simulated Instagram run through restart and settles the reported charge once', async () => {
    const { account } = await seed('instagram', 'instagram:handle:success');
    const calls = [];
    const instagram = createInstagramAdapter({
      request: async (options) => {
        calls.push(options.method);
        if (options.method === 'POST') return { status: 201, body: { data: { id: 'run-ok', status: 'RUNNING', defaultDatasetId: 'data-ok' } } };
        if (String(options.path).includes('/actor-runs/')) {
          return { status: 200, body: { data: { id: 'run-ok', status: 'SUCCEEDED', defaultDatasetId: 'data-ok', usageTotalUsd: 0.001193 } } };
        }
        return { status: 200, body: [{ id: '44314487500', username: 'example', followersCount: 12, url: 'https://www.instagram.com/example/' }] };
      },
    });
    const first = engineFor({ instagram });
    const created = await queueInstagram(first, account, 'success');
    const submitted = await first.submitExecution(created.execution._id, 'worker-a');
    assert.equal(submitted.execution.status, 'submitted');
    assert.equal(submitted.execution.providerRunId, 'run-ok');
    advance(1001);
    const restarted = engineFor({ instagram });
    await restarted.recoverInterrupted();
    const polled = await restarted.pollDue({ workerId: 'worker-b' });
    assert.equal(polled[0].execution.status, 'succeeded');
    assert.equal(polled[0].execution.actualUsd, 0.001193);
    assert.equal(polled[0].execution.chargeState, 'known');
    assert.equal(polled[0].execution.result.profile.platformAccountId.value, '44314487500');
    assert.equal(calls.filter((method) => method === 'POST').length, 1);
    const day = await restarted.readBudget('instagram-data-api/instagram-scraper');
    assert.ok(Math.abs(day.settledUsd - 0.001193) < 1e-9);
    assert.ok(Math.abs(day.reservedUsd) < 1e-9);
    const again = await settleKnownCharge({
      dayKey: '2026-11-30',
      provider: 'instagram-data-api/instagram-scraper',
      executionId: created.execution._id,
      reservedUsd: 0.001193,
      actualUsd: 1,
    });
    assert.equal(again.code, 'already_settled');
    const after = await restarted.readBudget('instagram-data-api/instagram-scraper');
    assert.ok(Math.abs(after.settledUsd - 0.001193) < 1e-9);
    const terminal = await restarted.submitExecution(created.execution._id, 'worker-c');
    assert.equal(terminal.code, 'terminal');
    assert.equal(calls.filter((method) => method === 'POST').length, 1);
  });

  test('keeps an unknown Instagram failure charge and does not retry an ambiguous submission', async () => {
    const { account } = await seed('instagram', 'instagram:handle:fail');
    let posts = 0;
    const failing = engineFor({
      instagram: createInstagramAdapter({
        request: async (options) => {
          posts += 1;
          if (options.method === 'POST') return { status: 201, body: { data: { id: 'run-fail', status: 'RUNNING', defaultDatasetId: 'data' } } };
          return { status: 200, body: { data: { id: 'run-fail', status: 'FAILED', defaultDatasetId: 'data' } } };
        },
      }),
    });
    const failed = await queueInstagram(failing, account, 'fail');
    await failing.submitExecution(failed.execution._id, 'worker-a');
    advance(1001);
    const polled = await failing.pollDue({ workerId: 'worker-b' });
    assert.equal(polled[0].execution.status, 'failed');
    assert.equal(polled[0].execution.actualUsd, null);
    assert.equal(polled[0].execution.chargeState, 'unknown');
    const failedDay = await failing.readBudget('instagram-data-api/instagram-scraper');
    assert.ok(failedDay.reservedUsd > 0);
    assert.equal(failedDay.settledUsd, 0);

    const { account: second } = await seed('instagram', 'instagram:handle:ambiguous');
    let ambiguousPosts = 0;
    const ambiguous = engineFor({
      instagram: createInstagramAdapter({
        request: async () => {
          ambiguousPosts += 1;
          const error = new Error('socket timeout');
          error.code = 'timeout';
          throw error;
        },
      }),
    });
    const created = await queueInstagram(ambiguous, second, 'ambiguous');
    const result = await ambiguous.submitExecution(created.execution._id, 'worker-a');
    assert.equal(result.execution.status, 'ambiguous_submission');
    assert.equal(result.execution.providerRunId, null);
    const repeated = await ambiguous.submitExecution(created.execution._id, 'worker-b');
    assert.equal(repeated.code, 'terminal');
    assert.equal(ambiguousPosts, 1);
    const day = await ambiguous.readBudget('instagram-data-api/instagram-scraper');
    assert.ok(day.reservedUsd > 0);
    assert.equal(day.settledUsd, 0);
    const adopted = await ambiguous.resolveAmbiguous({
      executionId: created.execution._id,
      decision: 'adopt_run',
      providerRunId: 'found-later',
    });
    assert.equal(adopted.code, 'verification_unavailable');
    assert.equal((await ambiguous.readExecution(created.execution._id)).status, 'ambiguous_submission');
    assert.equal(ambiguousPosts, 1);
  });

  test('a restart before a run id is stored stays ambiguous', async () => {
    const { account } = await seed('instagram', 'instagram:handle:restart');
    let calls = 0;
    const engine = engineFor({
      hooks: { afterIntent: async () => { throw new Error('process stopped'); } },
      instagram: createInstagramAdapter({ request: async () => { calls += 1; return { status: 201, body: {} }; } }),
    });
    const created = await queueInstagram(engine, account, 'restart');
    await assert.rejects(() => engine.submitExecution(created.execution._id, 'worker-a'));
    assert.equal(calls, 0);
    advance(1001);
    const recovered = await engine.recoverInterrupted();
    assert.equal(recovered[0].status, 'ambiguous_submission');
    const stored = await engine.readExecution(created.execution._id);
    assert.equal(stored.status, 'ambiguous_submission');
    assert.equal(stored.providerRunId, null);
    assert.equal(stored.attemptCount, 1);
    const day = await engine.readBudget('instagram-data-api/instagram-scraper');
    assert.ok(day.reservedUsd > 0);
    assert.equal(day.settledUsd, 0);
  });

  test('tracks YouTube quota, including a partial failure, without assuming the project quota', async () => {
    const { account } = await seed('youtube', 'youtube:handle:example');
    const channelBody = {
      items: [{
        id: 'UCaaaaaaaaaaaaaaaaaaaaaa',
        snippet: { title: 'Example', customUrl: '@example' },
        statistics: { hiddenSubscriberCount: true, viewCount: '0', videoCount: '1' },
        contentDetails: { relatedPlaylists: { uploads: 'UUaaaaaaaaaaaaaaaaaaaaaa' } },
      }],
    };
    const youtube = createYouTubeAdapter({
      request: async (options) => {
        if (options.path.endsWith('/channels')) return { status: 200, body: channelBody };
        if (options.path.endsWith('/playlistItems')) {
          return { status: 200, body: { items: [{ contentDetails: { videoId: 'video-1' } }] } };
        }
        return {
          status: 200,
          body: { items: [{ id: 'video-1', snippet: { title: 'Clip', channelId: 'UCaaaaaaaaaaaaaaaaaaaaaa', publishedAt: '2026-11-30T00:00:00Z' }, contentDetails: { duration: 'PT37S' }, statistics: { viewCount: '5', likeCount: '0', commentCount: '0' }, status: { privacyStatus: 'public' } }] },
        };
      },
    });
    const engine = engineFor({ youtube, dailyQuotaUnits: 10 });
    const created = await engine.createExecution({
      creatorId: account.creatorId,
      accountId: account._id,
      operation: 'youtube_metadata',
      idempotencyKey: 'yt-meta',
      maxApprovedUsd: 0,
      maxResults: 5,
      actorId: adminId,
    });
    const completed = await engine.submitExecution(created.execution._id, 'worker-a');
    assert.equal(completed.execution.status, 'succeeded');
    assert.equal(completed.execution.consumedQuotaUnits, 3);
    assert.equal(completed.execution.quotaProject, 'unverified');
    assert.equal(completed.execution.actualUsd, 0);
    assert.equal(completed.execution.result.profile.subscriberCount.availability, 'hidden');
    assert.equal(completed.execution.result.content.length, 1);
    const day = await engine.readBudget('youtube-data-api-v3');
    assert.equal(day.consumedQuota, 3);
    assert.equal(day.reservedQuota, 0);

    const partial = engineFor({
      dailyQuotaUnits: 10,
      youtube: createYouTubeAdapter({
        request: async (options) => {
          if (options.path.endsWith('/channels')) return { status: 200, body: channelBody };
          const error = new Error('playlist failed');
          throw error;
        },
      }),
    });
    const second = await partial.createExecution({
      creatorId: account.creatorId,
      accountId: account._id,
      operation: 'youtube_metadata',
      idempotencyKey: 'yt-partial',
      maxApprovedUsd: 0,
      actorId: adminId,
    });
    const failed = await partial.submitExecution(second.execution._id, 'worker-b');
    assert.equal(failed.execution.status, 'failed');
    assert.equal(failed.execution.consumedQuotaUnits, 1);
    assert.equal(failed.execution.actualUsd, null);
    assert.equal(failed.execution.chargeState, 'unknown');
    const partialDay = await partial.readBudget('youtube-data-api-v3');
    assert.equal(partialDay.consumedQuota, 4);
    assert.equal(partialDay.reservedQuota, 2);
    const source = fs.readdirSync(path.join(__dirname, '../services/ugc/execution')).map((name) => fs.readFileSync(path.join(__dirname, '../services/ugc/execution', name), 'utf8')).join('\n');
    assert.equal(source.includes('search.list'), false);
  });

  test('concurrent reservations stop at the daily limit and errors omit credentials', async () => {
    const first = await seed('instagram', 'instagram:handle:budget-a');
    const second = await seed('instagram', 'instagram:handle:budget-b');
    const engine = engineFor({
      dailyLimitUsd: 0.1,
      instagram: createInstagramAdapter({
        request: async () => ({ status: 201, body: { data: { id: 'run-budget', status: 'RUNNING', defaultDatasetId: 'data' } } }),
      }),
    });
    const left = await queueInstagram(engine, first.account, 'budget-a');
    const right = await queueInstagram(engine, second.account, 'budget-b');
    const results = await Promise.all([
      engine.submitExecution(left.execution._id, 'worker-a'),
      engine.submitExecution(right.execution._id, 'worker-b'),
    ]);
    assert.equal(results.filter((result) => result.ok).length, 1);
    assert.equal(results.some((result) => result.code === 'budget_restriction'), true);
    const day = await engine.readBudget('instagram-data-api/instagram-scraper');
    assert.ok(Math.abs(day.reservedUsd - 0.1) < 1e-9);

    const secret = 'super-secret-token';
    advance(24 * 60 * 60 * 1000);
    const redacted = engineFor({
      redactSecrets: [secret],
      instagram: createInstagramAdapter({
        request: async () => { throw new Error(`upstream https://api.example/run?key=${secret} failed`); },
      }),
    });
    const third = await seed('instagram', 'instagram:handle:secret');
    const created = await queueInstagram(redacted, third.account, 'secret');
    const stored = await redacted.submitExecution(created.execution._id, 'worker-a');
    assert.equal(stored.execution.status, 'failed');
    assert.equal(JSON.stringify(stored.execution.error).includes(secret), false);
    assert.equal(stored.execution.actualUsd, null);
  });

  test('live execution stays disabled and remote index setup is refused', async () => {
    let fetches = 0;
    const original = global.fetch;
    global.fetch = async () => { fetches += 1; throw new Error('network'); };
    try {
      assert.throws(() => createLiveExecutionEngine({ UGC_ENABLED: 'false', UGC_PROVIDER_EXECUTION_ENABLED: 'false' }), (err) => err.code === 'provider_execution_disabled');
      assert.throws(() => createLiveExecutionEngine({ UGC_ENABLED: 'true', UGC_PROVIDER_EXECUTION_ENABLED: 'true' }), (err) => err.code === 'provider_execution_disabled');
      assert.equal(fetches, 0);
    } finally {
      global.fetch = original;
    }
    assert.throws(
      () => assertCliAllowed({ UGC_INDEX_APPLY: '1', MONGODB_URI: 'mongodb+srv://cluster.example/prod' }, ['--database', 'prod']),
      (err) => err.code === 'remote_refused'
    );
    const ensured = await ensureUgcExecutionIndexes(mongoose.connection.db);
    assert.equal(Array.isArray(ensured.created), true);
    const names = (await mongoose.connection.collection('ugc_provider_executions').indexes()).map((index) => index.name);
    assert.equal(names.includes('ugc_executions_idempotency'), true);
    assert.equal(names.includes('ugc_executions_active_operation'), true);
  });

  test('reserves the approved cap, keeps a later day from raising it, and settles on the reservation day', async () => {
    const { account } = await seed('instagram', 'instagram:handle:cap');
    const calls = [];
    const instagram = createInstagramAdapter({
      request: async (options) => {
        calls.push(options.method);
        if (options.method === 'POST') return { status: 201, body: { data: { id: 'run-cap', status: 'RUNNING', defaultDatasetId: 'data-cap' } } };
        if (String(options.path).includes('/actor-runs/')) {
          return { status: 200, body: { data: { id: 'run-cap', status: 'SUCCEEDED', defaultDatasetId: 'data-cap', usageTotalUsd: 0.001193 } } };
        }
        return { status: 200, body: [{ id: '44314487500', username: 'example', followersCount: 12, url: 'https://www.instagram.com/example/' }] };
      },
    });
    const engine = engineFor({ instagram, dailyLimitUsd: 0.1, maxPollDurationMs: 3 * 24 * 60 * 60 * 1000 });
    const created = await queueInstagram(engine, account, 'cap');
    await engine.submitExecution(created.execution._id, 'worker-a');
    const reserved = await engine.readBudget('instagram-data-api/instagram-scraper');
    assert.ok(Math.abs(reserved.reservedUsd - 0.1) < 1e-9);
    assert.equal(reserved.limitUsd, 0.1);
    const raised = engineFor({ instagram, dailyLimitUsd: 5 });
    const secondAccount = await seed('instagram', 'instagram:handle:cap-2');
    const second = await queueInstagram(raised, secondAccount.account, 'cap-2');
    const blocked = await raised.submitExecution(second.execution._id, 'worker-b');
    assert.equal(blocked.code, 'budget_restriction');
    const unchanged = await engine.readBudget('instagram-data-api/instagram-scraper');
    assert.equal(unchanged.limitUsd, 0.1);
    advance(24 * 60 * 60 * 1000);
    const settled = await engine.pollDue({ workerId: 'worker-c' });
    assert.equal(settled[0].execution.status, 'succeeded');
    assert.equal(settled[0].execution.budgetDayKey, '2026-11-30');
    const firstDay = await engine.readBudget('instagram-data-api/instagram-scraper', new Date('2026-11-30T12:00:00.000Z'));
    assert.ok(Math.abs(firstDay.settledUsd - 0.001193) < 1e-9);
    assert.ok(Math.abs(firstDay.reservedUsd) < 1e-9);
    assert.equal(await engine.readBudget('instagram-data-api/instagram-scraper', new Date('2026-12-01T00:00:00.000Z')), null);
  });

  test('reconciles a crash at each paid-submission boundary without a second charge', async () => {
    const { account } = await seed('instagram', 'instagram:handle:crash');
    let posts = 0;
    const instagram = createInstagramAdapter({
      request: async (options) => {
        if (options.method === 'POST') {
          posts += 1;
          return { status: 201, body: { data: { id: 'run-crash', status: 'RUNNING', defaultDatasetId: 'data-crash' } } };
        }
        return { status: 200, body: { data: { id: 'run-crash', status: 'SUCCEEDED', defaultDatasetId: 'data-crash', usageTotalUsd: 0.001193 } } };
      },
    });
    const crashing = engineFor({
      instagram,
      hooks: { afterReserve: async () => { throw new Error('stopped after reserve'); } },
    });
    const created = await queueInstagram(crashing, account, 'crash-reserve');
    await assert.rejects(() => crashing.submitExecution(created.execution._id, 'worker-a'));
    assert.equal((await crashing.readExecution(created.execution._id)).budgetStatus, 'none');
    assert.equal(posts, 0);
    const resumed = engineFor({ instagram });
    const submitted = await resumed.submitExecution(created.execution._id, 'worker-b');
    assert.equal(submitted.execution.status, 'submitted');
    assert.equal(posts, 1);
    const day = await resumed.readBudget('instagram-data-api/instagram-scraper');
    assert.ok(Math.abs(day.reservedUsd - 0.1) < 1e-9);

    const { account: lost } = await seed('instagram', 'instagram:handle:lost-run');
    const lostEngine = engineFor({
      instagram,
      hooks: { afterProviderResult: async () => { throw new Error('stopped before run id'); } },
    });
    const lostRow = await queueInstagram(lostEngine, lost, 'crash-run');
    await assert.rejects(() => lostEngine.submitExecution(lostRow.execution._id, 'worker-a'));
    advance(1001);
    await lostEngine.recoverInterrupted();
    const quarantined = await lostEngine.readExecution(lostRow.execution._id);
    assert.equal(quarantined.status, 'ambiguous_submission');
    assert.equal(quarantined.providerRunId, null);
    assert.equal(quarantined.settlementPending, false);
    assert.equal(posts, 2);
    const held = await lostEngine.readBudget('instagram-data-api/instagram-scraper');
    assert.ok(held.unsettledExecutionIds.map(String).includes(String(lostRow.execution._id)));
    assert.ok(Math.abs(held.reservedUsd - 0.2) < 1e-9);

    const { account: ledger } = await seed('instagram', 'instagram:handle:ledger');
    await UgcProviderExecution.updateOne({ idempotencyKey: 'crash-reserve' }, { $set: { nextPollAt: new Date('2099-01-01T00:00:00.000Z') } });
    const ledgerEngine = engineFor({
      hooks: { afterLedger: async () => { throw new Error('stopped after settlement'); } },
      instagram: createInstagramAdapter({
        request: async (options) => {
          if (options.method === 'POST') return { status: 201, body: { data: { id: 'run-ledger', status: 'RUNNING', defaultDatasetId: 'data-ledger' } } };
          if (String(options.path).includes('/actor-runs/')) {
            return { status: 200, body: { data: { id: 'run-ledger', status: 'SUCCEEDED', defaultDatasetId: 'data-ledger', usageTotalUsd: 0.001193 } } };
          }
          return { status: 200, body: [{ id: '77', username: 'example', followersCount: 3, url: 'https://www.instagram.com/example/' }] };
        },
      }),
    });
    const ledgerRow = await queueInstagram(ledgerEngine, ledger, 'crash-ledger');
    await ledgerEngine.submitExecution(ledgerRow.execution._id, 'worker-a');
    advance(1001);
    await assert.rejects(() => ledgerEngine.pollDue({ workerId: 'worker-b' }));
    const pending = await ledgerEngine.readExecution(ledgerRow.execution._id);
    assert.equal(pending.settlementPending, true);
    assert.equal(pending.status, 'submitted');
    advance(1001);
    await ledgerEngine.recoverInterrupted();
    const finished = await ledgerEngine.readExecution(ledgerRow.execution._id);
    assert.equal(finished.status, 'succeeded');
    assert.equal(finished.settlementPending, false);
    const settled = await ledgerEngine.readBudget('instagram-data-api/instagram-scraper');
    assert.ok(Math.abs(settled.settledUsd - 0.001193) < 1e-9);
  });

  test('blocks a second active operation and allows a refresh after success', async () => {
    const { account } = await seed('instagram', 'instagram:handle:dedupe');
    const engine = engineFor({
      instagram: createInstagramAdapter({
        request: async (options) => {
          if (options.method === 'POST') return { status: 201, body: { data: { id: 'run-dedupe', status: 'SUCCEEDED', defaultDatasetId: 'data-dedupe', usageTotalUsd: 0.001193 } } };
          return { status: 200, body: [{ id: '55', username: 'example', followersCount: 4, url: 'https://www.instagram.com/example/' }] };
        },
      }),
    });
    const first = await queueInstagram(engine, account, 'dedupe-1');
    const second = await queueInstagram(engine, account, 'dedupe-2');
    assert.equal(second.code, 'duplicate_operation');
    await engine.submitExecution(first.execution._id, 'worker-a');
    const refresh = await queueInstagram(engine, account, 'dedupe-3');
    assert.equal(refresh.ok, true);
    assert.equal(refresh.created, true);
  });

  test('a slow provider call cannot be settled or resubmitted by a stale worker', async () => {
    const { account } = await seed('instagram', 'instagram:handle:slow');
    let posts = 0;
    let lateRunId = null;
    const engine = engineFor({
      requestTimeoutMs: 40,
      instagram: createInstagramAdapter({
        request: async () => {
          posts += 1;
          await new Promise((resolve) => setTimeout(resolve, 80));
          lateRunId = 'run-late';
          return { status: 201, body: { data: { id: 'run-late', status: 'RUNNING', defaultDatasetId: 'data' } } };
        },
      }),
    });
    const created = await queueInstagram(engine, account, 'slow');
    const result = await engine.submitExecution(created.execution._id, 'worker-a');
    assert.equal(result.execution.status, 'ambiguous_submission');
    assert.equal(result.execution.providerRunId, null);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const stored = await engine.readExecution(created.execution._id);
    assert.equal(stored.providerRunId, null);
    assert.equal(stored.chargeState, 'unknown');
    assert.equal(lateRunId, 'run-late');
    const again = await engine.submitExecution(created.execution._id, 'worker-b');
    assert.equal(again.code, 'terminal');
    assert.equal(posts, 1);
    const day = await engine.readBudget('instagram-data-api/instagram-scraper');
    assert.ok(Math.abs(day.reservedUsd - 0.1) < 1e-9);
    assert.equal(day.settledUsd, 0);
  });

  test('adopts a discovered run only when the provider record names this execution', async () => {
    const { account } = await seed('instagram', 'instagram:handle:evidence');
    let posts = 0;
    let marker = '';
    let inspects = 0;
    const engine = engineFor({
      instagram: createInstagramAdapter({
        request: async (options) => {
          if (options.method === 'POST') {
            posts += 1;
            assert.equal(options.headers['user-agent'], marker);
            const error = new Error('socket timeout');
            error.code = 'timeout';
            throw error;
          }
          inspects += 1;
          return {
            status: 200,
            body: {
              data: {
                id: 'found-later',
                actId: 'instagram-data-api/instagram-scraper',
                status: 'RUNNING',
                input: { directUrls: ['https://www.instagram.com/example/'] },
                meta: { userAgent: inspects === 1 ? 'GuideXpertUGC/other-execution' : marker },
              },
            },
          };
        },
      }),
    });
    const created = await queueInstagram(engine, account, 'evidence');
    marker = `GuideXpertUGC/${created.execution._id}`;
    await engine.submitExecution(created.execution._id, 'worker-a');
    const missing = await engine.resolveAmbiguous({ executionId: created.execution._id, decision: 'adopt_run', providerRunId: 'found-later' });
    assert.equal(missing.code, 'verification_unavailable');
    const sameProfile = await engine.resolveAmbiguous({
      executionId: created.execution._id,
      decision: 'adopt_run',
      providerRunId: {
        providerRunId: 'found-later',
        executionId: String(created.execution._id),
        accountId: String(account._id),
      },
    });
    assert.equal(sameProfile.code, 'verification_unavailable');
    assert.equal((await engine.readExecution(created.execution._id)).status, 'ambiguous_submission');
    const adopted = await engine.resolveAmbiguous({
      executionId: created.execution._id,
      decision: 'adopt_run',
      providerRunId: {
        providerRunId: 'found-later',
        executionId: String(created.execution._id),
        accountId: String(account._id),
      },
    });
    assert.equal(adopted.execution.status, 'submitted');
    assert.equal(adopted.execution.providerRunId, 'found-later');
    assert.equal(posts, 1);
    assert.equal(inspects, 2);
  });

  test('a reservation recovered after UTC midnight is not reserved again', async () => {
    const { account } = await seed('instagram', 'instagram:handle:midnight');
    let posts = 0;
    const instagram = createInstagramAdapter({
      request: async (options) => {
        if (options.method === 'POST') {
          posts += 1;
          return { status: 201, body: { data: { id: 'run-midnight', status: 'RUNNING', defaultDatasetId: 'data-midnight' } } };
        }
        return { status: 200, body: { data: { id: 'run-midnight', status: 'RUNNING' } } };
      },
    });
    const crashing = engineFor({
      instagram,
      hooks: { afterReserve: async () => { throw new Error('stopped after reserve'); } },
    });
    const created = await queueInstagram(crashing, account, 'midnight');
    await assert.rejects(() => crashing.submitExecution(created.execution._id, 'worker-a'));
    advance(24 * 60 * 60 * 1000);
    const resumed = engineFor({ instagram });
    const submitted = await resumed.submitExecution(created.execution._id, 'worker-b');
    assert.equal(submitted.execution.status, 'submitted');
    assert.equal(submitted.execution.budgetDayKey, '2026-11-30');
    assert.equal(posts, 1);
    const days = await mongoose.connection.collection('ugc_budget_days').find({}).toArray();
    assert.equal(days.length, 1);
    assert.ok(Math.abs(days[0].reservedUsd - 0.1) < 1e-9);
  });

  test('an unknown timed-out run blocks another paid refresh', async () => {
    const { account } = await seed('instagram', 'instagram:handle:timeout-block');
    const engine = engineFor({
      maxPollDurationMs: 1,
      instagram: createInstagramAdapter({
        request: async (options) => {
          if (options.method === 'POST') return { status: 201, body: { data: { id: 'run-block', status: 'RUNNING', defaultDatasetId: 'data-block' } } };
          return { status: 200, body: { data: { id: 'run-block', status: 'RUNNING' } } };
        },
      }),
    });
    const created = await queueInstagram(engine, account, 'timeout-block');
    await engine.submitExecution(created.execution._id, 'worker-a');
    advance(1001);
    const polled = await engine.pollDue({ workerId: 'worker-b' });
    assert.equal(polled[0].execution.status, 'timed_out');
    assert.equal(polled[0].execution.chargeState, 'unknown');
    const refresh = await queueInstagram(engine, account, 'timeout-refresh');
    assert.equal(refresh.code, 'duplicate_operation');
  });

  test('polling stops when the invocation budget is spent', async () => {
    const first = await seed('instagram', 'instagram:handle:budget-a');
    const second = await seed('instagram', 'instagram:handle:budget-b');
    let nowMs = 0;
    let gets = 0;
    let posts = 0;
    const engine = engineFor({
      invocationBudgetMs: 50,
      monotonicNow: () => nowMs,
      instagram: createInstagramAdapter({
        request: async (options) => {
          if (options.method === 'POST') {
            posts += 1;
            const id = posts === 1 ? 'run-budget-a' : 'run-budget-b';
            return { status: 201, body: { data: { id, status: 'RUNNING', defaultDatasetId: 'data' } } };
          }
          gets += 1;
          nowMs = 50;
          return { status: 200, body: { data: { id: 'run-budget-a', status: 'RUNNING' } } };
        },
      }),
    });
    await engine.submitExecution((await queueInstagram(engine, first.account, 'budget-a')).execution._id, 'worker-a');
    const content = await engine.createExecution({
      creatorId: second.account.creatorId,
      accountId: second.account._id,
      operation: 'instagram_profile',
      idempotencyKey: 'budget-b',
      maxApprovedUsd: 0.1,
      actorId: first.account.createdBy,
    });
    await engine.submitExecution(content.execution._id, 'worker-a');
    advance(1001);
    const polled = await engine.pollDue({ workerId: 'worker-b' });
    assert.equal(gets, 1);
    assert.equal(polled[1].code, 'invocation_budget');
  });

  test('a provider charge above the approved cap stops further spending', async () => {
    const { account } = await seed('instagram', 'instagram:handle:over-cap');
    let posts = 0;
    const engine = engineFor({
      instagram: createInstagramAdapter({
        request: async (options) => {
          if (options.method === 'POST') {
            posts += 1;
            return { status: 201, body: { data: { id: 'run-over', status: 'SUCCEEDED', defaultDatasetId: 'data-over', usageTotalUsd: 2 } } };
          }
          return { status: 200, body: [{ id: '44314487500', username: 'example', followersCount: 1, url: 'https://www.instagram.com/example/' }] };
        },
      }),
    });
    const created = await queueInstagram(engine, account, 'over-cap');
    const settled = await engine.submitExecution(created.execution._id, 'worker-a');
    assert.equal(settled.execution.status, 'failed');
    assert.equal(settled.execution.error.code, 'budget_restriction');
    assert.equal(settled.execution.actualUsd, 2);
    const day = await engine.readBudget('instagram-data-api/instagram-scraper');
    assert.equal(day.spendingRestricted, true);
    const { account: other } = await seed('instagram', 'instagram:handle:over-cap-2');
    const again = await queueInstagram(engine, other, 'over-cap-2');
    const blocked = await engine.submitExecution(again.execution._id, 'worker-b');
    assert.equal(blocked.code, 'budget_restriction');
    assert.equal(posts, 1);
  });

  test('a failed execution with an unknown charge blocks the same operation on the next UTC day', async () => {
    const { creator, account } = await seed('instagram', 'instagram:handle:unknown-next-day');
    const failed = await UgcProviderExecution.create({
      creatorId: creator._id,
      accountId: account._id,
      platform: 'instagram',
      provider: 'instagram-data-api/instagram-scraper',
      operation: 'instagram_profile',
      idempotencyKey: 'unknown-charge-original',
      estimatedUsd: 0.001193,
      estimatedQuotaUnits: 0,
      maxApprovedUsd: 0.1,
      reservedUsd: 0.1,
      actualUsd: null,
      chargeState: 'unknown',
      budgetStatus: 'unsettled',
      budgetDayKey: '2026-11-30',
      status: 'failed',
      request: { profileUrl: account.canonicalProfileUrl },
      error: { code: 'invalid_request', message: 'The provider did not accept the run.', submission: 'rejected' },
      createdBy: adminId,
      updatedBy: adminId,
    });
    await mongoose.connection.collection('ugc_budget_days').insertOne({
      dayKey: '2026-11-30',
      provider: 'instagram-data-api/instagram-scraper',
      limitUsd: 1,
      limitQuota: 20,
      reservedUsd: 0.1,
      settledUsd: 0,
      reservedQuota: 0,
      consumedQuota: 0,
      executionIds: [failed._id],
      settledExecutionIds: [],
      unsettledExecutionIds: [failed._id],
      spendingRestricted: false,
    });
    advance(24 * 60 * 60 * 1000);
    let posts = 0;
    const engine = engineFor({
      instagram: createInstagramAdapter({
        request: async () => {
          posts += 1;
          return { status: 201, body: { data: { id: 'run-should-not-start', status: 'RUNNING' } } };
        },
      }),
    });
    const blocked = await queueInstagram(engine, account, 'unknown-charge-next-day');
    assert.equal(blocked.code, 'duplicate_operation');
    assert.equal(posts, 0);
    const days = await mongoose.connection.collection('ugc_budget_days').find({ provider: 'instagram-data-api/instagram-scraper' }).toArray();
    assert.equal(days.length, 1);
    assert.ok(Math.abs(days[0].reservedUsd - 0.1) < 1e-9);
    assert.equal(days[0].settledUsd, 0);
  });

  test('the phase 1F.2 retry is single-use and does not clear the unknown charge', async () => {
    const { creator, account } = await seed('instagram', 'instagram:handle:phase-1f2');
    const { PHASE_1F2, issuePhase1F2Authorization } = require('../services/ugc/execution/retryAuthorization');
    const { recordCombinedExposure } = require('../services/ugc/execution/budget');
    const profileId = new mongoose.Types.ObjectId(PHASE_1F2.profileExecutionId);
    const contentId = new mongoose.Types.ObjectId(PHASE_1F2.contentExecutionId);
    async function failedRow(id, operation, reservedUsd, idempotencyKey) {
      await UgcProviderExecution.create({
        _id: id,
        creatorId: creator._id,
        accountId: account._id,
        platform: 'instagram',
        provider: 'instagram-data-api/instagram-scraper',
        operation,
        idempotencyKey,
        estimatedUsd: 0.001,
        estimatedQuotaUnits: 0,
        maxApprovedUsd: reservedUsd,
        reservedUsd,
        actualUsd: null,
        chargeState: 'unknown',
        budgetStatus: 'unsettled',
        status: 'failed',
        providerRunId: null,
        request: { profileUrl: account.canonicalProfileUrl },
        createdBy: adminId,
        updatedBy: adminId,
      });
    }
    await failedRow(profileId, 'instagram_profile', 0.1, 'validation-instagram-profile');
    await failedRow(contentId, 'instagram_content', 0.4, 'validation-instagram-content');
    await mongoose.connection.collection('ugc_budget_days').insertOne({
      dayKey: '2026-11-30',
      provider: 'instagram-data-api/instagram-scraper',
      limitUsd: 0.5,
      limitQuota: 3,
      reservedUsd: 0.5,
      settledUsd: 0,
      reservedQuota: 0,
      consumedQuota: 0,
      executionIds: [profileId, contentId],
      settledExecutionIds: [],
      unsettledExecutionIds: [profileId, contentId],
      spendingRestricted: false,
    });
    const raised = await recordCombinedExposure({
      dayKey: '2026-11-30',
      provider: 'instagram-data-api/instagram-scraper',
      priorLimitUsd: 0.5,
      combinedLimitUsd: 1,
      unsettledExecutionIds: [profileId, contentId],
    });
    assert.equal(raised.ok, true);
    assert.equal(raised.day.limitUsd, 1);
    assert.ok(Math.abs(raised.day.reservedUsd - 0.5) < 1e-9);
    assert.equal(raised.day.settledUsd, 0);
    const engine = engineFor();
    const blocked = await engine.createExecution({
      creatorId: creator._id,
      accountId: account._id,
      operation: 'instagram_profile',
      idempotencyKey: 'different-profile-key',
      maxApprovedUsd: 0.1,
      actorId: adminId,
    });
    assert.equal(blocked.code, 'duplicate_operation');
    const issued = await issuePhase1F2Authorization(account._id);
    assert.equal(issued.ok, true);
    const { account: other } = await seed('instagram', 'instagram:handle:phase-1f2-other');
    const wrongAccount = await issuePhase1F2Authorization(other._id);
    assert.equal(wrongAccount.ok, false);
    const profile = await engine.createExecution({
      creatorId: creator._id,
      accountId: account._id,
      operation: 'instagram_profile',
      idempotencyKey: PHASE_1F2.profileIdempotencyKey,
      maxApprovedUsd: 0.1,
      actorId: adminId,
      retryAuthorizationKey: PHASE_1F2.authorizationKey,
    });
    assert.equal(profile.ok, true);
    const again = await engine.createExecution({
      creatorId: creator._id,
      accountId: account._id,
      operation: 'instagram_profile',
      idempotencyKey: 'phase-1f2-instagram-profile-again',
      maxApprovedUsd: 0.1,
      actorId: adminId,
      retryAuthorizationKey: PHASE_1F2.authorizationKey,
    });
    assert.equal(again.code, 'duplicate_operation');
    const contentEarly = await engine.createExecution({
      creatorId: creator._id,
      accountId: account._id,
      operation: 'instagram_content',
      idempotencyKey: PHASE_1F2.contentIdempotencyKey,
      resultsLimit: 5,
      maxApprovedUsd: 0.4,
      actorId: adminId,
      retryAuthorizationKey: PHASE_1F2.authorizationKey,
    });
    assert.equal(contentEarly.code, 'duplicate_operation');
    await UgcProviderExecution.updateOne({ _id: profile.execution._id }, { $set: { status: 'succeeded' } });
    const content = await engine.createExecution({
      creatorId: creator._id,
      accountId: account._id,
      operation: 'instagram_content',
      idempotencyKey: PHASE_1F2.contentIdempotencyKey,
      resultsLimit: 5,
      maxApprovedUsd: 0.4,
      actorId: adminId,
      retryAuthorizationKey: PHASE_1F2.authorizationKey,
    });
    assert.equal(content.ok, true);
    const original = await UgcProviderExecution.findById(profileId).lean();
    assert.equal(original.actualUsd, null);
    assert.equal(original.chargeState, 'unknown');
    assert.equal(original.budgetStatus, 'unsettled');
    const day = await mongoose.connection.collection('ugc_budget_days').findOne({ provider: 'instagram-data-api/instagram-scraper' });
    assert.ok(Math.abs(day.reservedUsd - 0.5) < 1e-9);
  });

  test('a later provider usage total revises only that settled charge', async () => {
    const { creator, account } = await seed('instagram', 'instagram:handle:charge-revision');
    const { reviseSettledCharge } = require('../services/ugc/execution/budget');
    const executionId = new mongoose.Types.ObjectId();
    await UgcProviderExecution.create({
      _id: executionId,
      creatorId: creator._id,
      accountId: account._id,
      platform: 'instagram',
      provider: 'instagram-data-api/instagram-scraper',
      operation: 'instagram_profile',
      idempotencyKey: 'charge-revision-profile',
      estimatedUsd: 0.001193,
      estimatedQuotaUnits: 0,
      maxApprovedUsd: 0.1,
      reservedUsd: 0.1,
      actualUsd: 0.0005,
      chargeState: 'known',
      budgetStatus: 'settled',
      status: 'succeeded',
      providerRunId: 'run-final',
      request: { profileUrl: account.canonicalProfileUrl },
      createdBy: adminId,
      updatedBy: adminId,
    });
    await mongoose.connection.collection('ugc_budget_days').insertOne({
      dayKey: '2026-12-02',
      provider: 'instagram-data-api/instagram-scraper',
      limitUsd: 1,
      limitQuota: 3,
      reservedUsd: 0.5,
      settledUsd: 0.0005,
      reservedQuota: 0,
      consumedQuota: 0,
      executionIds: [executionId],
      settledExecutionIds: [executionId],
      unsettledExecutionIds: [],
      spendingRestricted: false,
    });
    const revised = await reviseSettledCharge({
      allowLegacy: true,
      dayKey: '2026-12-02',
      provider: 'instagram-data-api/instagram-scraper',
      executionId,
      previousActualUsd: 0.0005,
      revisedActualUsd: 0.001193,
      maxApprovedUsd: 0.1,
    });
    assert.equal(revised.ok, true);
    assert.equal(revised.execution.actualUsd, 0.001193);
    assert.ok(Math.abs(revised.day.settledUsd - 0.001193) < 1e-9);
    assert.ok(Math.abs(revised.day.reservedUsd - 0.5) < 1e-9);
    const over = await reviseSettledCharge({
      allowLegacy: true,
      dayKey: '2026-12-02',
      provider: 'instagram-data-api/instagram-scraper',
      executionId,
      previousActualUsd: 0.001193,
      revisedActualUsd: 0.2,
      maxApprovedUsd: 0.1,
    });
    assert.equal(over.ok, false);
    assert.equal(over.code, 'budget_restriction');
  });
});
