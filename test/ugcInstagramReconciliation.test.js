'use strict';

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('path');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');
const UgcCreator = require('../models/UgcCreator');
const UgcCreatorAccount = require('../models/UgcCreatorAccount');
const UgcProviderExecution = require('../models/UgcProviderExecution');
const UgcBudgetDay = require('../models/UgcBudgetDay');
const UgcChargeRevision = require('../models/UgcChargeRevision');
const UgcRetryAuthorization = require('../models/UgcRetryAuthorization');
const { applyChargeRevision } = require('../services/ugc/execution/chargeRevision');
const { consumeRetryAuthorization, issuePhase1F2Authorization } = require('../services/ugc/execution/retryAuthorization');
const {
  PROFILE_EXECUTION_ID,
  CONTENT_EXECUTION_ID,
  CLOSED_AUTHORIZATION_KEY,
  proposeInstagramReconciliation,
  runCli,
} = require('../services/ugc/execution/instagramReconciliation');

const ACCOUNT_ID = '6b0d9c7f6485dc04190f76c8';
const PROVIDER = 'instagram-data-api/instagram-scraper';

function storedEvidence() {
  return {
    executions: [
      {
        _id: PROFILE_EXECUTION_ID,
        accountId: ACCOUNT_ID,
        provider: PROVIDER,
        operation: 'instagram_profile',
        status: 'failed',
        providerRunId: null,
        reservedUsd: 0.1,
        actualUsd: null,
        maxApprovedUsd: 0.1,
        chargeState: 'unknown',
        budgetStatus: 'unsettled',
      },
      {
        _id: CONTENT_EXECUTION_ID,
        accountId: ACCOUNT_ID,
        provider: PROVIDER,
        operation: 'instagram_content',
        status: 'failed',
        providerRunId: null,
        reservedUsd: 0.4,
        actualUsd: null,
        maxApprovedUsd: 0.4,
        chargeState: 'unknown',
        budgetStatus: 'unsettled',
      },
    ],
    budget: {
      provider: PROVIDER,
      dayKey: '2026-11-30',
      reservedUsd: 0.5,
      settledUsd: 0.003233,
      spendingRestricted: false,
      unsettledExecutionIds: [PROFILE_EXECUTION_ID, CONTENT_EXECUTION_ID],
    },
    authorization: {
      authorizationKey: CLOSED_AUTHORIZATION_KEY,
      status: 'closed',
      closeReason: 'completed',
      ownerAcceptance: 'unresolved_exposure_retained',
      priorExposureUsd: 0.5,
      remaining: { instagram_profile: 0, instagram_content: 0 },
    },
    ownerStatement: { plan: 'FREE', availableCreditsUsd: 5, paidExpenditureInr: 0 },
  };
}

