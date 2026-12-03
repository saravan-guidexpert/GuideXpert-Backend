'use strict';

const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');
const UgcCreator = require('../models/UgcCreator');
const UgcCreatorAccount = require('../models/UgcCreatorAccount');
const UgcProviderExecution = require('../models/UgcProviderExecution');
const UgcBudgetDay = require('../models/UgcBudgetDay');
const UgcOperationalAuthorization = require('../models/UgcOperationalAuthorization');
const UgcOperatorGrant = require('../models/UgcOperatorGrant');
const UgcOperationRequest = require('../models/UgcOperationRequest');
const UgcSynchronization = require('../models/UgcSynchronization');
const UgcSyncAuthorization = require('../models/UgcSyncAuthorization');
const UgcRetryAuthorization = require('../models/UgcRetryAuthorization');
const UgcSyncPolicy = require('../models/UgcSyncPolicy');
const UgcContent = require('../models/UgcContent');
const UgcContentAssociation = require('../models/UgcContentAssociation');
const UgcAccountMetricSnapshot = require('../models/UgcAccountMetricSnapshot');
const UgcIngestion = require('../models/UgcIngestion');
const { createInstagramAdapter, PRIMARY_ACTOR } = require('../services/ugc/providers/instagram/adapter');
const { createExecutionEngine } = require('../services/ugc/execution/engine');
const { issueOperationalAuthorization, issueBoundedAuthorization, consumeOperationalAuthorization } = require('../services/ugc/execution/operationalAuthorization');
const { replacementAuthorizationInput } = require('../services/ugc/execution/localInstagramAuthorization');
const { cancelPendingSynchronization } = require('../services/ugc/sync/run');
const { issueOperatorGrant } = require('../services/ugc/operations/permissions');
const { acceptLocalOperation } = require('../services/ugc/operations/localOperation');
const { dispatchDurableOperations, classifyPendingSynchronizations } = require('../services/ugc/sync/dispatcher');
const { authorizePolicy } = require('../services/ugc/sync/policy');
const { runSynchronization } = require('../services/ugc/sync/run');
const { readAccountAnalytics } = require('../services/ugc/analytics');

const PROVIDER = PRIMARY_ACTOR;

