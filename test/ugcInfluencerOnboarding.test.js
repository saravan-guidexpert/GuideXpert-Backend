'use strict';

process.env.ADMIN_JWT_SECRET = 'ugc-onboarding-test-secret';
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
const UgcProviderExecution = require('../models/UgcProviderExecution');
const UgcSyncPolicy = require('../models/UgcSyncPolicy');
const UgcSynchronization = require('../models/UgcSynchronization');
const ugcAdminRoutes = require('../routes/ugcAdminRoutes');
const { parseInstagramIdentity } = require('../services/ugc/onboarding/identity');
const { registerInfluencer, archiveInfluencer, listInfluencers } = require('../services/ugc/onboarding/registration');
const { prepareVerification, applyVerifiedIdentity } = require('../services/ugc/onboarding/verification');
const { issueInitialAuthorization, assessInitialCollection, markBaselineRecorded } = require('../services/ugc/onboarding/initialCollection');
const { configureSchedule } = require('../services/ugc/onboarding/schedule');
const { planSharedBudget, settleReservation, describeCollectionAdmission } = require('../services/ugc/onboarding/budget');
const { approveVerification, approveInitialCollection } = require('../services/ugc/onboarding/execute');
const { createInstagramAdapter } = require('../services/ugc/providers/instagram/adapter');
const { createExecutionEngine } = require('../services/ugc/execution/engine');
const { evaluateCollectionStart } = require('../services/ugc/sync/cadence');
const { admitBatch } = require('../services/ugc/onboarding/queue');
const { issueOperatorGrant, attachOperatorGrants, decideOperation } = require('../services/ugc/operations/permissions');
const { issueBoundedAuthorization } = require('../services/ugc/execution/operationalAuthorization');
const { reserveDueOccurrences } = require('../services/ugc/sync/scheduledOccurrence');
const { ingestExecution } = require('../services/ugc/ingestion/orchestrator');
const { presentInstagramItem } = require('../services/ugc/normalizers/instagram');
const { readAccountChanges } = require('../services/ugc/analytics/performanceRead');
const { compareSubjects } = require('../services/ugc/comparison/compare');
const { PROTECTED_ACCOUNT_ID, PROTECTED_AUTHORIZATION_KEY } = require('../services/ugc/onboarding/protection');
const { PRIMARY_ACTOR } = require('../services/ugc/providers/instagram/adapter');

const admins = new Map();
const originalFindById = Admin.findById;
Admin.findById = (id) => Promise.resolve(admins.get(String(id)) || null);

function makeAdmin(sectionAccess) {
  const admin = { _id: new mongoose.Types.ObjectId(), isSuperAdmin: false, sectionAccess };
  admins.set(String(admin._id), admin);
  return admin;
}

const operator = makeAdmin(['ugc']);
const outsider = makeAdmin(['leads']);

function tokenFor(admin) {
  return jwt.sign({ adminId: String(admin._id) }, process.env.ADMIN_JWT_SECRET);
}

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

let baseUrl;
let server;
let mongo;
let providerCalls = 0;

