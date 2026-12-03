'use strict';

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');
const UgcCreator = require('../models/UgcCreator');
const UgcCreatorAccount = require('../models/UgcCreatorAccount');
const UgcProviderExecution = require('../models/UgcProviderExecution');
const { createInstagramAdapter } = require('../services/ugc/providers/instagram/adapter');
const { createYouTubeAdapter } = require('../services/ugc/providers/youtube/adapter');
const { createLiveExecutionEngine } = require('../services/ugc/execution/live');
const { PLAN, assertApprovedTarget, assertApprovedOperation, assertApprovedCap } = require('../services/ugc/validation/plan');
const { authorizeLive } = require('../services/ugc/validation/authorize');
const { verifyRequiredIndexes } = require('../services/ugc/validation/indexes');
const { createValidationTransport } = require('../services/ugc/validation/transport');
const { buildExecutionReport } = require('../services/ugc/validation/report');
const { prepareIndexes, reservePlan, engineFor } = require('../services/ugc/validation/runner');

const APPROVED = {
  UGC_VALIDATION_AUTHORIZATION: 'approved',
  UGC_ENABLED: 'true',
  UGC_PROVIDER_EXECUTION_ENABLED: 'true',
  UGC_VALIDATION_YOUTUBE_PROJECT_QUOTA_VERIFIED: 'true',
  UGC_INSTAGRAM_PRIMARY_ACTOR: PLAN.actor,
  UGC_VALIDATION_DAILY_LIMIT_USD: '0.50',
  UGC_VALIDATION_DAILY_QUOTA_UNITS: '3',
  APIFY_API_TOKEN: 'apify-test-token',
  YOUTUBE_API_KEY: 'youtube-test-key',
  MONGODB_URI: 'mongodb://127.0.0.1:27017/ugc_validation',
};