function preflight(remainingUsd = 4) {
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

function adapterFor(state) {
  return createInstagramAdapter({
    request: async (options) => {
      state.calls.push(options.method);
      const mode = options.body && options.body.resultsType === 'posts' ? 'content' : 'profile';
      if (options.method === 'POST') {
        state.posts += 1;
        const runNumber = ++state.sequence;
        return { status: 201, body: { data: { id: `run-${mode}-${runNumber}`, status: 'SUCCEEDED', defaultDatasetId: `data-${mode}-${runNumber}`, usageTotalUsd: 0.001 } } };
      }
      if (String(options.path).includes('/actor-runs/')) {
        const runId = decodeURIComponent(String(options.path).split('/').filter(Boolean).pop());
        return { status: 200, body: { data: { id: runId, status: 'SUCCEEDED', defaultDatasetId: runId.replace('run-', 'data-'), usageTotalUsd: 0.001 } } };
      }
      const dataMode = String(options.path).includes('data-content') ? 'content' : 'profile';
      return { status: 200, body: dataMode === 'profile' ? [state.profile] : state.items };
    },
  });
}

describe('generalized operational authorization binding', { timeout: 180000, concurrency: 1 }, () => {
  let mongo;
  let adminId;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_operation_binding' });
    await Promise.all([
      UgcCreator.init(),
      UgcCreatorAccount.init(),
      UgcProviderExecution.init(),
      UgcOperationRequest.init(),
      UgcSynchronization.init(),
      UgcOperationalAuthorization.init(),
      UgcOperatorGrant.init(),
    ]);
    adminId = new mongoose.Types.ObjectId();
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  beforeEach(async () => {
    await Promise.all([
      UgcCreator.deleteMany({}),
      UgcCreatorAccount.deleteMany({}),
      UgcProviderExecution.deleteMany({}),
      UgcBudgetDay.deleteMany({}),
      UgcOperationalAuthorization.deleteMany({}),
      UgcOperatorGrant.deleteMany({}),
      UgcOperationRequest.deleteMany({}),
      UgcSynchronization.deleteMany({}),
      UgcSyncAuthorization.deleteMany({}),
      UgcRetryAuthorization.deleteMany({}),
      UgcSyncPolicy.deleteMany({}),
      UgcContent.deleteMany({}),
      UgcContentAssociation.deleteMany({}),
      UgcAccountMetricSnapshot.deleteMany({}),
      UgcIngestion.deleteMany({}),
    ]);
  });

  async function account(identity = {}) {
    const creator = await UgcCreator.create({
      displayName: identity.name || 'Fixture creator',
      status: 'active',
      createdBy: adminId,
      updatedBy: adminId,
    });
    return UgcCreatorAccount.create({
      creatorId: creator._id,
      platform: 'instagram',
      platformAccountId: identity.platformAccountId || '1000000000000000777',
      handle: identity.handle || 'fixture.sample',
      canonicalProfileUrl: identity.url || 'https://www.instagram.com/fixture.sample/',
      normalizedAccountKey: identity.key || `instagram:id:${new mongoose.Types.ObjectId().toString()}`,
      identityStatus: 'verified',
      status: 'active',
      createdBy: adminId,
      updatedBy: adminId,
    });
  }

  async function unknownCharge(row, operation, reservedUsd) {
    return UgcProviderExecution.create({
      _id: new mongoose.Types.ObjectId(),
      creatorId: row.creatorId,
      accountId: row._id,
      platform: 'instagram',
      provider: PROVIDER,
      operation,
      idempotencyKey: `historical-${operation}-${new mongoose.Types.ObjectId().toString()}`,
      providerRunId: null,
      status: 'failed',
      estimatedUsd: reservedUsd,
      reservedUsd,
      actualUsd: null,
      maxApprovedUsd: reservedUsd,
      chargeState: 'unknown',
      estimatedQuotaUnits: 0,
      budgetStatus: 'unsettled',
      request: { profileUrl: row.canonicalProfileUrl },
      createdBy: adminId,
      updatedBy: adminId,
    });
  }

  async function grantAdmin() {
    return issueOperatorGrant({
      adminId,
      issuedBy: adminId,
      permissions: ['request_synchronization'],
    });
  }

  function admin() {
    return { _id: adminId, isSuperAdmin: false, sectionAccess: ['ugc'], ugcGrants: ['request_synchronization'] };
  }

  async function issueBounded(row, charges, key) {
    return issueOperationalAuthorization({
      authorizationKey: key,
      accountId: row._id,
      provider: PROVIDER,
      platform: 'instagram',
      operations: ['profile', 'content'],
      maxContentItems: 5,
      maxProfileExecutions: 1,
      maxContentExecutions: 1,
      maxExposureUsd: 0.5,
      profileCapUsd: 0.1,
      contentCapUsd: 0.4,
      historicalExposure: {
        executionIds: charges.map((charge) => charge._id),
        amountUsd: 0.5,
      },
      expiresAt: new Date(Date.now() + 3600000),
      scope: 'single_use',
    }, adminId, new Date());
  }

  async function accept(row, requestKey) {
    return acceptLocalOperation({
      operation: 'synchronize',
      accountId: row._id,
      actorId: adminId,
      admin: admin(),
      token: 'session',
      body: { requestKey, remainingUsd: 999, approval: 'approved' },
      readPreflight: async () => preflight(),
    });
  }

  function engine(state) {
    return createExecutionEngine({
      dailyLimitUsd: 0.5,
      dailyQuotaUnits: 20,
      leaseMs: 30000,
      pollIntervalMs: 60000,
      invocationBudgetMs: 25000,
      instagram: adapterFor(state),
    });
  }

  function stateFor(row) {
    return {
      calls: [],
      posts: 0,
      sequence: 0,
      profile: {
        id: row.platformAccountId,
        username: row.handle,
        fullName: 'Fixture creator',
        followersCount: 12,
        followsCount: 3,
        postsCount: 1,
        biography: 'fixture',
        url: row.canonicalProfileUrl,
      },
      items: [{
        id: 'fixture-post-1',
        type: 'Image',
        ownerId: row.platformAccountId,
        caption: 'fixture sample',
        likes: 5,
        comments: 1,
        timestamp: '2026-07-14T13:46:31.000Z',
        url: 'https://www.instagram.com/p/fixture-post-1/',
      }],
    };
  }

  test('rejects closed historical authorization keys', async () => {
    const row = await account();
    const historical = await issueOperationalAuthorization({
      authorizationKey: 'phase-6b5-instagram-operational',
      accountId: row._id,
      provider: PROVIDER,
      platform: 'instagram',
      operations: ['profile', 'content'],
      maxContentItems: 5,
      maxProfileExecutions: 1,
      maxContentExecutions: 1,
      maxExposureUsd: 0.5,
      expiresAt: new Date(Date.now() + 3600000),
      scope: 'single_use',
    }, adminId, new Date());
    const retry = await issueOperationalAuthorization({
      authorizationKey: 'phase-1f2-instagram-retry',
      accountId: row._id,
      provider: PROVIDER,
      platform: 'instagram',
      operations: ['profile'],
      maxContentItems: 1,
      maxProfileExecutions: 1,
      maxContentExecutions: 0,
      maxExposureUsd: 0.1,
      expiresAt: new Date(Date.now() + 3600000),
      scope: 'single_use',
    }, adminId, new Date());
    assert.equal(historical.code, 'closed_authorization_permanent');
    assert.equal(retry.code, 'closed_authorization_permanent');
    assert.equal(await UgcOperationalAuthorization.countDocuments(), 0);
    assert.equal(await UgcSyncAuthorization.countDocuments(), 0);
  });

  test('accepts one bounded operation and dispatches it once beside the approved exposure', async () => {
    const row = await account({ platformAccountId: '1000000000000000888', key: 'instagram:id:bounded' });
    const profileCharge = await unknownCharge(row, 'instagram_profile', 0.1);
    const contentCharge = await unknownCharge(row, 'instagram_content', 0.4);
    await UgcBudgetDay.create({
      dayKey: '2026-11-30',
      provider: PROVIDER,
      limitUsd: 1,
      limitQuota: 1,
      reservedUsd: 0.5,
      settledUsd: 0,
      executionIds: [profileCharge._id, contentCharge._id],
      unsettledExecutionIds: [profileCharge._id, contentCharge._id],
      spendingRestricted: false,
    });
    await grantAdmin();
    const issued = await issueBounded(row, [profileCharge, contentCharge], 'bounded-instagram-sync');
    assert.equal(issued.ok, true);
    const accepted = await accept(row, 'bounded-request-001');
    assert.equal(accepted.accepted, true);
    assert.equal(accepted.providerRequests, 0);
    const stored = await UgcOperationalAuthorization.findOne({ authorizationKey: 'bounded-instagram-sync' }).lean();
    assert.equal(stored.status, 'consumed');
    assert.equal(stored.remainingProfile, 0);
    assert.equal(stored.remainingContent, 0);
    assert.equal(String(stored.binding.synchronizationId), String(accepted.synchronizationId));
    const state = stateFor(row);
    const dispatched = await dispatchDurableOperations({
      engine: engine(state),
      synchronizationId: accepted.synchronizationId,
      rereadPreflight: async () => ({ ok: true, snapshot: preflight() }),
    });
    assert.equal(dispatched.results.some((result) => result.status === 'completed'), true);
    assert.equal(state.posts, 2);
    const again = await dispatchDurableOperations({
      engine: engine(state),
      synchronizationId: accepted.synchronizationId,
      rereadPreflight: async () => ({ ok: true, snapshot: preflight() }),
    });
    assert.equal(state.posts, 2);
    assert.equal(again.results.some((result) => result.status === 'completed'), false);
    const freshProfile = await UgcProviderExecution.findOne({ idempotencyKey: `${accepted.synchronizationId}:instagram_profile` }).lean();
    const freshContent = await UgcProviderExecution.findOne({ idempotencyKey: `${accepted.synchronizationId}:instagram_content` }).lean();
    assert.equal(freshProfile.status, 'succeeded');
    assert.equal(freshContent.status, 'succeeded');
    assert.equal(freshProfile.chargeState, 'known');
    assert.equal(freshContent.chargeState, 'known');
    assert.ok(freshProfile.actualUsd <= 0.1);
    assert.ok(freshContent.actualUsd <= 0.4);
    const historical = await UgcProviderExecution.find({ _id: { $in: [profileCharge._id, contentCharge._id] } }).lean();
    assert.equal(historical.length, 2);
    assert.ok(historical.every((item) => item.chargeState === 'unknown' && item.actualUsd == null && item.providerRunId == null && item.budgetStatus === 'unsettled'));
    assert.equal((await UgcBudgetDay.findOne({ dayKey: '2026-11-30' }).lean()).reservedUsd, 0.5);
    const analytics = await readAccountAnalytics({ accountId: row._id });
    assert.equal(analytics.accountOverview.providerReported.followers.value, 12);
    const reused = await accept(row, 'bounded-request-002');
    assert.equal(reused.accepted, false);
    assert.equal(reused.code, 'authorization_missing');
    const consumedAgain = await consumeOperationalAuthorization({
      authorizationKey: 'bounded-instagram-sync',
      operation: 'profile',
      idempotencyKey: 'bounded-request-002:profile',
      actorId: adminId,
    });
    assert.equal(consumedAgain.code, 'authorization_closed');
    assert.equal(await UgcSyncAuthorization.countDocuments(), 0);
  });

  test('keeps the Phase 6D.1 operation pending when exposure acceptance was not stored', async () => {
    const row = await account({
      platformAccountId: '44314487500',
      handle: '___venkat.__.32',
      url: 'https://www.instagram.com/___venkat.__.32/',
      key: 'instagram:id:44314487500',
    });
    const profileId = new mongoose.Types.ObjectId();
    const contentId = new mongoose.Types.ObjectId();
    const profileCharge = await UgcProviderExecution.create({
      _id: profileId,
      creatorId: row.creatorId,
      accountId: row._id,
      platform: 'instagram',
      provider: PROVIDER,
      operation: 'instagram_profile',
      idempotencyKey: 'phase-6d1-profile',
      providerRunId: null,
      status: 'failed',
      estimatedUsd: 0.1,
      reservedUsd: 0.1,
      actualUsd: null,
      maxApprovedUsd: 0.1,
      chargeState: 'unknown',
      estimatedQuotaUnits: 0,
      budgetStatus: 'unsettled',
      request: { profileUrl: row.canonicalProfileUrl },
      createdBy: adminId,
      updatedBy: adminId,
    });
    const contentCharge = await UgcProviderExecution.create({
      _id: contentId,
      creatorId: row.creatorId,
      accountId: row._id,
      platform: 'instagram',
      provider: PROVIDER,
      operation: 'instagram_content',
      idempotencyKey: 'phase-6d1-content',
      providerRunId: null,
      status: 'failed',
      estimatedUsd: 0.4,
      reservedUsd: 0.4,
      actualUsd: null,
      maxApprovedUsd: 0.4,
      chargeState: 'unknown',
      estimatedQuotaUnits: 0,
      budgetStatus: 'unsettled',
      request: { profileUrl: row.canonicalProfileUrl },
      createdBy: adminId,
      updatedBy: adminId,
    });
    const grantedAt = new Date('2026-12-03T06:19:14.665Z');
    const acceptedAt = new Date('2026-12-03T06:20:17.597Z');
    await UgcOperatorGrant.collection.insertOne({
      adminId,
      permissions: ['request_synchronization'],
      issuedBy: adminId,
      createdAt: grantedAt,
      updatedAt: grantedAt,
    });
    const sync = await UgcSynchronization.create({
      accountId: row._id,
      creatorId: row.creatorId,
      platform: 'instagram',
      intent: 'manual',
      scope: 'full',
      status: 'pending',
    });
    const request = await UgcOperationRequest.create({
      requestKey: 'ui-phase-6d1-full-synchronization',
      accountId: row._id,
      operation: 'synchronize',
      actorId: adminId,
      synchronizationId: sync._id,
      status: 'accepted',
    });
    await UgcOperationRequest.collection.updateOne({ _id: request._id }, { $set: { createdAt: acceptedAt, updatedAt: acceptedAt } });
    await UgcOperationalAuthorization.collection.insertOne({
      authorizationKey: 'phase-6d-instagram-local-ui',
      accountId: row._id,
      provider: PROVIDER,
      platform: 'instagram',
      operations: ['profile', 'content'],
      maxContentItems: 5,
      maxProfileExecutions: 1,
      maxContentExecutions: 1,
      remainingProfile: 0,
      remainingContent: 0,
      maxExposureUsd: 0.5,
      expiresAt: new Date(Date.now() + 3600000),
      issuedBy: new mongoose.Types.ObjectId(),
      scope: 'single_use',
      status: 'consumed',
      closeReason: 'completed',
      audit: [
        { action: 'issued', actorId: new mongoose.Types.ObjectId(), at: new Date('2026-12-02T19:16:06.338Z'), note: 'single_use' },
        { action: 'consumed', actorId: adminId, at: acceptedAt, note: 'profile' },
        { action: 'consumed', actorId: adminId, at: acceptedAt, note: 'content' },
      ],
      consumed: [
        { operation: 'profile', idempotencyKey: 'ui-phase-6d1-full-synchronization:profile', at: acceptedAt },
        { operation: 'content', idempotencyKey: 'ui-phase-6d1-full-synchronization:content', at: acceptedAt },
      ],
      createdAt: new Date('2026-12-02T19:16:06.344Z'),
      updatedAt: acceptedAt,
    });
    await UgcSyncAuthorization.collection.insertOne({
      authorizationKey: 'phase-6b5-instagram-operational',
      kind: 'new_synchronization',
      accountId: row._id,
      provider: PROVIDER,
      platformAccountId: row.platformAccountId,
      profileUrl: row.canonicalProfileUrl,
      exposureExecutionIds: [profileCharge._id, contentCharge._id],
      priorExposureUsd: 0.5,
      profileCapUsd: 0.1,
      contentCapUsd: 0.4,
      newCapUsd: 0.5,
      combinedCeilingUsd: 1,
      remaining: { instagram_profile: 0, instagram_content: 0 },
      status: 'closed',
      ownerAcceptance: 'historical_exposure_retained',
      closeReason: 'completed',
      consumed: [],
    });
    await UgcRetryAuthorization.collection.insertOne({
      authorizationKey: 'phase-1f2-instagram-retry',
      accountId: row._id,
      provider: PROVIDER,
      supersedes: [profileCharge._id, contentCharge._id],
      remaining: { instagram_profile: 0, instagram_content: 0 },
      status: 'closed',
      ownerAcceptance: 'unresolved_exposure_retained',
      priorExposureUsd: 0.5,
      newCapUsd: 0.5,
      combinedCeilingUsd: 1,
      closeReason: 'completed',
    });
    await UgcSyncPolicy.create({
      accountId: row._id,
      creatorId: row.creatorId,
      platform: 'instagram',
      enabled: true,
      cooldownMs: 0,
      maxContentItems: 5,
      profileIntervalMs: 86400000,
      contentIntervalMs: 86400000,
    });
    const state = stateFor(row);
    const dispatched = await dispatchDurableOperations({
      engine: engine(state),
      synchronizationId: sync._id,
      rereadPreflight: async () => ({ ok: true, snapshot: preflight() }),
    });
    assert.equal(dispatched.results[0].code, 'exposure_unapproved');
    assert.equal(state.posts, 0);
    assert.equal((await UgcSynchronization.findById(sync._id).lean()).status, 'pending');
    assert.equal((await UgcOperationRequest.findById(request._id).lean()).status, 'accepted');
    assert.equal(await UgcProviderExecution.countDocuments({ accountId: row._id }), 2);
    const historical = await UgcProviderExecution.find({ _id: { $in: [profileCharge._id, contentCharge._id] } }).lean();
    assert.ok(historical.every((item) => item.chargeState === 'unknown' && item.actualUsd == null && item.reservedUsd > 0));
    assert.equal((await UgcSyncAuthorization.findOne({ authorizationKey: 'phase-6b5-instagram-operational' }).lean()).status, 'closed');
    assert.equal((await UgcRetryAuthorization.findOne({ authorizationKey: 'phase-1f2-instagram-retry' }).lean()).status, 'closed');
    const authorization = await UgcOperationalAuthorization.findOne({ authorizationKey: 'phase-6d-instagram-local-ui' }).lean();
    assert.equal(authorization.status, 'consumed');
    assert.equal(authorization.historicalExposure, undefined);
  });

  test('refuses a changed exposure, a missing grant, expiry, revocation, and a failed preflight', async () => {
    const row = await account({ key: 'instagram:id:guards' });
    const charges = [await unknownCharge(row, 'instagram_profile', 0.1), await unknownCharge(row, 'instagram_content', 0.4)];
    await grantAdmin();
    await issueBounded(row, charges, 'guard-instagram-sync');
    const extra = await unknownCharge(row, 'instagram_content', 0.4);
    const changed = await accept(row, 'guard-request-changed');
    assert.equal(changed.code, 'exposure_changed');
    assert.equal(await UgcOperationRequest.countDocuments({ accountId: row._id }), 0);
    await UgcProviderExecution.deleteOne({ _id: extra._id });
    const accepted = await accept(row, 'guard-request-001');
    assert.equal(accepted.accepted, true);
    await UgcOperatorGrant.updateOne({ adminId }, { $set: { updatedAt: new Date(Date.now() + 60000) } });
    const state = stateFor(row);
    const denied = await dispatchDurableOperations({
      engine: engine(state),
      synchronizationId: accepted.synchronizationId,
      rereadPreflight: async () => ({ ok: true, snapshot: preflight() }),
    });
    assert.equal(denied.results[0].code, 'operational_permission_required');
    assert.equal(state.posts, 0);
    assert.equal((await UgcSynchronization.findById(accepted.synchronizationId).lean()).status, 'pending');
    const storedRequest = await UgcOperationRequest.findOne({ requestKey: 'guard-request-001' }).lean();
    await UgcOperatorGrant.collection.updateOne({ adminId }, { $set: { updatedAt: new Date(storedRequest.createdAt.getTime() - 1000) } });
    await UgcOperationalAuthorization.updateOne({ authorizationKey: 'guard-instagram-sync' }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    const expired = await dispatchDurableOperations({
      engine: engine(state),
      synchronizationId: accepted.synchronizationId,
      now: () => new Date(),
      rereadPreflight: async () => ({ ok: true, snapshot: preflight() }),
    });
    assert.equal(expired.results[0].code, 'authorization_expired');
    await UgcOperationalAuthorization.updateOne(
      { authorizationKey: 'guard-instagram-sync' },
      { $set: { status: 'revoked', expiresAt: new Date(Date.now() + 3600000) } }
    );
    const revoked = await dispatchDurableOperations({
      engine: engine(state),
      synchronizationId: accepted.synchronizationId,
      rereadPreflight: async () => ({ ok: true, snapshot: preflight() }),
    });
    assert.equal(revoked.results[0].code, 'authorization_revoked');
    await UgcOperationalAuthorization.updateOne({ authorizationKey: 'guard-instagram-sync' }, { $set: { status: 'consumed' } });
    const request = await UgcOperationRequest.findOne({ requestKey: 'guard-request-001' }).lean();
    await UgcOperatorGrant.collection.updateOne({ adminId }, { $set: { updatedAt: new Date(request.createdAt.getTime() - 1000) } });
    const preflightFailed = await dispatchDurableOperations({
      engine: engine(state),
      synchronizationId: accepted.synchronizationId,
      rereadPreflight: async () => ({ ok: false, code: 'preflight_failed' }),
    });
    assert.equal(preflightFailed.results[0].code, 'preflight_failed');
    assert.equal(state.posts, 0);
    assert.equal((await UgcSynchronization.findById(accepted.synchronizationId).lean()).status, 'pending');
    assert.equal(await UgcProviderExecution.countDocuments({ idempotencyKey: `${accepted.synchronizationId}:instagram_profile` }), 0);
  });

  test('recovers an interrupted provider run without submitting that stage again', async () => {
    const row = await account({ platformAccountId: '1000000000000000666', key: 'instagram:id:recovery' });
    const charges = [await unknownCharge(row, 'instagram_profile', 0.1), await unknownCharge(row, 'instagram_content', 0.4)];
    await grantAdmin();
    await issueBounded(row, charges, 'recovery-instagram-sync');
    const accepted = await accept(row, 'recovery-request-001');
    await authorizePolicy(row._id, { enabled: true, cooldownMs: 0, maxContentItems: 5, now: () => new Date() });
    const state = stateFor(row);
    const shared = engine(state);
    await assert.rejects(
      () => runSynchronization({
        accountId: row._id,
        engine: shared,
        actorId: adminId,
        scope: 'full',
        intent: 'manual',
        workerId: 'binding-recovery',
        interruptAfter: 'provider',
        rereadPreflight: async () => ({ ok: true, snapshot: preflight() }),
      }),
      (err) => err.code === 'interrupted'
    );
    assert.equal(state.posts, 1);
    await UgcSynchronization.updateOne({ _id: accepted.synchronizationId }, { $set: { claimExpiresAt: new Date(0) } });
    const resumed = await dispatchDurableOperations({
      engine: shared,
      synchronizationId: accepted.synchronizationId,
      workerId: 'binding-recovery',
      rereadPreflight: async () => ({ ok: true, snapshot: preflight() }),
    });
    assert.equal(resumed.results.some((result) => result.status === 'completed'), true);
    assert.equal(state.posts, 2);
    assert.equal(await UgcProviderExecution.countDocuments({ idempotencyKey: `${accepted.synchronizationId}:instagram_profile` }), 1);
    assert.equal(await UgcProviderExecution.countDocuments({ accountId: row._id, chargeState: 'unknown' }), 2);
  });

  test('lets one of two dispatcher claims submit the bound operation', async () => {
    const row = await account({ key: 'instagram:id:concurrent' });
    const charges = [await unknownCharge(row, 'instagram_profile', 0.1), await unknownCharge(row, 'instagram_content', 0.4)];
    await grantAdmin();
    await issueBounded(row, charges, 'concurrent-instagram-sync');
    const accepted = await accept(row, 'concurrent-request-001');
    const state = stateFor(row);
    const [first, second] = await Promise.all([
      dispatchDurableOperations({
        engine: engine(state),
        synchronizationId: accepted.synchronizationId,
        workerId: 'worker-a',
        rereadPreflight: async () => ({ ok: true, snapshot: preflight() }),
      }),
      dispatchDurableOperations({
        engine: engine(state),
        synchronizationId: accepted.synchronizationId,
        workerId: 'worker-b',
        rereadPreflight: async () => ({ ok: true, snapshot: preflight() }),
      }),
    ]);
    assert.equal(state.posts, 2);
    const outcomes = [first, second].map((result) => (result.results || []).map((row) => ({ status: row.status || null, code: row.code || null })));
    assert.equal(outcomes.flat().filter((row) => row.status === 'completed').length, 1, JSON.stringify(outcomes));
    assert.equal(await UgcProviderExecution.countDocuments({ idempotencyKey: `${accepted.synchronizationId}:instagram_profile` }), 1);
    assert.equal(await UgcProviderExecution.countDocuments({ idempotencyKey: `${accepted.synchronizationId}:instagram_content` }), 1);
  });

  test('the issuance path persists approved exposure and the dispatcher runs that operation once', async () => {
    const row = await account({ platformAccountId: '1000000000000000555', key: 'instagram:id:issued-path' });
    const charges = [await unknownCharge(row, 'instagram_profile', 0.1), await unknownCharge(row, 'instagram_content', 0.4)];
    const missingGrant = await issueBoundedAuthorization({
      authorizationKey: 'issued-path-sync',
      accountId: row._id,
      provider: PROVIDER,
      platform: 'instagram',
      operations: ['profile', 'content'],
      maxContentItems: 5,
      maxProfileExecutions: 1,
      maxContentExecutions: 1,
      maxExposureUsd: 0.5,
      profileCapUsd: 0.1,
      contentCapUsd: 0.4,
      historicalExposure: { executionIds: charges.map((charge) => String(charge._id)), amountUsd: 0.5 },
      expiresAt: new Date(Date.now() + 3600000),
      scope: 'single_use',
    }, adminId);
    assert.equal(missingGrant.code, 'operational_permission_required');
    await grantAdmin();
    const mismatched = await issueBoundedAuthorization({
      authorizationKey: 'issued-path-sync',
      accountId: row._id,
      provider: PROVIDER,
      platform: 'instagram',
      operations: ['profile', 'content'],
      maxContentItems: 5,
      maxProfileExecutions: 1,
      maxContentExecutions: 1,
      maxExposureUsd: 0.5,
      profileCapUsd: 0.1,
      contentCapUsd: 0.4,
      historicalExposure: { executionIds: [String(charges[0]._id), new mongoose.Types.ObjectId().toString()], amountUsd: 0.5 },
      expiresAt: new Date(Date.now() + 3600000),
      scope: 'single_use',
    }, adminId);
    assert.equal(mismatched.code, 'exposure_changed');
    assert.equal(await UgcOperationalAuthorization.countDocuments(), 0);
    const issued = await issueBoundedAuthorization({
      authorizationKey: 'issued-path-sync',
      accountId: row._id,
      provider: PROVIDER,
      platform: 'instagram',
      operations: ['profile', 'content'],
      maxContentItems: 5,
      maxProfileExecutions: 1,
      maxContentExecutions: 1,
      maxExposureUsd: 0.5,
      profileCapUsd: 0.1,
      contentCapUsd: 0.4,
      historicalExposure: { executionIds: charges.map((charge) => String(charge._id)), amountUsd: 0.5 },
      expiresAt: new Date(Date.now() + 3600000),
      scope: 'single_use',
    }, adminId);
    assert.equal(issued.ok, true);
    const stored = await UgcOperationalAuthorization.findOne({ authorizationKey: 'issued-path-sync' }).lean();
    assert.deepEqual(stored.historicalExposure.executionIds.map(String).sort(), charges.map((charge) => String(charge._id)).sort());
    assert.equal(stored.historicalExposure.amountUsd, 0.5);
    assert.equal(String(stored.issuedBy), String(adminId));
    const accepted = await accept(row, 'issued-path-request');
    assert.equal(accepted.accepted, true);
    const state = stateFor(row);
    const dispatched = await dispatchDurableOperations({
      engine: engine(state),
      synchronizationId: accepted.synchronizationId,
      rereadPreflight: async () => ({ ok: true, snapshot: preflight() }),
    });
    assert.equal(dispatched.results.some((result) => result.status === 'completed'), true);
    assert.equal(state.posts, 2);
    const again = await accept(row, 'issued-path-request-2');
    assert.equal(again.code, 'authorization_missing');
    const historical = await UgcProviderExecution.find({ _id: { $in: charges.map((charge) => charge._id) } }).lean();
    assert.ok(historical.every((item) => item.chargeState === 'unknown' && item.actualUsd == null && item.providerRunId == null));
    assert.equal(await UgcSyncAuthorization.countDocuments(), 0);
    const replacement = replacementAuthorizationInput(new Date('2026-12-03T06:30:00.000Z'));
    assert.equal(replacement.authorizationKey, 'phase-6d-local-ui-replacement-01');
    assert.deepEqual(replacement.historicalExposure.executionIds, ['6b0d9c7f6485dc04190f76d1', '6b0d9c7f6485dc04190f76d5']);
    assert.equal(replacement.historicalExposure.amountUsd, 0.5);
  });

  test('cancels a pending synchronization that has no provider execution', async () => {
    const row = await account({ key: 'instagram:id:cancel-pending' });
    const sync = await UgcSynchronization.create({
      accountId: row._id,
      creatorId: row.creatorId,
      platform: 'instagram',
      intent: 'manual',
      scope: 'full',
      status: 'pending',
    });
    const request = await UgcOperationRequest.create({
      requestKey: 'cancel-pending-request',
      accountId: row._id,
      operation: 'synchronize',
      actorId: adminId,
      synchronizationId: sync._id,
      status: 'accepted',
    });
    const cancelled = await cancelPendingSynchronization(sync._id, 'authorization_missing_historical_exposure');
    const repeat = await cancelPendingSynchronization(sync._id, 'authorization_missing_historical_exposure');
    assert.equal(cancelled.synchronization.status, 'cancelled');
    assert.equal(cancelled.synchronization.error.code, 'authorization_missing_historical_exposure');
    assert.equal((await UgcOperationRequest.findById(request._id).lean()).status, 'cancelled');
    assert.equal(repeat.code, 'cancel_unavailable');
    assert.equal(await UgcProviderExecution.countDocuments({ accountId: row._id }), 0);
  });

  test('refuses production execution and reports multiple pending operations', async () => {
    const refused = await dispatchDurableOperations({ live: true, engine: { live: false } });
    const engineRefused = await dispatchDurableOperations({ engine: { live: true } });
    assert.equal(refused.code, 'provider_execution_disabled');
    assert.equal(engineRefused.code, 'provider_execution_disabled');
    assert.equal(refused.providerRequests, 0);
    const accountId = new mongoose.Types.ObjectId();
    assert.equal(classifyPendingSynchronizations([], accountId).code, 'nothing_pending');
    assert.equal(classifyPendingSynchronizations([
      { accountId, platform: 'instagram', scope: 'full' },
      { accountId: new mongoose.Types.ObjectId(), platform: 'instagram', scope: 'full' },
    ], accountId).code, 'multiple_pending');
    assert.equal(classifyPendingSynchronizations([
      { accountId, platform: 'instagram', scope: 'profile' },
    ], accountId).code, 'operation_mismatch');
    const ungranted = await acceptLocalOperation({
      operation: 'synchronize',
      accountId: (await account({ key: 'instagram:id:no-grant' }))._id,
      actorId: adminId,
      admin: { _id: adminId, isSuperAdmin: true, sectionAccess: ['ugc'], ugcGrants: [] },
      token: 'session',
      body: { requestKey: 'no-grant-request' },
      readPreflight: async () => preflight(),
    });
    assert.equal(ungranted.code, 'operational_permission_required');
  });
});
