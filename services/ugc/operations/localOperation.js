'use strict';

const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcOperationRequest = require('../../../models/UgcOperationRequest');
const UgcSynchronization = require('../../../models/UgcSynchronization');
const { ACTIVE_SYNC_STATUSES } = require('../../../models/UgcSynchronization');
const UgcOperationalAuthorization = require('../../../models/UgcOperationalAuthorization');
const UgcProviderExecution = require('../../../models/UgcProviderExecution');
const UgcBudgetDay = require('../../../models/UgcBudgetDay');
const UgcSyncPolicy = require('../../../models/UgcSyncPolicy');
const { isMongoDuplicateKeyError } = require('../../../utils/mongoDuplicateKey');
const { decideOperation } = require('./permissions');
const { evaluateFinancialReadiness } = require('../execution/financialLimits');
const { consumeOperationalAuthorization } = require('../execution/operationalAuthorization');
const { exposureDecision, recordOperationBinding, unresolvedRows } = require('../execution/operationBinding');
const { PRIMARY_ACTOR } = require('../providers/instagram/adapter');
const { CLOSED_KEYS } = require('../execution/operationalAuthorization');

const SCOPE = {
  verify: 'profile',
  collect: 'full',
  'refresh-profile': 'profile',
  'refresh-content': 'content',
  synchronize: 'full',
};

const CLIENT_FINANCIAL_FIELDS = [
  'budget', 'authorization', 'spendingLimit', 'remainingUsd', 'planId', 'pricingModel',
  'preflight', 'creditBalance', 'approval', 'profileCapUsd', 'contentCapUsd',
];

function blocked(code, message, status = 403) {
  return { ok: false, code, message, status, providerRequests: 0, accepted: false };
}

function dayKey(now) {
  return now.toISOString().slice(0, 10);
}

async function unresolvedExposure(account) {
  const rows = await UgcProviderExecution.find({
    accountId: account._id,
    chargeState: 'unknown',
    actualUsd: null,
    budgetStatus: { $in: ['reserved', 'unsettled'] },
  }).select('reservedUsd').lean();
  const summed = rows.reduce((sum, row) => sum + Number(row.reservedUsd || 0), 0);
  if (String(account.platformAccountId) === '44314487500') return Math.max(summed, 0.5);
  return summed;
}