function request(urlPath, { token, method = 'GET', body } = {}) {
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(`${baseUrl}${urlPath}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
      },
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
}

async function grant(permissions) {
  const saved = await issueOperatorGrant({ adminId: operator._id, issuedBy: operator._id, permissions });
  assert.equal(saved.ok, true);
}

async function execution(account, operation, result, retrievedKey) {
  return UgcProviderExecution.create({
    creatorId: account.creatorId,
    accountId: account._id,
    platform: 'instagram',
    provider: PRIMARY_ACTOR,
    operation,
    idempotencyKey: retrievedKey,
    status: 'succeeded',
    estimatedUsd: 0,
    maxApprovedUsd: 0,
    estimatedQuotaUnits: 0,
    actualUsd: null,
    chargeState: 'unknown',
    budgetStatus: 'none',
    reservedUsd: 0,
    request: { profileUrl: account.canonicalProfileUrl },
    result,
    createdBy: operator._id,
    updatedBy: operator._id,
  });
}

describe('UGC influencer onboarding', { timeout: 180000, concurrency: 1 }, () => {
  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_onboarding_test' });
    const app = express();
    app.use(express.json());
    app.use('/api/admin/ugc', ugcAdminRoutes);
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    global.fetch = async () => {
      providerCalls += 1;
      throw new Error('provider_refused');
    };
  });

  after(async () => {
    Admin.findById = originalFindById;
    delete process.env.UGC_ENABLED;
    if (server) await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  beforeEach(async () => {
    process.env.UGC_ENABLED = 'true';
    providerCalls = 0;
    await mongoose.connection.db.dropDatabase();
    await Promise.all([UgcCreator.createIndexes(), UgcCreatorAccount.createIndexes(), UgcSyncPolicy.createIndexes()]);
    await grant(['manage_creators', 'verify_accounts', 'request_synchronization', 'manage_schedules']);
  });

  test('normalizes supported Instagram identities and rejects arbitrary destinations', () => {
    const username = parseInstagramIdentity('Creator.Name');
    const mention = parseInstagramIdentity('@creator.name');
    const url = parseInstagramIdentity('https://www.instagram.com/creator.name/');
    assert.equal(username.identity.normalizedAccountKey, 'instagram:handle:creator.name');
    assert.equal(mention.identity.canonicalProfileUrl, url.identity.canonicalProfileUrl);
    for (const input of [
      'https://user:pass@instagram.com/creator.name/',
      'https://192.168.1.20/creator.name/',
      'https://localhost/creator.name/',
      'http://www.instagram.com/creator.name/',
      'https://example.com/creator.name/',
      'https://www.youtube.com/@creator',
      'javascript:alert(1)',
    ]) {
      assert.equal(parseInstagramIdentity(input).ok, false, input);
    }
    assert.equal(parseInstagramIdentity('https://www.youtube.com/@creator').code, 'youtube_operational_restricted');
  });

  test('registers an influencer, blocks duplicates, and keeps an unverified account off the schedule', async () => {
    const created = await registerInfluencer(operator._id, {
      identity: '@new.creator',
      displayName: 'New Creator',
      notes: 'Priority review',
      tags: ['launch', 'beauty'],
      priority: 'high',
    });
    assert.equal(created.ok, true);
    assert.equal(created.account.onboardingStage, 'pending_verification');
    assert.equal(created.account.platformAccountId, null);
    assert.equal(created.providerRequests, 0);
    const duplicate = await registerInfluencer(operator._id, { identity: 'https://instagram.com/new.creator' });
    assert.equal(duplicate.code, 'duplicate_account');
    const previousCap = process.env.UGC_MAX_INFLUENCERS;
    process.env.UGC_MAX_INFLUENCERS = '1';
    const another = await registerInfluencer(operator._id, { identity: 'sripavantejb', displayName: 'TEJA' });
    if (previousCap == null) delete process.env.UGC_MAX_INFLUENCERS;
    else process.env.UGC_MAX_INFLUENCERS = previousCap;
    assert.equal(another.ok, true, another.code);
    assert.notEqual(another.code, 'influencer_cap');
    const schedule = await configureSchedule(operator._id, created.account.id, { cadence: 'twice_daily_ist', enabled: true });
    assert.equal(schedule.code, 'identity_unverified');
    const preference = await configureSchedule(operator._id, created.account.id, { cadence: 'twice_daily_ist', enabled: false });
    assert.equal(preference.ok, true);
    assert.equal(preference.enabled, false);
    assert.equal(preference.providerRequests, 0);
    const policy = await UgcSyncPolicy.findOne({ accountId: created.account.id }).lean();
    assert.equal(policy.enabled, false);
    assert.equal(policy.paused, false);
    assert.equal(policy.cadence, 'twice_daily_ist');
    assert.equal(policy.nextEligibleAt, null);
    const due = await reserveDueOccurrences({ accountId: created.account.id, now: new Date() });
    assert.equal(due.created, 0);
    const unchanged = await UgcCreatorAccount.findById(created.account.id).lean();
    assert.notEqual(unchanged.identityStatus, 'verified');
    assert.equal(unchanged.platformAccountId, null);
    const automatic = await assessInitialCollection(created.account.id, { authorizationKey: 'missing-auth', preflight: preflight() });
    assert.equal(automatic.code, 'identity_unverified');
    assert.equal(providerCalls, 0);
  });

  test('verification persists the platform id and refuses a conflicting account', async () => {
    const created = await registerInfluencer(operator._id, { identity: 'alpha.creator', displayName: 'Alpha' });
    const prepared = await prepareVerification(operator._id, created.account.id, { persist: false });
    assert.equal(prepared.persisted, false);
    assert.equal(prepared.authorization.operations.join(','), 'profile');
    assert.equal(prepared.authorization.maxExposureUsd, 0.1);
    assert.notEqual(prepared.authorization.authorizationKey, PROTECTED_AUTHORIZATION_KEY);
    const issued = await prepareVerification(operator._id, created.account.id, { persist: true });
    assert.equal(issued.persisted, true);
    const verified = await applyVerifiedIdentity(operator._id, created.account.id, {
      platformAccountId: '17841405822100011',
      username: 'alpha.creator',
      displayName: 'Alpha Creator',
      biography: 'Public',
      followers: 120,
      following: 40,
      posts: 8,
      profileImageRef: 'profile-image-ref',
    });
    assert.equal(verified.platformAccountId, '17841405822100011');
    const other = await registerInfluencer(operator._id, { identity: 'beta.creator', displayName: 'Beta' });
    const conflict = await applyVerifiedIdentity(operator._id, other.account.id, {
      platformAccountId: '17841405822100011',
      username: 'beta.creator',
    });
    assert.equal(conflict.code, 'duplicate_platform_account');
    const original = await UgcCreatorAccount.findById(created.account.id).lean();
    assert.equal(original.platformAccountId, '17841405822100011');
    assert.equal(original.handle, 'alpha.creator');
    const renamed = await applyVerifiedIdentity(operator._id, created.account.id, {
      platformAccountId: '17841405822100011',
      username: 'alpha.renamed',
      followers: 125,
    });
    assert.equal(renamed.handle, 'alpha.renamed');
    assert.equal(providerCalls, 0);
  });

  test('initial collection creates a baseline and the next observation produces a change', async () => {
    const created = await registerInfluencer(operator._id, { identity: 'gamma.creator', displayName: 'Gamma' });
    await prepareVerification(operator._id, created.account.id, { persist: true });
    await applyVerifiedIdentity(operator._id, created.account.id, {
      platformAccountId: '17841405822100022',
      username: 'gamma.creator',
      followers: 100,
    });
    const blocked = await assessInitialCollection(created.account.id, {
      authorizationKey: 'collect-missing',
      preflight: preflight(),
      expectedAccountId: 'fixture-account',
      unresolvedExposureUsd: 0,
      concurrentReservedUsd: 0,
      concurrentExecutions: 0,
    });
    assert.equal(blocked.code, 'authorization_missing');
    const issued = await issueInitialAuthorization(operator._id, created.account.id, { persist: true });
    assert.equal(issued.persisted, true);
    const account = await UgcCreatorAccount.findById(created.account.id);
    const firstProfile = await presentInstagramItem({
      id: '17841405822100022', username: 'gamma.creator', followers: 100, following: 10, posts: 1,
    }, PRIMARY_ACTOR, '2026-11-01T00:00:00.000Z', { runId: 'profile-1' });
    const firstContent = await presentInstagramItem({
      id: '3941108712640382001', ownerId: '17841405822100022', type: 'Image', timestamp: '2026-10-01T00:00:00.000Z', likes: 10, comments: 1,
    }, PRIMARY_ACTOR, '2026-11-01T00:00:00.000Z', { runId: 'content-1' });
    const firstProfileExecution = await execution(account, 'instagram_profile', { profile: firstProfile.profile }, 'profile-1');
    const firstContentExecution = await execution(account, 'instagram_content', { content: [firstContent.content] }, 'content-1');
    assert.equal((await ingestExecution(firstProfileExecution._id)).ok, true);
    assert.equal((await ingestExecution(firstContentExecution._id)).ok, true);
    const baseline = await readAccountChanges({ accountId: account._id, from: '2026-10-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z' });
    assert.equal(baseline.status, 'unavailable');
    assert.equal(baseline.snapshotCount, 1);
    const marked = await markBaselineRecorded(operator._id, account._id);
    assert.equal(marked.onboardingStage, 'active');
    const secondProfile = await presentInstagramItem({
      id: '17841405822100022', username: 'gamma.creator', followers: 110, following: 10, posts: 2,
    }, PRIMARY_ACTOR, '2026-11-08T00:00:00.000Z', { runId: 'profile-2' });
    const sameContent = await presentInstagramItem({
      id: '3941108712640382001', ownerId: '17841405822100022', type: 'Image', timestamp: '2026-10-01T00:00:00.000Z', likes: 14, comments: 2,
    }, PRIMARY_ACTOR, '2026-11-08T00:00:00.000Z', { runId: 'content-2a' });
    const newContent = await presentInstagramItem({
      id: '3941108712640382002', ownerId: '17841405822100022', type: 'Image', timestamp: '2026-11-07T00:00:00.000Z', likes: 4, comments: 0,
    }, PRIMARY_ACTOR, '2026-11-08T00:00:00.000Z', { runId: 'content-2b' });
    const secondProfileExecution = await execution(account, 'instagram_profile', { profile: secondProfile.profile }, 'profile-2');
    const secondContentExecution = await execution(account, 'instagram_content', { content: [sameContent.content, newContent.content] }, 'content-2');
    assert.equal((await ingestExecution(secondProfileExecution._id)).ok, true);
    assert.equal((await ingestExecution(secondContentExecution._id)).ok, true);
    const changes = await readAccountChanges({ accountId: account._id, from: '2026-10-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z' });
    assert.equal(changes.status, 'present');
    assert.equal(changes.account.followers.absolute, 10);
    assert.equal(changes.coverage.newlyDiscovered, 1);
    assert.equal(await UgcContent.countDocuments({ platformContentId: '3941108712640382002' }), 1);
    const eligible = await assessInitialCollection(account._id, {
      authorizationKey: issued.authorization.authorizationKey,
      preflight: preflight(),
      expectedAccountId: 'fixture-account',
      unresolvedExposureUsd: 0,
      concurrentReservedUsd: 0,
      concurrentExecutions: 0,
    });
    assert.equal(eligible.eligible, true);
    assert.equal(eligible.submitted, false);
    const exhausted = await assessInitialCollection(account._id, {
      authorizationKey: issued.authorization.authorizationKey,
      preflight: preflight(1),
      expectedAccountId: 'fixture-account',
      unresolvedExposureUsd: 0.5,
      concurrentReservedUsd: 0.5,
      concurrentExecutions: 0,
    });
    assert.equal(exhausted.ok, false);
    assert.equal(providerCalls, 0);
  });

  test('a saved cadence does not execute without a matching recurring authorization', async () => {
    const created = await registerInfluencer(operator._id, { identity: 'delta.creator' });
    await prepareVerification(operator._id, created.account.id, { persist: true });
    await applyVerifiedIdentity(operator._id, created.account.id, { platformAccountId: '17841405822100033', username: 'delta.creator' });
    const saved = await configureSchedule(operator._id, created.account.id, { cadence: 'once_daily', enabled: true });
    assert.equal(saved.code, 'recurring_authorization_required');
    assert.equal(saved.enabled, false);
    const manual = await configureSchedule(operator._id, created.account.id, { cadence: 'manual_only', enabled: true });
    assert.equal(manual.code, 'manual_only');
    assert.equal(manual.policy.enabled, false);
    const archived = await archiveInfluencer(operator._id, created.account.id);
    assert.equal(archived.account.onboardingStage, 'archived');
    const paused = await configureSchedule(operator._id, created.account.id, { cadence: 'weekly', enabled: true });
    assert.equal(paused.code, 'account_unavailable');
    assert.equal(await UgcSyncPolicy.countDocuments({ accountId: PROTECTED_ACCOUNT_ID }), 0);
  });

  test('shared budget keeps the estimate separate from the reservation ceiling', () => {
    const twenty = Array.from({ length: 20 }, (_, index) => ({ accountId: `account-${index}`, cadence: 'twice_daily_ist' }));
    const plan = planSharedBudget({
      accounts: twenty,
      remainingUsd: 4.99,
      unresolvedExposureUsd: 0.5,
      bufferUsd: 1,
      includedUsd: 5,
      planId: 'FREE',
      isPaying: false,
      usageCeilingUsd: 5,
      activeRunCount: 0,
    });
    assert.equal(plan.estimatedUsageUsd, 3.8796);
    assert.equal(plan.admitted, false);
    assert.equal(plan.reasons.includes('estimate_within_remaining_credit'), true);
    assert.equal(plan.maximumRunnable, 1);
    assert.equal(plan.queued.filter((row) => row.reason === 'provider_daily_cap').length, 5);
    assert.equal(plan.blocked.filter((row) => row.reason === 'cumulative_authorization_ceiling').length, 14);
    assert.equal(plan.reasons.includes('provider_daily_cap'), true);
    assert.equal(plan.reasons.includes('cumulative_authorization_ceiling'), true);
    assert.equal(plan.pilotDailyCapUsd, 1);
    assert.equal(plan.globalDailyCapUsd, 0.5);
    assert.equal(plan.unresolvedExposureUsd, 0.5);
    assert.equal(plan.reasons.includes('historical_exposure_preserved'), true);
    const settled = settleReservation({ reservedUsd: 0.5, actualUsd: 0.003233, chargeState: 'known' });
    assert.equal(settled.releasedUsd, 0.496767);
    const retained = settleReservation({ reservedUsd: 0.5, chargeState: 'unknown' });
    assert.equal(retained.releasedUsd, 0);
    assert.equal(retained.retainedUsd, 0.5);
    const sameDay = planSharedBudget({
      accounts: twenty,
      remainingUsd: 4.99,
      unresolvedExposureUsd: 0.5,
      bufferUsd: 1,
      settledUsd: 0.003233,
      activeReservationUsd: 0,
    });
    assert.equal(sameDay.maximumRunnable, 0);
    assert.equal(sameDay.queued[0].reason, 'provider_daily_cap');
    const nextDay = planSharedBudget({
      accounts: twenty.slice(0, 1),
      remainingUsd: 4.99,
      unresolvedExposureUsd: 0.5,
      bufferUsd: 1,
      settledUsd: 0,
      activeReservationUsd: 0,
    });
    assert.equal(nextDay.maximumRunnable, 1);
    const stopped = planSharedBudget({
      accounts: [
        { accountId: 'paused', cadence: 'once_daily', paused: true },
        { accountId: 'archived', cadence: 'once_daily', archived: true },
        { accountId: 'expired', cadence: 'once_daily', expired: true },
      ],
      remainingUsd: 4.99,
      unresolvedExposureUsd: 0.5,
      bufferUsd: 1,
    });
    assert.deepEqual(stopped.blocked.map((row) => row.reason), ['automatic_paused', 'account_archived', 'authorization_expired']);
    const third = evaluateCollectionStart({
      now: new Date('2026-12-04T12:00:00.000Z'),
      intent: 'scheduled',
      starts: [
        { status: 'completed', scope: 'full', intent: 'scheduled', startedAt: new Date('2026-12-04T00:30:00.000Z'), executionIds: ['a'] },
        { status: 'completed', scope: 'full', intent: 'scheduled', startedAt: new Date('2026-12-04T10:30:00.000Z'), executionIds: ['b'] },
      ],
    });
    assert.equal(third.code, 'daily_collection_limit');
    assert.equal(plan.reasons.includes('historical_exposure_preserved'), true);
    assert.equal(plan.globalDailyCapUsd, 0.5);
  });

  test('queues 5, 10 and 20 influencers without repeating an account or calling a provider', async () => {
    for (const count of [5, 10, 15, 20]) {
      const candidates = Array.from({ length: count }, (_, index) => ({
        accountId: `queued-${count}-${index}`,
        eligible: true,
        nextEligibleAt: new Date(Date.UTC(2026, 11, 4, 0, 30, index)).toISOString(),
      }));
      const first = admitBatch(candidates, { batchSize: 3, providerSlots: 2 });
      const second = admitBatch(candidates.filter((row) => !first.admitted.includes(row.accountId)), { batchSize: 3, providerSlots: 2 });
      assert.equal(first.admitted.length, 2);
      assert.equal(new Set([...first.admitted, ...second.admitted]).size, 4);
      assert.equal(first.providerRequests, 0);
    }
    const created = [];
    for (let index = 0; index < 5; index += 1) {
      const row = await registerInfluencer(operator._id, { identity: `queue.creator.${index}` });
      await prepareVerification(operator._id, row.account.id, { persist: true });
      await applyVerifiedIdentity(operator._id, row.account.id, {
        platformAccountId: `1784140582210010${index}`,
        username: `queue.creator.${index}`,
      });
      const now = new Date();
      const issued = await issueBoundedAuthorization({
        authorizationKey: `queue-daily-${index}-authorization`,
        accountId: row.account.id,
        provider: PRIMARY_ACTOR,
        platform: 'instagram',
        operations: ['profile', 'content'],
        maxContentItems: 5,
        maxProfileExecutions: 1,
        maxContentExecutions: 1,
        maxExposureUsd: 0.5,
        profileCapUsd: 0.1,
        contentCapUsd: 0.4,
        expiresAt: new Date(now.getTime() + 86400000),
        scope: 'recurring',
        cadence: 'once_daily',
        intervalMs: 86400000,
      }, operator._id, now);
      assert.equal(issued.ok, true, issued.message);
      await UgcSyncPolicy.create({
        accountId: row.account.id,
        creatorId: row.account.creatorId,
        platform: 'instagram',
        enabled: true,
        cadence: 'once_daily',
        profileIntervalMs: 86400000,
        contentIntervalMs: 86400000,
        cooldownMs: 86400000,
        nextEligibleAt: new Date(Date.now() - (index + 1) * 1000),
      });
      created.push(row.account.id);
    }
    const reserved = await reserveDueOccurrences({
      now: new Date(),
      batchSize: 2,
      preflight: preflight(),
      expectedAccountId: 'fixture-account',
      concurrentReservedUsd: 0,
      concurrentExecutions: 0,
    });
    assert.equal(reserved.providerRequests, 0);
    assert.equal(reserved.created, 2);
    const ids = reserved.results.filter((row) => row.created).map((row) => String(row.accountId));
    assert.equal(new Set(ids).size, 2);
    const again = await reserveDueOccurrences({
      now: new Date(),
      batchSize: 2,
      preflight: preflight(),
      expectedAccountId: 'fixture-account',
      concurrentReservedUsd: 0,
      concurrentExecutions: 1,
    });
    assert.equal(again.created, 0);
    assert.equal(await UgcSynchronization.countDocuments({ status: 'pending' }), 2);
    assert.equal(providerCalls, 0);
    assert.equal(created.length, 5);
  });

  test('comparison accepts newly registered accounts and does not invent an overall winner', async () => {
    const ids = [];
    for (const [name, platformId, followers] of [['east.creator', '17841405822100044', 80], ['west.creator', '17841405822100055', 90]]) {
      const row = await registerInfluencer(operator._id, { identity: name, displayName: name });
      await applyVerifiedIdentity(operator._id, row.account.id, { platformAccountId: platformId, username: name, followers });
      const account = await UgcCreatorAccount.findById(row.account.id);
      const profile = await presentInstagramItem({
        id: platformId, username: name, followers, following: 5, posts: 1,
      }, PRIMARY_ACTOR, '2026-11-02T00:00:00.000Z', { runId: name });
      const stored = await execution(account, 'instagram_profile', { profile: profile.profile }, name);
      assert.equal((await ingestExecution(stored._id)).ok, true);
      ids.push(String(account._id));
    }
    const compared = await compareSubjects({ subjects: ids.map((id) => ({ type: 'account', id })), now: () => new Date('2026-12-03T00:00:00.000Z') });
    assert.equal(compared.ok, true);
    assert.equal(compared.subjects.length, 2);
    assert.equal(compared.rankings.overall.status, 'unsupported');
    assert.equal(Object.prototype.hasOwnProperty.call(compared, 'combinedAudience'), false);
    assert.equal(providerCalls, 0);
  });

  test('issues verification and the initial collection through the durable engine without a live provider', async () => {
    const calls = [];
    const adapter = createInstagramAdapter({
      request: async (options) => {
        calls.push(options.method);
        const mode = options.body && options.body.resultsType === 'posts' ? 'content' : 'profile';
        if (options.method === 'POST') {
          return {
            status: 201,
            body: { data: { id: `run-${mode}`, status: 'SUCCEEDED', defaultDatasetId: `data-${mode}`, usageTotalUsd: mode === 'profile' ? 0.001193 : 0.00204 } },
          };
        }
        return {
          status: 200,
          body: mode === 'content' || String(options.path).includes('data-content')
            ? [{ id: 'post-1', type: 'Image', ownerId: '17841405822100991', caption: 'hello', likes: 1, comments: 0, timestamp: '2026-07-14T13:46:31.000Z', url: 'https://www.instagram.com/p/post-1/' }]
            : [{ id: '17841405822100991', username: 'flow.creator', fullName: 'Flow', followersCount: 20, followsCount: 2, postsCount: 1, biography: 'public', url: 'https://www.instagram.com/flow.creator/' }],
        };
      },
    });
    const engine = createExecutionEngine({
      dailyLimitUsd: 0.5,
      dailyQuotaUnits: 0,
      instagram: adapter,
      invocationBudgetMs: 25000,
    });
    const created = await registerInfluencer(operator._id, { identity: 'flow.creator' });
    const verified = await approveVerification(operator._id, created.account.id, { engine });
    assert.equal(verified.ok, true, JSON.stringify(verified));
    assert.equal(verified.submitted, true);
    assert.equal(verified.platformAccountId, '17841405822100991');
    const collected = await approveInitialCollection(operator._id, created.account.id, { engine });
    assert.equal(collected.ok, true, JSON.stringify(collected));
    assert.equal(collected.baseline, true);
    assert.equal(collected.stage, 'active');
    const policy = await UgcSyncPolicy.findOne({ accountId: created.account.id }).lean();
    assert.equal(policy, null);
    const repeated = await approveVerification(operator._id, created.account.id, { engine });
    assert.equal(repeated.code, 'identity_verified');
    assert.equal(providerCalls, 0);
    assert.equal(calls.filter((method) => method === 'POST').length, 3);
  });

  test('a database administrator document keeps section access when grants are attached', async () => {
    const document = {
      _id: operator._id,
      isSuperAdmin: false,
      sectionAccess: ['ugc'],
      toObject() {
        return { _id: this._id, isSuperAdmin: this.isSuperAdmin, sectionAccess: this.sectionAccess };
      },
    };
    await grant(['request_synchronization', 'manage_schedules']);
    const attached = await attachOperatorGrants(document);
    assert.equal(decideOperation(attached, 'manage_creators').allowed, true);
    assert.equal(decideOperation(attached, 'verify_accounts').code, 'operational_permission_required');
    assert.equal(decideOperation(attached, 'request_synchronization').allowed, true);
  });

  test('the directory reports stored rows and keeps a full collection queued after settled usage', async () => {
    const created = await registerInfluencer(operator._id, { identity: 'directory.creator', displayName: 'Directory Creator' });
    const listed = await listInfluencers({ q: 'directory.creator' });
    assert.equal(listed.ok, true);
    assert.equal(listed.influencers.length, 1);
    assert.equal(listed.influencers[0].username, 'directory.creator');
    assert.equal(listed.influencers[0].collectedContent, 0);
    assert.equal(listed.summary.pendingVerification >= 1, true);
    assert.equal(listed.collectionAdmission.financialDetails, 'withheld');
    assert.equal(listed.providerRequests, 0);
    const youtube = await listInfluencers({ platform: 'youtube' });
    assert.equal(youtube.influencers.length, 0);
    assert.match(youtube.platformRestriction, /YouTube/);
    const blocked = describeCollectionAdmission({
      now: new Date('2026-12-03T14:30:00.000Z'),
      settledUsd: 0.003733,
      reservedUsd: 0,
      pilotScheduled: true,
      pilotNextEligibleAt: '2026-12-04T00:30:00.000Z',
    });
    assert.equal(blocked.eligible, false);
    assert.equal(blocked.reason, 'provider_daily_cap');
    assert.equal(blocked.nextEligibleAt, '2026-12-05T00:00:00.000Z');
    assert.match(blocked.message, /recurring pilot/);
    const pilot = await archiveInfluencer(operator._id, PROTECTED_ACCOUNT_ID);
    assert.equal(pilot.code, 'pilot_protected');
  });

  test('the HTTP boundary rejects outsiders, withholds live verification, and protects the pilot', async () => {
    delete process.env.UGC_ENABLED;
    const disabled = await request('/api/admin/ugc/influencers', { method: 'POST', token: tokenFor(operator), body: { identity: 'pilot.creator' } });
    assert.equal(disabled.status, 403);
    assert.equal(disabled.body.code, 'ugc_disabled');
    process.env.UGC_ENABLED = 'true';
    const denied = await request('/api/admin/ugc/influencers', { method: 'POST', token: tokenFor(outsider), body: { identity: 'pilot.creator' } });
    assert.equal(denied.status, 403);
    const created = await request('/api/admin/ugc/influencers', {
      method: 'POST',
      token: tokenFor(operator),
      body: { identity: '@http.creator', displayName: 'HTTP Creator', tags: ['local'], priority: 'normal' },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const verification = await request(`/api/admin/ugc/influencers/${created.body.account.id}/verification`, {
      method: 'POST',
      token: tokenFor(operator),
      body: {},
    });
    assert.equal(verification.status, 200);
    assert.equal(verification.body.persisted, true);
    assert.equal(verification.body.submitted, false);
    assert.equal(verification.body.providerRequests, 0);
    await issueOperatorGrant({ adminId: operator._id, issuedBy: operator._id, permissions: ['manage_creators', 'request_synchronization', 'manage_schedules'] });
    const missingGrant = await request(`/api/admin/ugc/influencers/${created.body.account.id}/verification`, {
      method: 'POST',
      token: tokenFor(operator),
      body: {},
    });
    assert.equal(missingGrant.status, 403);
    const pilot = await configureSchedule(operator._id, PROTECTED_ACCOUNT_ID, { cadence: 'twice_daily_ist', enabled: true });
    assert.equal(pilot.code, 'pilot_protected');
    assert.equal(providerCalls, 0);
  });
});
