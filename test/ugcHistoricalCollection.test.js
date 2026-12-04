'use strict';

process.env.ADMIN_JWT_SECRET = 'ugc-historical-test-secret';
delete process.env.UGC_ENABLED;

const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const jwt = require('jsonwebtoken');
const express = require('express');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');
const Admin = require('../models/Admin');
const UgcCreator = require('../models/UgcCreator');
const UgcCreatorAccount = require('../models/UgcCreatorAccount');
const UgcContent = require('../models/UgcContent');
const UgcContentAssociation = require('../models/UgcContentAssociation');
const UgcProviderExecution = require('../models/UgcProviderExecution');
const UgcHistoricalCollection = require('../models/UgcHistoricalCollection');
const UgcBudgetDay = require('../models/UgcBudgetDay');
const UgcIngestion = require('../models/UgcIngestion');
const UgcClassificationAttempt = require('../models/UgcClassificationAttempt');
const ugcAdminRoutes = require('../routes/ugcAdminRoutes');
const { registerInfluencer } = require('../services/ugc/onboarding/registration');
const { applyVerifiedIdentity } = require('../services/ugc/onboarding/verification');
const { createInstagramAdapter, PRIMARY_ACTOR } = require('../services/ugc/providers/instagram/adapter');
const { createExecutionEngine } = require('../services/ugc/execution/engine');
const { issueOperatorGrant } = require('../services/ugc/operations/permissions');
const { PROTECTED_ACCOUNT_ID } = require('../services/ugc/onboarding/protection');
const { presentInstagramItem } = require('../services/ugc/normalizers/instagram');
const { persistContentItem } = require('../services/ugc/persistence/ingest');
const {
  prepareHistoricalCollection,
  approveHistoricalCollection,
  cancelHistoricalCollection,
  readHistoricalCollection,
  setInitialCollectionMode,
} = require('../services/ugc/historical/service');
const { advanceHistoricalCollections } = require('../services/ugc/historical/worker');
const { estimateCollection, planNextBatch } = require('../services/ugc/historical/estimate');
const { describeCoverage } = require('../services/ugc/historical/present');
const { evaluateFinancialReadiness } = require('../services/ugc/execution/financialLimits');
const { providerExposure } = require('../services/ugc/historical/service');
const { LEDGER_PROVIDER } = require('../services/ugc/historical/constants');
const { handleDispatchRequest, setScheduledSimulation } = require('../services/ugc/sync/scheduledHttp');

const admins = new Map();
const originalFindById = Admin.findById;
Admin.findById = (id) => Promise.resolve(admins.get(String(id)) || null);

function makeAdmin(sectionAccess) {
  const admin = { _id: new mongoose.Types.ObjectId(), isSuperAdmin: false, sectionAccess };
  admins.set(String(admin._id), admin);
  return admin;
}

const operator = makeAdmin(['ugc']);
const DAY = 86400000;
let runCounter = 0;
const START = Date.parse('2026-11-30T12:00:00.000Z');

function preflight(remainingUsd = 4.5) {
  return {
    planId: 'FREE',
    isPaying: false,
    monthlyBasePriceUsd: 0,
    includedCreditsUsd: 5,
    usageCeilingUsd: 5,
    usageUsd: Number((5 - remainingUsd).toFixed(6)),
    remainingUsd,
    activeRunCount: 0,
    pricingModel: 'PAY_PER_EVENT',
    userId: 'fixture-account',
  };
}

function financial(remaining = 4.5) {
  return { preflight: preflight(remaining), expectedAccountId: 'fixture-account' };
}

function readPreflight(remaining = 4.5) {
  return async () => ({ ok: true, snapshot: preflight(remaining), expectedAccountId: 'fixture-account' });
}

/** A public feed, newest first, one post per day. Every Nth post belongs to a collaborator account. */
function makeFeed(count, { ownerId = '17841400000000001', collaboratorEvery = 0, sameInstant = false, pinFirst = false } = {}) {
  return Array.from({ length: count }, (_, index) => {
    const id = `post-${String(index).padStart(4, '0')}`;
    const collaborator = collaboratorEvery > 0 && index % collaboratorEvery === collaboratorEvery - 1;
    let timestamp = sameInstant ? new Date(START).toISOString() : new Date(START - index * DAY).toISOString();
    if (pinFirst && index === 0) timestamp = '2020-01-01T00:00:00.000Z';
    return {
      id,
      type: index % 3 === 0 ? 'Video' : 'Image',
      ownerId: collaborator ? '17841499999999999' : ownerId,
      ownerUsername: collaborator ? 'collab.partner' : 'hist.creator',
      caption: `Post number ${index} #study`,
      likesCount: index + 1,
      commentsCount: 2,
      timestamp,
      url: `https://www.instagram.com/p/${id}/`,
      displayUrl: `https://cdn.example.test/${id}.jpg`,
    };
  });
}

/** A fake Apify transport that honours the actor input exactly as the real actor documents it. */
function makeProvider(feed) {
  const state = { posts: [], runs: new Map(), count: 0, failNext: null };
  const request = async (options) => {
    if (options.method === 'POST') {
      state.posts.push({ query: options.query || {}, body: options.body });
      if (state.failNext === 'timeout') {
        state.failNext = null;
        throw Object.assign(new Error('socket timeout'), { code: 'network_timeout' });
      }
      const body = options.body || {};
      let items = feed.slice();
      if (body.onlyPostsOlderThan) {
        const cutoff = Date.parse(`${body.onlyPostsOlderThan}T00:00:00.000Z`);
        items = items.filter((item) => Date.parse(item.timestamp) < cutoff);
      }
      const maxItems = Number((options.query || {}).maxItems);
      items = items.slice(0, Math.min(Number(body.resultsLimit), Number.isFinite(maxItems) ? maxItems : Infinity));
      state.count += 1;
      runCounter += 1;
      const id = `run-${runCounter}`;
      state.runs.set(id, items);
      return {
        status: 201,
        body: {
          data: {
            id,
            status: 'SUCCEEDED',
            defaultDatasetId: `dataset-${id}`,
            usageTotalUsd: Number((0.0005 + 0.000308 * items.length).toFixed(6)),
          },
        },
      };
    }
    const match = String(options.path).match(/dataset-(run-\d+)/);
    return { status: 200, body: match ? state.runs.get(match[1]) || [] : [] };
  };
  return { state, request };
}