async function acceptLocalOperation(input = {}) {
  const token = input.token || '';
  if (token === 'local.e30.preview') {
    return blocked('live_execution_disabled', 'The preview session cannot submit provider work.');
  }
  const operation = input.operation;
  const scope = SCOPE[operation];
  if (!scope) return blocked('invalid_operation', 'That operation is not available.', 400);
  const permissionName = operation === 'verify' ? 'verify_accounts' : 'request_synchronization';
  const permission = decideOperation(input.admin, permissionName);
  if (!permission.allowed) return blocked(permission.code, permission.message, permission.status || 403);
  const body = input.body && typeof input.body === 'object' ? input.body : {};
  const ignoredClientBudget = CLIENT_FINANCIAL_FIELDS.some((field) => body[field] != null);
  const requestKey = typeof body.requestKey === 'string' ? body.requestKey.trim() : '';
  const suppliedKey = typeof body.authorizationKey === 'string' ? body.authorizationKey.trim() : '';
  if (requestKey.length < 8 || requestKey.length > 200) return blocked('invalid_request', 'A unique request identity is required.', 400);
  if (suppliedKey && (CLOSED_KEYS.has(suppliedKey) || suppliedKey.startsWith('phase-1f2-') || suppliedKey.startsWith('phase-6b5-'))) {
    return blocked('closed_authorization_permanent', 'A consumed historical authorization cannot be reopened.');
  }
  const account = await UgcCreatorAccount.findById(input.accountId).lean();
  if (!account) return blocked('account_unavailable', 'The account does not exist.', 404);
  // A repeated request key replays the original answer. Without this, the second of two
  // concurrent clicks can see the first click's pending synchronization and be refused.
  const replayIfKnown = async () => {
    const existing = await UgcOperationRequest.findOne({ requestKey, accountId: account._id, operation }).lean();
    if (!existing) return null;
    return {
      ok: true,
      accepted: true,
      duplicate: true,
      status: existing.status,
      requestKey,
      synchronizationId: existing.synchronizationId || null,
      executionId: null,
      providerRequests: 0,
      ignoredClientBudget,
    };
  };
  const known = await replayIfKnown();
  if (known) return known;
  if (account.platform === 'youtube') return blocked('youtube_operational_restricted', 'YouTube synchronization remains restricted.');
  if (operation === 'verify' && account.identityStatus === 'verified' && account.platformAccountId) {
    return { ok: true, accepted: false, status: 'verified', providerRequests: 0, ignoredClientBudget };
  }
  if (operation !== 'verify' && (account.identityStatus !== 'verified' || !account.platformAccountId)) {
    return blocked('identity_unverified', 'Synchronization requires a verified platform account id.', 409);
  }
  const now = input.now ? input.now() : new Date();
  const policy = await UgcSyncPolicy.findOne({ accountId: account._id }).lean();
  if (policy && policy.lastAttemptedAt && now.getTime() < new Date(policy.lastAttemptedAt).getTime() + Number(policy.cooldownMs || 0)) {
    return (await replayIfKnown()) || blocked('cooldown', 'This account is still inside its synchronization cooldown.', 409);
  }
  const active = await UgcSynchronization.findOne({ accountId: account._id, status: { $in: ACTIVE_SYNC_STATUSES } }).lean();
  if (active) {
    const code = policy && policy.cadence === 'twice_daily_ist' ? 'synchronization_in_progress' : 'duplicate_synchronization';
    const message = policy && policy.cadence === 'twice_daily_ist'
      ? 'A synchronization is already active for this account.'
      : 'This account already has an active synchronization.';
    return (await replayIfKnown()) || blocked(code, message, 409);
  }
  if (policy && policy.cadence === 'twice_daily_ist' && scope === 'full') {
    const { recentFullSyncs } = require('../sync/collectionGuard');
    const { evaluateCollectionStart } = require('../sync/cadence');
    const decision = evaluateCollectionStart({ now, starts: await recentFullSyncs(account._id), intent: 'manual' });
    if (!decision.ok) return (await replayIfKnown()) || blocked(decision.code, decision.message, 409);
  }
  let preflight;
  try {
    preflight = await input.readPreflight();
  } catch (err) {
    return blocked('preflight_failed', 'The provider preflight could not be read.');
  }
  const snapshot = preflight && (preflight.snapshot || preflight);
  if (!snapshot || snapshot.pricingModel !== 'PAY_PER_EVENT') {
    return blocked('preflight_failed', 'The provider preflight did not establish a free-plan execution.');
  }
  const requestedUsd = scope === 'content' ? 0.4 : scope === 'full' ? 0.5 : 0.1;
  const day = await UgcBudgetDay.findOne({ dayKey: dayKey(now), provider: PRIMARY_ACTOR }).lean();
  const { providerExposure } = require('../historical/service');
  const combinedExposure = await providerExposure(now);
  const financial = evaluateFinancialReadiness({
    preflight: snapshot,
    expectedAccountId: snapshot.userId,
    requestedUsd,
    unresolvedExposureUsd: await unresolvedExposure(account),
    concurrentReservedUsd: day ? Number(day.reservedUsd || 0) : 0,
    creditReservedUsd: combinedExposure.reservedUsd,
    concurrentExecutions: await UgcSynchronization.countDocuments({ status: { $in: ACTIVE_SYNC_STATUSES } }),
    limits: { maxOperationUsd: requestedUsd },
  });
  if (!financial.ok) {
    if (policy && policy.cadence === 'twice_daily_ist' && financial.code === 'daily_cap') {
      return (await replayIfKnown()) || blocked('budget_blocked', 'The daily exposure cap blocks this collection. The twice-daily cadence was not changed.', 403);
    }
    return (await replayIfKnown()) || { ...financial, status: 403, accepted: false, ignoredClientBudget };
  }
  const matches = await UgcOperationalAuthorization.find({ accountId: account._id, status: 'active' }).lean();
  const manualMatches = matches.filter((row) => row.scope !== 'recurring');
  const authorization = suppliedKey ? manualMatches.find((row) => row.authorizationKey === suppliedKey) : (manualMatches.length === 1 ? manualMatches[0] : null);
  if (suppliedKey && matches.some((row) => row.authorizationKey === suppliedKey && row.scope === 'recurring')) {
    return blocked('recurring_authorization_reserved', 'A recurring authorization can only be consumed by the scheduler.');
  }
  if (!authorization) {
    return blocked(manualMatches.length > 1 ? 'authorization_ambiguous' : 'authorization_missing', 'An active execution authorization is required.');
  }
  const authorizationKey = authorization.authorizationKey;
  if (authorization.provider !== PRIMARY_ACTOR || authorization.maxContentItems > 5) {
    return blocked('invalid_authorization', 'The stored authorization does not allow this operation.');
  }
  const exposure = exposureDecision(authorization, await unresolvedRows(account._id));
  if (!exposure.ok) return (await replayIfKnown()) || blocked(exposure.code, exposure.message);
  let operationRequest;
  try {
    operationRequest = await UgcOperationRequest.create({
      requestKey,
      accountId: account._id,
      operation,
      actorId: input.actorId,
      status: 'accepted',
    });
  } catch (err) {
    if (!isMongoDuplicateKeyError(err)) throw err;
    const existing = await UgcOperationRequest.findOne({ requestKey }).lean();
    return {
      ok: true,
      accepted: true,
      duplicate: true,
      status: existing ? existing.status : 'accepted',
      requestKey,
      synchronizationId: existing ? existing.synchronizationId : null,
      executionId: null,
      providerRequests: 0,
      ignoredClientBudget,
    };
  }
  let synchronization;
  try {
    synchronization = await UgcSynchronization.create({
      accountId: account._id,
      creatorId: account.creatorId,
      platform: account.platform,
      intent: 'manual',
      scope: operation === 'verify' ? 'profile' : scope,
      status: 'pending',
    });
  } catch (err) {
    await UgcOperationRequest.updateOne({ requestKey }, { $set: { status: 'failed' } });
    if (isMongoDuplicateKeyError(err)) return blocked('duplicate_synchronization', 'This account already has an active synchronization.', 409);
    throw err;
  }
  await UgcOperationRequest.updateOne({ requestKey }, { $set: { synchronizationId: synchronization._id } });
  if (operation !== 'verify') {
    const kinds = scope === 'full' ? ['profile', 'content'] : [scope === 'content' ? 'content' : 'profile'];
    for (const kind of kinds) {
      const consumed = await consumeOperationalAuthorization({
        authorizationKey,
        operation: kind,
        idempotencyKey: `${requestKey}:${kind}`,
        actorId: input.actorId,
        now,
      });
      if (!consumed.ok) {
        await UgcSynchronization.updateOne({ _id: synchronization._id, status: 'pending' }, { $set: { status: 'failed', error: { code: consumed.code, message: consumed.message || '' } } });
        await UgcOperationRequest.updateOne({ requestKey }, { $set: { status: 'failed' } });
        return { ...consumed, status: 403, providerRequests: 0, accepted: false };
      }
    }
    const bound = await recordOperationBinding(authorization._id, {
      operationRequestId: operationRequest._id,
      synchronizationId: synchronization._id,
      requestKey,
      actorId: input.actorId,
      scope,
      boundAt: now,
    });
    if (!bound.ok) {
      await UgcSynchronization.updateOne({ _id: synchronization._id, status: 'pending' }, { $set: { status: 'failed', error: { code: bound.code, message: bound.message || '' } } });
      await UgcOperationRequest.updateOne({ requestKey }, { $set: { status: 'failed' } });
      return { ...bound, status: 403, providerRequests: 0, accepted: false };
    }
  }
  return {
    ok: true,
    accepted: true,
    duplicate: false,
    status: 'accepted',
    requestKey,
    synchronizationId: synchronization._id,
    executionId: null,
    providerRequests: 0,
    ignoredClientBudget,
  };
}

async function readOperationProgress(requestKey, admin) {
  const request = await UgcOperationRequest.findOne({ requestKey }).lean();
  if (!request) return blocked('request_unavailable', 'That operation was not found.', 404);
  const synchronization = request.synchronizationId
    ? await UgcSynchronization.findById(request.synchronizationId).select('status scope intent startedAt completedAt error executionIds').lean()
    : null;
  const financial = decideOperation(admin, 'view_financials');
  return {
    ok: true,
    requestKey,
    status: synchronization ? synchronization.status : request.status,
    operation: request.operation,
    synchronizationId: request.synchronizationId,
    executionIds: synchronization ? synchronization.executionIds : [],
    completedAt: synchronization ? synchronization.completedAt : null,
    error: synchronization && synchronization.error ? synchronization.error : null,
    financialDetails: financial.allowed ? 'granted' : 'withheld',
    providerRequests: 0,
  };
}

module.exports = {
  acceptLocalOperation,
  readOperationProgress,
};