describe('UGC live validation preparation', { timeout: 180000, concurrency: 1 }, () => {
  let mongo;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_validation_test', autoIndex: false });
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  test('dry-run reserves the approved plan and makes no provider request', async () => {
    const requests = [];
    const guard = async () => {
      requests.push('request');
      throw new Error('dry_run_transport');
    };
    const indexes = await prepareIndexes(mongoose.connection.db);
    assert.equal(indexes.ok, true);
    assert.equal(indexes.names.includes('ugc_executions_idempotency'), true);
    assert.equal(indexes.names.includes('ugc_executions_active_operation'), true);
    assert.equal(indexes.names.includes('ugc_executions_provider_run'), true);
    assert.equal(indexes.names.includes('ugc_budget_days_provider'), true);
    assert.equal(indexes.names.includes('ugc_accounts_platform_normalized_key'), true);
    assert.equal(indexes.names.includes('ugc_accounts_platform_verified_id'), true);
    assert.equal(indexes.names.includes('ugc_content_platform_id'), true);
    assert.equal(indexes.names.includes('ugc_content_snapshots_execution'), true);
    const engine = engineFor({
      instagram: createInstagramAdapter({ request: guard }),
      youtube: createYouTubeAdapter({ request: guard }),
    }, []);
    const actorId = new mongoose.Types.ObjectId();
    const reserved = await reservePlan(engine, actorId);
    assert.equal(reserved.ok, true);
    const again = await reservePlan(engine, actorId);
    assert.equal(again.ok, true);
    assert.equal(String(again.executions[0]._id), String(reserved.executions[0]._id));
    const reports = [];
    for (const execution of reserved.executions) {
      const current = await engine.readExecution(execution._id);
      reports.push(buildExecutionReport(current, { outcome: 'not_run' }, []));
    }
    assert.equal(requests.length, 0);
    assert.deepEqual(reports.map((report) => report.operation), ['instagram_profile', 'instagram_content', 'youtube_metadata']);
    assert.equal(reports[0].status, 'queued');
    assert.equal(reports[0].providerRunId, null);
    assert.equal(reports[0].actualUsd, null);
    assert.equal(reports[0].reservedUsd, 0.1);
    assert.equal(reports[1].reservedUsd, 0.4);
    assert.equal(reports[2].reservedUsd, 0);
    assert.equal(reports[0].identity.outcome, 'not_run');
    assert.equal(reports.every((report) => report.normalization === 'not_collected'), true);
  });

  test('live approval, targets, caps, and operations fail closed', () => {
    assert.equal(authorizeLive({}).code, 'approval_required');
    assert.equal(authorizeLive({ ...APPROVED, APIFY_API_TOKEN: '' }).code, 'approval_required');
    assert.equal(authorizeLive({ ...APPROVED, UGC_VALIDATION_AUTHORIZATION: 'yes' }).code, 'approval_required');
    assert.equal(authorizeLive({ ...APPROVED, UGC_VALIDATION_DAILY_LIMIT_USD: '5' }).code, 'approval_required');
    assert.equal(authorizeLive({ ...APPROVED, UGC_VALIDATION_YOUTUBE_PROJECT_QUOTA_VERIFIED: 'false' }).code, 'approval_required');
    assert.equal(authorizeLive({ ...APPROVED, MONGODB_URI: 'mongodb+srv://cluster.example/prod' }).code, 'remote_refused');
    assert.equal(authorizeLive(APPROVED).ok, true);
    assert.equal(assertApprovedTarget('instagram', 'https://www.instagram.com/other/').code, 'invalid_target');
    assert.equal(assertApprovedOperation('youtube_uploads').code, 'unauthorized_operation');
    assert.equal(assertApprovedCap('instagram_profile', 1).code, 'budget_restriction');
    assert.equal(assertApprovedCap('instagram_content', PLAN.contentCapUsd).ok, true);
  });

  test('the live transport rejects unauthorized calls and paths outside the plan', async () => {
    assert.throws(
      () => createValidationTransport({ authorization: { ok: false, live: false }, env: APPROVED }),
      (err) => err.code === 'provider_execution_disabled'
    );
    let fetches = 0;
    const transport = createValidationTransport({
      authorization: { ok: true, live: true },
      env: APPROVED,
      fetchImpl: async () => {
        fetches += 1;
        return { status: 200, headers: { get: () => null }, text: async () => '{}' };
      },
    });
    await assert.rejects(
      () => transport.youtubeRequest({ method: 'GET', path: '/youtube/v3/search', query: { part: 'snippet' } }),
      (err) => err.code === 'unauthorized_operation'
    );
    await assert.rejects(
      () => transport.instagramRequest({ method: 'POST', path: '/acts/apify~instagram-scraper/runs', body: {} }),
      (err) => err.code === 'unauthorized_operation'
    );
    await assert.rejects(
      () => transport.youtubeRequest({ method: 'GET', path: '/youtube/v3/channels', query: { key: APPROVED.YOUTUBE_API_KEY } }),
      (err) => err.code === 'unauthorized_operation'
    );
    assert.equal(fetches, 0);
    const response = await transport.youtubeRequest({
      method: 'GET',
      path: '/youtube/v3/channels',
      query: { part: 'snippet', forHandle: '@adityamusic' },
    });
    assert.equal(response.status, 200);
    assert.equal(fetches, 1);
    let postedHeaders = null;
    const posting = createValidationTransport({
      authorization: { ok: true, live: true },
      env: APPROVED,
      fetchImpl: async (url, init) => {
        postedHeaders = init.headers;
        return { status: 200, headers: { get: () => null }, text: async () => '{"data":{}}' };
      },
    });
    await posting.instagramRequest({
      method: 'POST',
      path: '/acts/instagram-data-api~instagram-scraper/runs',
      body: { directUrls: [PLAN.instagramProfileUrl], resultsType: 'details' },
    });
    assert.equal(postedHeaders['Content-Type'], 'application/json');
    assert.equal(String(postedHeaders.Authorization).includes(APPROVED.APIFY_API_TOKEN), true);
  });

  test('missing indexes are reported before execution and secrets stay out of reports', async () => {
    const bare = mongoose.connection.useDb('ugc_validation_bare');
    const missing = await verifyRequiredIndexes(bare.db);
    assert.equal(missing.ok, false);
    assert.equal(missing.missing.includes('ugc_executions_idempotency'), true);
    const report = buildExecutionReport({
      _id: new mongoose.Types.ObjectId(),
      provider: PLAN.actor,
      operation: 'instagram_profile',
      status: 'failed',
      providerRunId: null,
      estimatedUsd: 0.001193,
      reservedUsd: 0.1,
      actualUsd: null,
      chargeState: 'unknown',
      quotaProject: 'unverified',
      error: { code: 'provider_failure', message: `bearer ${APPROVED.APIFY_API_TOKEN} failed at https://api.apify.com/v2/acts` },
      result: null,
      platform: 'instagram',
    }, { outcome: 'not_run' }, [APPROVED.APIFY_API_TOKEN]);
    assert.equal(report.error.message.includes(APPROVED.APIFY_API_TOKEN), false);
    assert.equal(report.error.message.includes('https://'), false);
    assert.throws(
      () => createLiveExecutionEngine({ UGC_ENABLED: 'true', UGC_PROVIDER_EXECUTION_ENABLED: 'true' }),
      (err) => err.code === 'provider_execution_disabled'
    );
    await UgcCreator.deleteMany({});
    await UgcCreatorAccount.deleteMany({});
    await UgcProviderExecution.deleteMany({});
  });
});