let mongo;
let provider;
let engine;
let accountSeq = 0;

function buildEngine(feed, options = {}) {
  provider = makeProvider(feed);
  const instagram = createInstagramAdapter({ request: provider.request, ...options.adapter });
  engine = createExecutionEngine({
    dailyLimitUsd: 2,
    dailyQuotaUnits: 0,
    instagram,
    invocationBudgetMs: 25000,
    ...options.engine,
  });
  return engine;
}

async function verifiedAccount({ posts = 250, name, platformId = '17841400000000001' } = {}) {
  accountSeq += 1;
  const handle = name || `hist.creator${accountSeq}`;
  const created = await registerInfluencer(operator._id, { identity: handle, displayName: handle });
  assert.equal(created.ok, true);
  const verified = await applyVerifiedIdentity(operator._id, created.account.id, {
    platformAccountId: platformId,
    username: handle,
    followers: 500,
    posts,
  });
  assert.equal(verified.ok, true, JSON.stringify(verified));
  return created.account.id;
}

let tickClock = Date.now();
function nextTickAt() {
  return new Date(tickClock + 6 * 60 * 1000);
}
function tick(overrides = {}) {
  tickClock += 6 * 60 * 1000;
  return advanceHistoricalCollections({
    engine,
    env: process.env,
    now: new Date(tickClock),
    financial: financial(),
    budgetMs: 20000,
    maxSteps: 12,
    ...overrides,
  });
}

async function runToEnd(maxTicks = 12) {
  for (let index = 0; index < maxTicks; index += 1) {
    const result = await tick();
    const active = await UgcHistoricalCollection.countDocuments({ status: { $in: ['authorized', 'queued', 'collecting', 'ingesting'] } });
    if (!active) return result;
  }
  return null;
}

async function prepareAndApprove(accountId, { amount, acceptPartial = false } = {}) {
  const prepared = await prepareHistoricalCollection(operator._id, accountId, { readPreflight: readPreflight() });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  assert.equal(prepared.collection.status, 'awaiting_cost_approval');
  const estimate = prepared.collection.estimate;
  const approved = await approveHistoricalCollection(
    operator._id,
    accountId,
    {
      confirmed: true,
      maxAuthorizedUsd: amount == null ? estimate.recommendedAuthorizationUsd : amount,
      estimateFingerprint: estimate.fingerprint,
      acceptPartial,
    },
    { readPreflight: readPreflight() }
  );
  return { prepared, approved };
}

async function job() {
  return UgcHistoricalCollection.findOne({}).sort({ createdAt: -1 }).lean();
}