describe('Instagram reconciliation proposal', () => {
  test('retains the unresolved exposure and does not propose a zero charge', () => {
    const proposal = proposeInstagramReconciliation(storedEvidence());
    assert.equal(proposal.ok, true);
    assert.equal(proposal.applicable, false);
    assert.equal(proposal.writes, false);
    assert.equal(proposal.retainExposure, true);
    assert.equal(proposal.reopenClosedAuthorization, false);
    assert.equal(proposal.newAuthorizationSupported, false);
    assert.equal(proposal.revision, null);
    assert.equal(proposal.billingCycle, 'unverified');
    assert.equal(proposal.availableCreditsAreNotProof, true);
    assert.equal(proposal.scope.maxContentItems, 5);
    assert.equal(proposal.scope.fallbackProvider, false);
    assert.equal(proposal.scope.includeViews, false);
  });

  test('rejects evidence that would clear the reservation', () => {
    const evidence = storedEvidence();
    evidence.executions[0].actualUsd = 0;
    evidence.executions[0].chargeState = 'known';
    const proposal = proposeInstagramReconciliation(evidence);
    assert.equal(proposal.ok, false);
    assert.equal(proposal.code, 'evidence_mismatch');
    assert.equal(proposal.writes, false);
  });

  test('refuses execute and approve before any provider call', () => {
    const planned = runCli([]);
    assert.equal(planned.exitCode, 0);
    assert.equal(planned.body.executed, false);
    assert.equal(planned.body.providerRequests, 0);
    const executed = runCli(['--execute', '--approve', 'phase-6b4-instagram-one-profile-latest-5']);
    assert.equal(executed.exitCode, 2);
    assert.equal(executed.body.code, 'financial_blocker_retained');
    assert.equal(executed.body.providerRequests, 0);
    assert.equal(executed.body.writesDatabase, false);
  });

  test('the command process exits without a database connection', () => {
    const script = path.join(__dirname, '..', 'scripts', 'ugcInstagramOperationalSync.js');
    const planned = spawnSync(process.execPath, [script], { encoding: 'utf8' });
    assert.equal(planned.status, 0);
    assert.equal(JSON.parse(planned.stdout).providerRequests, 0);
    const refused = spawnSync(process.execPath, [script, '--execute'], { encoding: 'utf8' });
    assert.equal(refused.status, 2);
    assert.equal(JSON.parse(refused.stdout).code, 'financial_blocker_retained');
  });
});