describe('UGC optional historical collection', { timeout: 240000, concurrency: 1 }, () => {
  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_scheduled_sync' });
  });

  after(async () => {
    Admin.findById = originalFindById;
    delete process.env.UGC_ENABLED;
    delete process.env.UGC_HISTORICAL_COLLECTION_ENABLED;
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  beforeEach(async () => {
    process.env.UGC_ENABLED = 'true';
    process.env.UGC_HISTORICAL_COLLECTION_ENABLED = 'true';
    delete process.env.UGC_EMERGENCY_PAUSE;
    await mongoose.connection.db.dropDatabase();
    await Promise.all([
      UgcCreator.createIndexes(),
      UgcCreatorAccount.createIndexes(),
      UgcContent.createIndexes(),
      UgcContentAssociation.createIndexes(),
      UgcProviderExecution.createIndexes(),
      UgcHistoricalCollection.createIndexes(),
      UgcBudgetDay.createIndexes(),
      UgcIngestion.createIndexes(),
    ]);
    await issueOperatorGrant({ adminId: operator._id, issuedBy: operator._id, permissions: ['manage_creators', 'verify_accounts', 'request_synchronization', 'manage_schedules'] });
    buildEngine(makeFeed(250));
  });

  test('registration defaults to the latest five and choosing an option sends nothing to the provider', async () => {
    const accountId = await verifiedAccount();
    const account = await UgcCreatorAccount.findById(accountId).lean();
    assert.equal(account.initialCollectionMode, 'latest_five');
    const registerOnly = await setInitialCollectionMode(operator._id, accountId, 'register_only');
    assert.equal(registerOnly.ok, true);
    assert.equal(registerOnly.providerRequests, 0);
    assert.equal((await UgcCreatorAccount.findById(accountId).lean()).initialCollectionMode, 'register_only');
    assert.equal(await UgcHistoricalCollection.countDocuments({}), 0);
    const invalid = await setInitialCollectionMode(operator._id, accountId, 'everything');
    assert.equal(invalid.code, 'invalid_mode');
    const read = await readHistoricalCollection(accountId);
    assert.equal(read.providerRequests, 0);
    assert.equal(read.collection, null);
    assert.equal(provider.state.posts.length, 0);
    assert.equal(await UgcProviderExecution.countDocuments({}), 0);
  });

  test('stays unavailable until the historical flag is on, and honours the emergency pause', async () => {
    const accountId = await verifiedAccount();
    delete process.env.UGC_HISTORICAL_COLLECTION_ENABLED;
    const off = await prepareHistoricalCollection(operator._id, accountId, { readPreflight: readPreflight() });
    assert.equal(off.ok, false);
    assert.equal(off.code, 'historical_collection_not_activated');
    assert.equal(await UgcHistoricalCollection.countDocuments({}), 0);
    const worker = await advanceHistoricalCollections({ engine, env: process.env, financial: financial() });
    assert.equal(worker.processed, 0);
    process.env.UGC_HISTORICAL_COLLECTION_ENABLED = 'true';
    process.env.UGC_EMERGENCY_PAUSE = 'true';
    const paused = await prepareHistoricalCollection(operator._id, accountId, { readPreflight: readPreflight() });
    assert.equal(paused.ok, false);
    assert.equal(provider.state.posts.length, 0);
  });

  test('requires verification first, then shows the provider-reported count, scope, cost and free credit without a request', async () => {
    const created = await registerInfluencer(operator._id, { identity: 'unverified.hist', displayName: 'Unverified' });
    const waiting = await prepareHistoricalCollection(operator._id, created.account.id, { readPreflight: readPreflight() });
    assert.equal(waiting.collection.status, 'awaiting_verification');
    assert.equal(waiting.collection.estimate, null);
    const refused = await approveHistoricalCollection(operator._id, created.account.id, { confirmed: true, maxAuthorizedUsd: 0.5, estimateFingerprint: 'x' }, { readPreflight: readPreflight() });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'identity_unverified');
    await applyVerifiedIdentity(operator._id, created.account.id, { platformAccountId: '17841400000000001', username: 'unverified.hist', posts: 250 });
    const read = await readHistoricalCollection(created.account.id);
    assert.equal(read.collection.status, 'awaiting_cost_approval');
    assert.equal(read.collection.providerReportedPosts, 250);
    assert.equal(read.collection.estimate.batches, 3);
    assert.ok(read.collection.estimate.estimatedUsd > 0);
    assert.ok(read.collection.estimate.recommendedAuthorizationUsd >= read.collection.estimate.estimatedUsd);
    assert.equal(read.providerRequests, 0);
    assert.equal(provider.state.posts.length, 0);
    assert.equal(await UgcProviderExecution.countDocuments({}), 0);
  });

  test('prepares an estimate from the reported count and reads the free credit without starting collection', async () => {
    const accountId = await verifiedAccount();
    const prepared = await prepareHistoricalCollection(operator._id, accountId, { readPreflight: readPreflight(4.4) });
    assert.equal(prepared.ok, true);
    assert.equal(prepared.providerRequests, 0);
    assert.equal(prepared.collection.status, 'awaiting_cost_approval');
    assert.equal(prepared.collection.credit.remainingUsd, 4.4);
    assert.ok(prepared.collection.estimate.basis);
    assert.equal(provider.state.posts.length, 0);
    assert.equal(await UgcProviderExecution.countDocuments({}), 0);
    const duplicate = await prepareHistoricalCollection(operator._id, accountId, { readPreflight: readPreflight() });
    assert.equal(duplicate.existing, true);
    assert.equal(await UgcHistoricalCollection.countDocuments({ accountId }), 1);
    const none = estimateCollection({ reportedPosts: 0, alreadyCollected: 0 });
    assert.equal(none.ok, false);
    assert.equal(estimateCollection({ reportedPosts: null, alreadyCollected: 0 }).code, 'post_count_unavailable');
  });

  test('approval needs explicit confirmation, a valid amount, the current estimate and verified free credit', async () => {
    const accountId = await verifiedAccount();
    const prepared = await prepareHistoricalCollection(operator._id, accountId, { readPreflight: readPreflight() });
    const estimate = prepared.collection.estimate;
    const base = { confirmed: true, maxAuthorizedUsd: estimate.recommendedAuthorizationUsd, estimateFingerprint: estimate.fingerprint };
    const options = { readPreflight: readPreflight() };
    assert.equal((await approveHistoricalCollection(operator._id, accountId, { ...base, confirmed: false }, options)).code, 'confirmation_required');
    assert.equal((await approveHistoricalCollection(operator._id, accountId, { ...base, maxAuthorizedUsd: 50 }, options)).code, 'invalid_authorization');
    assert.equal((await approveHistoricalCollection(operator._id, accountId, { ...base, maxAuthorizedUsd: 0 }, options)).code, 'invalid_authorization');
    assert.equal((await approveHistoricalCollection(operator._id, accountId, { ...base, estimateFingerprint: 'stale' }, options)).code, 'estimate_changed');
    assert.equal((await approveHistoricalCollection(operator._id, accountId, { ...base, preflight: { remainingUsd: 100 } }, options)).code, 'ignored_client_budget');
    assert.equal((await approveHistoricalCollection(operator._id, accountId, { ...base, remainingUsd: 100 }, options)).code, 'ignored_client_budget');
    const partial = await approveHistoricalCollection(operator._id, accountId, { ...base, maxAuthorizedUsd: 0.02 }, options);
    assert.equal(partial.code, 'authorization_below_estimate');
    const lowCredit = await approveHistoricalCollection(operator._id, accountId, base, { readPreflight: readPreflight(1.1) });
    assert.equal(lowCredit.ok, false);
    assert.equal(lowCredit.code, 'insufficient_free_credit');
    const unread = await approveHistoricalCollection(operator._id, accountId, base, { readPreflight: async () => null });
    assert.equal(unread.code, 'preflight_failed');
    assert.equal((await job()).status, 'awaiting_cost_approval');
    const approved = await approveHistoricalCollection(operator._id, accountId, base, options);
    assert.equal(approved.ok, true);
    assert.equal(approved.collection.status, 'authorized');
    assert.equal(approved.collection.authorization.maxAuthorizedUsd, estimate.recommendedAuthorizationUsd);
    assert.equal(approved.providerRequests, 0);
    assert.equal(provider.state.posts.length, 0);
    assert.equal(await UgcProviderExecution.countDocuments({}), 0);
  });

  test('collects every post in bounded batches, stores each once, and queues each post for genre classification', async () => {
    const accountId = await verifiedAccount();
    const { approved } = await prepareAndApprove(accountId);
    assert.equal(approved.ok, true);
    const ended = await runToEnd();
    assert.ok(ended, 'the collection finished');
    const stored = await job();
    assert.equal(stored.status, 'completed');
    assert.equal(stored.exhausted, true);
    assert.equal(stored.stopReason, 'feed_exhausted');
    const posts = provider.state.posts;
    assert.equal(posts.length, 3);
    for (const call of posts) {
      assert.ok(call.body.resultsLimit <= 100, 'a batch never asks for more than one hundred posts');
      assert.equal(call.body.resultsType, 'posts');
      assert.ok(Number(call.query.maxItems) <= 100);
      assert.ok(Number(call.query.maxTotalChargeUsd) > 0);
    }
    assert.equal(posts[0].body.onlyPostsOlderThan, undefined);
    assert.ok(posts[1].body.onlyPostsOlderThan);
    assert.equal(posts[1].body.skipPinnedPosts, true);
    assert.ok(posts[2].body.onlyPostsOlderThan < posts[1].body.onlyPostsOlderThan);
    const contents = await UgcContent.find({}).lean();
    assert.equal(contents.length, 250);
    assert.equal(new Set(contents.map((row) => row.platformContentId)).size, 250);
    assert.ok(contents.every((row) => row.collectionSource === 'historical_backfill'));
    assert.ok(contents.every((row) => row.permalink && row.permalink.availability === 'present' && String(row.permalink.value).startsWith('https://www.instagram.com/p/')));
    assert.equal(stored.progress.retrievedUnique, 250);
    assert.equal(stored.progress.newlyStored, 250);
    assert.equal(stored.progress.duplicates, 2);
    assert.equal(stored.progress.retrieved, 252);
    assert.equal(stored.progress.batchesCompleted, 3);
    assert.equal(stored.budget.reservedUsd, 0);
    assert.equal(stored.budget.unresolvedUsd, 0);
    const actual = (await UgcProviderExecution.find({}).lean()).reduce((total, row) => total + row.actualUsd, 0);
    assert.ok(Math.abs(stored.budget.spentUsd - actual) < 1e-9);
    assert.ok(stored.budget.spentUsd <= stored.authorization.maxAuthorizedUsd);
    const attempts = await UgcClassificationAttempt.find({}).lean();
    assert.equal(attempts.length, 250);
    assert.ok(attempts.every((row) => row.status === 'awaiting_evidence'));
    assert.ok(attempts.every((row) => row.failureReason === 'historical_video_queue'));
    assert.ok(attempts.every((row) => row.submissionStarted !== true && row.modelCalled !== true));
    const reread = await readHistoricalCollection(accountId);
    assert.equal(reread.collection.status, 'completed');
    assert.match(JSON.stringify(reread.collection.coverage), /fewer|matches|exhausted/i);
  });

  test('keeps the pilot allowance and the provider daily row untouched by using its own ledger', async () => {
    const accountId = await verifiedAccount();
    await prepareAndApprove(accountId);
    await runToEnd();
    const rows = await UgcBudgetDay.find({}).lean();
    assert.ok(rows.every((row) => row.provider === LEDGER_PROVIDER), JSON.stringify(rows.map((row) => row.provider)));
    assert.equal(rows.some((row) => row.provider === PRIMARY_ACTOR), false);
    const spent = rows.reduce((total, row) => total + (row.settledUsd || 0), 0);
    assert.ok(Math.abs(spent - (await job()).budget.spentUsd) < 1e-9);
  });

  test('stores historical posts without media capture, queues them for genre classification, and leaves recurring content eligible', async () => {
    const accountId = await verifiedAccount();
    await prepareAndApprove(accountId);
    await runToEnd();
    const sampleRun = await UgcProviderExecution.findOne({ operation: 'instagram_content_history' }).lean();
    assert.ok(sampleRun.result.content.length > 0);
    assert.ok(sampleRun.result.content.every((item) => item.mediaHandoffStatus === 'not_captured'));
    assert.ok(sampleRun.result.content.every((item) => !item.mediaHandoff || item.mediaHandoff.skipped === true));
    const queued = await UgcClassificationAttempt.find({}).lean();
    assert.ok(queued.length > 0);
    assert.ok(queued.every((row) => row.status === 'awaiting_evidence' && row.submissionStarted !== true && row.modelCalled !== true));
    const account = await UgcCreatorAccount.findById(accountId).lean();
    const normalized = await presentInstagramItem(
      { id: 'live-new-post', type: 'Image', ownerId: account.platformAccountId, ownerUsername: account.handle, caption: 'new', timestamp: new Date().toISOString(), url: 'https://www.instagram.com/p/live-new-post/' },
      PRIMARY_ACTOR,
      new Date().toISOString(),
      { runId: 'recurring-run' }
    );
    const ordinary = await UgcProviderExecution.create({
      creatorId: account.creatorId,
      accountId: account._id,
      platform: 'instagram',
      provider: PRIMARY_ACTOR,
      operation: 'instagram_content',
      idempotencyKey: 'recurring-sample',
      status: 'succeeded',
      estimatedUsd: 0,
      maxApprovedUsd: 0,
      estimatedQuotaUnits: 0,
      chargeState: 'unknown',
      budgetStatus: 'none',
      reservedUsd: 0,
      request: { profileUrl: account.canonicalProfileUrl, resultsLimit: 5 },
      result: { content: [normalized.content] },
      createdBy: operator._id,
      updatedBy: operator._id,
    });
    const persisted = await persistContentItem({ accountId: account._id, sourceExecutionId: ordinary._id, observedAt: new Date(), content: normalized.content });
    const ordinaryContent = await UgcContent.findOne({ platformContentId: 'live-new-post' }).lean();
    assert.equal(ordinaryContent.collectionSource, null, JSON.stringify(persisted));
    assert.notEqual(persisted && persisted.classificationEligibility && persisted.classificationEligibility.reason, 'historical_import');
  });

  test('refuses a historical request that is not bound to an authorized collection or exceeds the batch ceiling', async () => {
    const accountId = await verifiedAccount();
    const account = await UgcCreatorAccount.findById(accountId).lean();
    const base = {
      operation: 'instagram_content_history',
      creatorId: account.creatorId,
      accountId: account._id,
      actorId: operator._id,
      maxApprovedUsd: 0.05,
      idempotencyKey: 'unbound-history',
      resultsLimit: 100,
      trackedAccountId: account.platformAccountId,
    };
    const unbound = await engine.createExecution(base);
    assert.equal(unbound.ok, false);
    assert.equal(unbound.code, 'historical_authorization_required');
    const tooMany = await engine.createExecution({ ...base, idempotencyKey: 'too-many', resultsLimit: 101 });
    assert.equal(tooMany.ok, false);
    const ordinary = await engine.createExecution({ ...base, operation: 'instagram_content', idempotencyKey: 'six-posts', resultsLimit: 6, olderThanDate: '2026-01-01' });
    assert.equal(ordinary.ok, false);
    const sixOrdinary = await engine.createExecution({ ...base, operation: 'instagram_content', idempotencyKey: 'six-ordinary', resultsLimit: 6 });
    assert.equal(sixOrdinary.ok, false);
    assert.equal(provider.state.posts.length, 0);
  });

  test('stops at the authorized amount, keeps partial results and never exceeds the budget', async () => {
    buildEngine(makeFeed(500));
    const accountId = await verifiedAccount({ posts: 500 });
    const { approved } = await prepareAndApprove(accountId, { amount: 0.05, acceptPartial: true });
    assert.equal(approved.ok, true);
    await runToEnd(30);
    const stored = await job();
    assert.equal(stored.status, 'budget_exhausted');
    assert.equal(stored.exhausted, false);
    assert.ok(stored.progress.retrievedUnique > 0 && stored.progress.retrievedUnique < 500);
    assert.ok(stored.budget.spentUsd + stored.budget.unresolvedUsd + stored.budget.reservedUsd <= 0.05 + 1e-9);
    assert.equal(stored.budget.reservedUsd, 0);
    assert.equal(await UgcContent.countDocuments({}), stored.progress.retrievedUnique);
    for (const call of provider.state.posts) assert.ok(Number(call.query.maxTotalChargeUsd) <= 0.05);
    const read = await readHistoricalCollection(accountId);
    assert.notEqual(read.collection.coverage.state, 'exhausted_matches_reported');
    assert.ok(read.collection.coverage.message.length > 10);
  });

  test('does not start a batch when free credit no longer covers it or another execution is active', async () => {
    const accountId = await verifiedAccount();
    await prepareAndApprove(accountId);
    const low = await tick({ financial: financial(1.01) });
    assert.equal(provider.state.posts.length, 0);
    assert.equal(low.results[0].status, 'budget_exhausted');
    assert.equal((await job()).stopReason, 'free_credit_exhausted');

    const second = await verifiedAccount({ name: 'second.creator', platformId: '17841400000000002' });
    await UgcProviderExecution.create({
      creatorId: (await UgcCreatorAccount.findById(second).lean()).creatorId,
      accountId: second,
      platform: 'instagram',
      provider: PRIMARY_ACTOR,
      operation: 'instagram_profile',
      idempotencyKey: 'busy-profile',
      status: 'running',
      estimatedUsd: 0.001,
      maxApprovedUsd: 0.001,
      estimatedQuotaUnits: 0,
      chargeState: 'unknown',
      budgetStatus: 'reserved',
      reservedUsd: 0.001,
      request: { profileUrl: 'https://www.instagram.com/second.creator/' },
      createdBy: operator._id,
      updatedBy: operator._id,
    });
    await prepareAndApprove(second);
    const waiting = await tick({ jobId: (await UgcHistoricalCollection.findOne({ accountId: second }).lean())._id });
    assert.equal(waiting.results[0].outcome, 'waiting');
    assert.equal(provider.state.posts.length, 0);
  });

  test('cancelling before the first batch sends nothing, and cancelling later keeps what was stored', async () => {
    const accountId = await verifiedAccount();
    await prepareAndApprove(accountId);
    const cancelled = await cancelHistoricalCollection(operator._id, accountId);
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.cancelled, true);
    assert.equal((await job()).status, 'cancelled');
    assert.equal(provider.state.posts.length, 0);
    assert.equal((await tick()).processed, 0);

    const other = await verifiedAccount({ name: 'later.cancel', platformId: '17841400000000003' });
    await prepareAndApprove(other);
    await tick({ maxSteps: 1 });
    assert.equal(provider.state.posts.length, 1);
    const later = await cancelHistoricalCollection(operator._id, other);
    assert.equal(later.ok, true);
    const final = await UgcHistoricalCollection.findOne({ accountId: other }).lean();
    assert.equal(final.status, 'cancelled');
    assert.equal(final.progress.retrievedUnique, 100);
    assert.equal(await UgcContent.countDocuments({}), 100);
    await tick();
    assert.equal(provider.state.posts.length, 1, 'no further batch after cancellation');
  });

  test('a batch already with the provider finishes and is stored before a cancellation takes effect', async () => {
    const accountId = await verifiedAccount();
    await prepareAndApprove(accountId);
    const flaky = { ...engine, submitExecution: async () => { throw new Error('process_stopped'); } };
    await tick({ engine: flaky });
    const interrupted = await job();
    assert.ok(interrupted.currentChunk && interrupted.currentChunk.executionId, 'the reserved batch is recorded');
    const requested = await cancelHistoricalCollection(operator._id, accountId);
    assert.equal(requested.cancelRequested, true);
    assert.equal(requested.cancelled, false);
    await tick();
    const stored = await job();
    assert.equal(stored.status, 'cancelled');
    assert.equal(stored.progress.retrievedUnique, 100);
    assert.equal(provider.state.posts.length, 1);
    assert.equal(stored.budget.reservedUsd, 0);
  });

  test('recovers after an interrupted submission without a second request or a double reservation', async () => {
    const accountId = await verifiedAccount();
    await prepareAndApprove(accountId);
    const flaky = { ...engine, submitExecution: async () => { throw new Error('process_stopped'); } };
    await tick({ engine: flaky });
    assert.equal(provider.state.posts.length, 0);
    const interrupted = await job();
    assert.equal(interrupted.budget.reservedUsd, interrupted.currentChunk.capUsd);
    assert.equal(await UgcProviderExecution.countDocuments({ operation: 'instagram_content_history' }), 1);
    await runToEnd();
    const stored = await job();
    assert.equal(stored.status, 'completed');
    assert.equal(stored.progress.retrievedUnique, 250);
    assert.equal(provider.state.posts.length, 3);
    assert.equal(await UgcProviderExecution.countDocuments({ operation: 'instagram_content_history' }), 3);
    assert.equal(stored.budget.reservedUsd, 0);
  });

  test('an ambiguous submission is never resubmitted and its cap stays reserved as unresolved', async () => {
    const accountId = await verifiedAccount();
    await prepareAndApprove(accountId);
    provider.state.failNext = 'timeout';
    await tick({ maxSteps: 1 });
    const stored = await job();
    assert.equal(provider.state.posts.length, 1);
    assert.equal(stored.status, 'failed');
    assert.equal(stored.stopReason, 'ambiguous_submission');
    assert.ok(stored.budget.unresolvedUsd > 0);
    assert.equal(stored.budget.reservedUsd, 0);
    await tick();
    await tick();
    assert.equal(provider.state.posts.length, 1, 'no blind resubmission');
    const blocked = await prepareHistoricalCollection(operator._id, accountId, { readPreflight: readPreflight() });
    assert.equal(blocked.ok, true);
    const retry = await approveHistoricalCollection(
      operator._id,
      accountId,
      { confirmed: true, maxAuthorizedUsd: blocked.collection.estimate.recommendedAuthorizationUsd, estimateFingerprint: blocked.collection.estimate.fingerprint },
      { readPreflight: readPreflight() }
    );
    assert.equal(retry.ok, true);
    await tick();
    assert.equal(provider.state.posts.length, 1, 'the unresolved charge blocks another batch for this account');
  });

  test('resumes from the saved checkpoint instead of starting over', async () => {
    const accountId = await verifiedAccount();
    await prepareAndApprove(accountId);
    await tick({ maxSteps: 1 });
    await cancelHistoricalCollection(operator._id, accountId);
    const cancelled = await job();
    assert.equal(cancelled.status, 'cancelled');
    assert.ok(cancelled.checkpoint.olderThanDate);
    const resumed = await prepareHistoricalCollection(operator._id, accountId, { readPreflight: readPreflight() });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.collection.resumedFromId, String(cancelled._id));
    assert.equal(resumed.collection.checkpoint.olderThanDate, cancelled.checkpoint.olderThanDate);
    const approved = await approveHistoricalCollection(
      operator._id,
      accountId,
      { confirmed: true, maxAuthorizedUsd: resumed.collection.estimate.recommendedAuthorizationUsd, estimateFingerprint: resumed.collection.estimate.fingerprint, acceptPartial: true },
      { readPreflight: readPreflight() }
    );
    assert.equal(approved.ok, true);
    await runToEnd();
    const second = await job();
    assert.equal(second.status, 'completed');
    assert.equal(provider.state.posts[1].body.onlyPostsOlderThan, cancelled.checkpoint.olderThanDate);
    assert.ok(provider.state.posts.slice(1).every((call) => call.body.onlyPostsOlderThan), 'resume does not pay for the first batch again');
    assert.equal(await UgcContent.countDocuments({}), 250);
    const ids = new Set((await UgcContent.find({}).select('platformContentId').lean()).map((row) => row.platformContentId));
    assert.equal(ids.size, 250);
  });

  test('keeps collaborator ownership and counts collaborator posts without creating duplicates', async () => {
    buildEngine(makeFeed(60, { collaboratorEvery: 4 }));
    const accountId = await verifiedAccount({ posts: 60 });
    await prepareAndApprove(accountId);
    await runToEnd();
    const stored = await job();
    assert.equal(stored.status, 'completed');
    assert.equal(await UgcContent.countDocuments({}), 60);
    assert.equal(stored.progress.collaboratorContent, 15);
    const collaborators = await UgcContentAssociation.countDocuments({ accountId, relationship: 'collaborator' });
    assert.equal(collaborators, 15);
    assert.equal(await UgcContentAssociation.countDocuments({ accountId }), 60);
  });

  test('a rerun over already stored posts adds nothing and reports them as previously existing', async () => {
    const accountId = await verifiedAccount({ posts: 40 });
    buildEngine(makeFeed(40));
    await prepareAndApprove(accountId);
    await runToEnd();
    assert.equal(await UgcContent.countDocuments({}), 40);
    const first = await job();
    await UgcCreatorAccount.updateOne({ _id: accountId }, { $set: { initialCollectionMode: 'historical' } });
    buildEngine(makeFeed(40));
    const again = await prepareAndApprove(accountId);
    assert.equal(again.approved.ok, true);
    await runToEnd();
    const second = await job();
    assert.notEqual(String(second._id), String(first._id));
    assert.equal(await UgcContent.countDocuments({}), 40);
    assert.equal(second.progress.newlyStored, 0);
    assert.equal(second.progress.previouslyExisting, 40);
    const reread = await readHistoricalCollection(accountId);
    assert.equal(reread.collection.progress.newlyStored, 0);
  });

  test('a post stored earlier without a queue attempt joins the genre queue when a historical collection finds it again', async () => {
    const accountId = await verifiedAccount({ posts: 12 });
    buildEngine(makeFeed(12));
    await prepareAndApprove(accountId);
    await runToEnd();
    assert.equal(await UgcClassificationAttempt.countDocuments({}), 12);
    // Simulate posts stored by an earlier fetch: stored, tagged as ordinary content, and never queued.
    await UgcClassificationAttempt.deleteMany({});
    await UgcContent.updateMany({}, { $set: { collectionSource: null } });
    await UgcCreatorAccount.updateOne({ _id: accountId }, { $set: { initialCollectionMode: 'historical' } });
    buildEngine(makeFeed(12));
    await prepareAndApprove(accountId);
    await runToEnd();
    const second = await job();
    assert.equal(second.progress.newlyStored, 0);
    assert.equal(second.progress.previouslyExisting, 12);
    const attempts = await UgcClassificationAttempt.find({}).lean();
    assert.equal(attempts.length, 12);
    assert.ok(attempts.every((row) => row.status === 'awaiting_evidence' && row.submissionStarted !== true && row.modelCalled !== true));
  });

  test('keeps every post when several share a day, and stops incomplete when one day holds more than a batch', async () => {
    const shared = makeFeed(8, { sameInstant: true });
    const older = makeFeed(4).map((item, index) => ({ ...item, id: `older-${index}`, timestamp: new Date(START - 10 * DAY).toISOString(), url: `https://www.instagram.com/p/older-${index}/` }));
    buildEngine([...shared, ...older]);
    const accountId = await verifiedAccount({ posts: 12 });
    await prepareAndApprove(accountId);
    await runToEnd();
    const stored = await job();
    assert.equal(stored.status, 'completed');
    assert.equal(await UgcContent.countDocuments({}), 12);

    buildEngine(makeFeed(150, { sameInstant: true }).map((item) => ({ ...item, id: `same-${item.id}`, url: `https://www.instagram.com/p/same-${item.id}/` })));
    const crowded = await verifiedAccount({ posts: 150, name: 'crowded.day', platformId: '17841400000000077' });
    await prepareAndApprove(crowded);
    await runToEnd(6);
    const stopped = await UgcHistoricalCollection.findOne({ accountId: crowded }).lean();
    assert.equal(stopped.status, 'partially_completed');
    assert.equal(stopped.stopReason, 'checkpoint_stalled');
    assert.equal(stopped.exhausted, false);
    assert.equal(await UgcContent.countDocuments({ platformContentId: /^same-/ }), 100);
    assert.equal(await UgcContentAssociation.countDocuments({ accountId: crowded }), 100);
    assert.equal(provider.state.posts.length, 2, 'an identical batch is not paid for a third time');
    const view = await readHistoricalCollection(crowded);
    assert.equal(view.collection.coverage.state, 'checkpoint_incomplete');
    assert.match(view.collection.coverage.message, /incomplete/);
    assert.equal(view.collection.coverage.percent, null);
  });

  test('a pinned post does not pull the checkpoint back and skip the posts in between', async () => {
    buildEngine(makeFeed(130, { pinFirst: true }));
    const accountId = await verifiedAccount({ posts: 130 });
    await prepareAndApprove(accountId);
    await tick({ maxSteps: 1 });
    const first = await job();
    assert.ok(first.checkpoint.olderThanDate > '2024-01-01', first.checkpoint.olderThanDate);
    await runToEnd();
    const stored = await job();
    assert.equal(stored.status, 'completed');
    assert.equal(await UgcContent.countDocuments({}), 130);
    const dated = provider.state.posts.filter((call) => call.body.onlyPostsOlderThan);
    assert.ok(dated.length >= 1);
    assert.ok(dated.every((call) => call.body.onlyPostsOlderThan > '2024-01-01'));
    assert.equal(dated[0].body.skipPinnedPosts, true);
  });

  test('a feed that ends short of the reported count stays incomplete, and the post ceiling is not called complete', async () => {
    buildEngine(makeFeed(20));
    const accountId = await verifiedAccount({ posts: 80 });
    await prepareAndApprove(accountId);
    await runToEnd();
    const stored = await job();
    assert.equal(stored.exhausted, true);
    assert.equal(stored.status, 'partially_completed');
    assert.equal(await UgcContent.countDocuments({}), 20);
    const view = await readHistoricalCollection(accountId);
    assert.equal(view.collection.status, 'partially_completed');
    assert.match(view.collection.coverage.message, /fewer/);
    assert.equal(view.collection.coverage.percent, null);
    const ceiling = describeCoverage({
      status: 'partially_completed',
      stopReason: 'item_ceiling_reached',
      exhausted: false,
      providerReportedPosts: 9000,
      progress: { retrievedUnique: 5000 },
    });
    assert.equal(ceiling.state, 'stopped_at_ceiling');
    assert.match(ceiling.message, /not a complete collection/);
    assert.equal(ceiling.percent, null);
    const planned = planNextBatch({
      authorization: { maxAuthorizedUsd: 2, maxItems: 10 },
      budget: { spentUsd: 0, unresolvedUsd: 0, reservedUsd: 0 },
      progress: { retrievedUnique: 10 },
    });
    assert.equal(planned.ok, false);
    assert.equal(planned.code, 'item_ceiling_reached');
  });

  test('a historical batch and a scheduled reservation share one free-credit balance', async () => {
    const dayKey = nextTickAt().toISOString().slice(0, 10);
    const accountId = await verifiedAccount({ posts: 20 });
    await prepareAndApprove(accountId);
    await UgcBudgetDay.create({ dayKey, provider: PRIMARY_ACTOR, limitUsd: 0.5, limitQuota: 0, reservedUsd: 1.5 });
    const exposure = await providerExposure(nextTickAt());
    assert.equal(exposure.reservedUsd, 1.5);
    assert.equal(exposure.byProvider.scheduledUsd, 1.5);
    const scheduled = evaluateFinancialReadiness({
      preflight: preflight(2.2),
      expectedAccountId: 'fixture-account',
      requestedUsd: 0.5,
      unresolvedExposureUsd: 0,
      concurrentReservedUsd: 0,
      creditReservedUsd: exposure.reservedUsd,
      concurrentExecutions: 0,
      limits: { maxOperationUsd: 0.5, maxAccountDayUsd: 1, maxProviderDayUsd: 1 },
    });
    assert.equal(scheduled.ok, false);
    assert.equal(scheduled.code, 'insufficient_included_credit');
    const dailyOnly = evaluateFinancialReadiness({
      preflight: preflight(2.2),
      expectedAccountId: 'fixture-account',
      requestedUsd: 0.5,
      unresolvedExposureUsd: 0,
      concurrentReservedUsd: 0,
      creditReservedUsd: exposure.reservedUsd,
      concurrentExecutions: 0,
      limits: { maxOperationUsd: 0.5, maxAccountDayUsd: 1, maxProviderDayUsd: 1 },
    });
    assert.notEqual(dailyOnly.code, 'daily_cap');
    const blocked = await tick({ financial: financial(2.2) });
    assert.equal(provider.state.posts.length, 0);
    assert.equal(blocked.results[0].code, 'free_credit_exhausted');
    assert.equal((await job()).status, 'budget_exhausted');
  });

  test('the historical flag cannot activate the dispatcher by itself and the gated response is unchanged', async () => {
    delete process.env.UGC_HISTORICAL_COLLECTION_ENABLED;
    const off = await handleDispatchRequest({ env: process.env, invocationBudgetMs: 20000 });
    assert.equal(off.status, 403);
    assert.equal(off.body.code, 'dispatcher_not_activated');
    assert.equal(JSON.stringify(off).includes('historicalCollection'), false);
    assert.equal(provider.state.posts.length, 0);
    process.env.UGC_HISTORICAL_COLLECTION_ENABLED = 'true';
    const on = await handleDispatchRequest({ env: process.env, invocationBudgetMs: 20000 });
    assert.equal(on.status, 403);
    assert.equal(on.body.code, 'dispatcher_not_activated');
    assert.equal(on.body.providerRequests, 0);
  });

  test('an armed dispatcher advances an approved collection one bounded step at a time and nothing without approval', async () => {
    const accountId = await verifiedAccount();
    const keys = ['UGC_SCHEDULER_ENABLED', 'UGC_DISPATCHER_ENABLED', 'UGC_SCHEDULED_SIMULATION'];
    const saved = keys.map((key) => process.env[key]);
    process.env.UGC_SCHEDULER_ENABLED = 'true';
    process.env.UGC_DISPATCHER_ENABLED = 'true';
    process.env.UGC_SCHEDULED_SIMULATION = 'fixture';
    let current = new Date();
    setScheduledSimulation({ financial: financial(), engine, now: () => current });
    try {
      const idle = await handleDispatchRequest({ env: process.env, invocationBudgetMs: 60000 });
      assert.equal(idle.status, 200, JSON.stringify(idle.body));
      assert.equal(idle.body.historicalCollection.processed, 0);
      assert.equal(provider.state.posts.length, 0, 'nothing is collected before approval');
      await prepareAndApprove(accountId);
      current = new Date(current.getTime() + 60000);
      const armed = await handleDispatchRequest({ env: process.env, invocationBudgetMs: 60000 });
      assert.equal(armed.body.historicalCollection.ok, true, JSON.stringify(armed.body));
      assert.ok(armed.body.historicalCollection.processed >= 1);
      assert.ok(provider.state.posts.length >= 1);
      for (const call of provider.state.posts) assert.ok(call.body.resultsLimit <= 100);
      assert.ok(await UgcContent.countDocuments({}) >= 100);
    } finally {
      setScheduledSimulation(null);
      keys.forEach((key, index) => {
        if (saved[index] === undefined) delete process.env[key];
        else process.env[key] = saved[index];
      });
    }
  });

  test('the HTTP routes enforce permissions, ignore browser budgets and send nothing on read', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/admin/ugc', ugcAdminRoutes);
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const token = jwt.sign({ adminId: String(operator._id) }, process.env.ADMIN_JWT_SECRET);
    const call = (path, method = 'GET', body) => new Promise((resolve, reject) => {
      const payload = body === undefined ? null : JSON.stringify(body);
      const req = http.request(`${baseUrl}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}) },
      }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null });
        });
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
    try {
      const accountId = await verifiedAccount();
      const read = await call(`/api/admin/ugc/influencers/${accountId}/historical`);
      assert.equal(read.status, 200, JSON.stringify(read.body));
      assert.equal(read.body.providerRequests, 0);
      const mode = await call(`/api/admin/ugc/influencers/${accountId}/collection-mode`, 'POST', { mode: 'register_only' });
      assert.equal(mode.status, 200);
      const tampered = await call(`/api/admin/ugc/influencers/${accountId}/historical`, 'POST', { maxAuthorizedUsd: 100 });
      assert.equal(tampered.status, 400);
      assert.equal(tampered.body.code, 'ignored_client_budget');
      const pilot = await call(`/api/admin/ugc/influencers/${PROTECTED_ACCOUNT_ID}/historical`, 'POST', {});
      assert.equal(pilot.status >= 400, true);
      assert.equal(provider.state.posts.length, 0);
      await issueOperatorGrant({ adminId: operator._id, issuedBy: operator._id, permissions: ['manage_creators'] });
      const noGrant = await call(`/api/admin/ugc/influencers/${accountId}/historical`, 'POST', {});
      assert.equal(noGrant.status, 403);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