describe('Instagram unresolved charge safety', { timeout: 180000, concurrency: 1 }, () => {
  let mongo;
  let adminId;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_instagram_reconciliation_test' });
    adminId = new mongoose.Types.ObjectId();
    const creator = await UgcCreator.create({ displayName: 'Validation creator', createdBy: adminId, updatedBy: adminId });
    const account = await UgcCreatorAccount.create({
      _id: ACCOUNT_ID,
      creatorId: creator._id,
      platform: 'instagram',
      platformAccountId: '44314487500',
      handle: '___venkat.__.32',
      canonicalProfileUrl: 'https://www.instagram.com/___venkat.__.32/',
      normalizedAccountKey: 'instagram:id:44314487500',
      identityStatus: 'verified',
      status: 'active',
      createdBy: adminId,
      updatedBy: adminId,
    });
    await UgcProviderExecution.create({
      _id: PROFILE_EXECUTION_ID,
      creatorId: creator._id,
      accountId: account._id,
      platform: 'instagram',
      provider: PROVIDER,
      operation: 'instagram_profile',
      idempotencyKey: 'validation-instagram-profile',
      status: 'failed',
      estimatedUsd: 0.001193,
      reservedUsd: 0.1,
      actualUsd: null,
      maxApprovedUsd: 0.1,
      estimatedQuotaUnits: 0,
      chargeState: 'unknown',
      budgetStatus: 'unsettled',
      budgetDayKey: '2026-11-30',
      request: { profileUrl: account.canonicalProfileUrl },
      createdBy: adminId,
      updatedBy: adminId,
    });
    await UgcProviderExecution.create({
      _id: CONTENT_EXECUTION_ID,
      creatorId: creator._id,
      accountId: account._id,
      platform: 'instagram',
      provider: PROVIDER,
      operation: 'instagram_content',
      idempotencyKey: 'validation-instagram-content',
      status: 'failed',
      estimatedUsd: 0.00204,
      reservedUsd: 0.4,
      actualUsd: null,
      maxApprovedUsd: 0.4,
      estimatedQuotaUnits: 0,
      chargeState: 'unknown',
      budgetStatus: 'unsettled',
      budgetDayKey: '2026-11-30',
      request: { profileUrl: account.canonicalProfileUrl, resultsLimit: 5 },
      createdBy: adminId,
      updatedBy: adminId,
    });
    await UgcBudgetDay.create({
      dayKey: '2026-11-30',
      provider: PROVIDER,
      limitUsd: 1,
      limitQuota: 0,
      reservedUsd: 0.5,
      settledUsd: 0.003233,
      executionIds: [PROFILE_EXECUTION_ID, CONTENT_EXECUTION_ID],
      unsettledExecutionIds: [PROFILE_EXECUTION_ID, CONTENT_EXECUTION_ID],
      spendingRestricted: false,
    });
    await UgcRetryAuthorization.create({
      authorizationKey: CLOSED_AUTHORIZATION_KEY,
      accountId: account._id,
      provider: PROVIDER,
      supersedes: [PROFILE_EXECUTION_ID, CONTENT_EXECUTION_ID],
      remaining: { instagram_profile: 0, instagram_content: 0 },
      status: 'closed',
      ownerAcceptance: 'unresolved_exposure_retained',
      priorExposureUsd: 0.5,
      newCapUsd: 0.5,
      combinedCeilingUsd: 1,
      closeReason: 'completed',
    });
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  test('a null charge is not revised and a fabricated zero does not settle the reservation', async () => {
    const absent = await applyChargeRevision({
      revisionKey: 'phase-6b4-null-charge',
      executionId: PROFILE_EXECUTION_ID,
      provider: PROVIDER,
      dayKey: '2026-11-30',
      previousActualUsd: null,
      revisedActualUsd: 0,
      maxApprovedUsd: 0.1,
    });
    assert.equal(absent.code, 'charge_mismatch');
    assert.equal(await UgcChargeRevision.countDocuments({ revisionKey: 'phase-6b4-null-charge' }), 0);

    const fabricated = await applyChargeRevision({
      revisionKey: 'phase-6b4-fabricated-zero',
      executionId: PROFILE_EXECUTION_ID,
      provider: PROVIDER,
      dayKey: '2026-11-30',
      previousActualUsd: 0,
      revisedActualUsd: 0,
      maxApprovedUsd: 0.1,
    });
    assert.equal(fabricated.ok, false);
    assert.equal(fabricated.code, 'charge_mismatch');
    const execution = await UgcProviderExecution.findById(PROFILE_EXECUTION_ID).lean();
    assert.equal(execution.actualUsd, null);
    assert.equal(execution.chargeState, 'unknown');
    assert.equal(execution.budgetStatus, 'unsettled');
    const budget = await UgcBudgetDay.findOne({ provider: PROVIDER, dayKey: '2026-11-30' }).lean();
    assert.equal(budget.reservedUsd, 0.5);
    assert.equal(budget.settledUsd, 0.003233);
  });

  test('the closed authorization is not reopened and a new key is refused', async () => {
    const issued = await issuePhase1F2Authorization(ACCOUNT_ID);
    assert.equal(issued.ok, true);
    assert.equal(issued.already, true);
    assert.equal(issued.authorization.status, 'closed');
    const consumed = await consumeRetryAuthorization({
      authorizationKey: CLOSED_AUTHORIZATION_KEY,
      accountId: ACCOUNT_ID,
      operation: 'instagram_profile',
      idempotencyKey: 'phase-1f2-instagram-profile',
      supersededExecutionId: PROFILE_EXECUTION_ID,
    });
    assert.equal(consumed.ok, false);
    assert.equal(consumed.code, 'retry_not_authorized');
    const replacement = await consumeRetryAuthorization({
      authorizationKey: 'phase-6b4-instagram-operational',
      accountId: ACCOUNT_ID,
      operation: 'instagram_profile',
      idempotencyKey: 'phase-6b4-instagram-profile',
      supersededExecutionId: PROFILE_EXECUTION_ID,
    });
    assert.equal(replacement.code, 'retry_not_authorized');
    const stored = await UgcRetryAuthorization.findOne({ authorizationKey: CLOSED_AUTHORIZATION_KEY }).lean();
    assert.equal(stored.status, 'closed');
    assert.equal(stored.remaining.instagram_profile, 0);
    assert.equal(stored.remaining.instagram_content, 0);
  });
});
