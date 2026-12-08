'use strict';

const { withAccountWrite } = require('../accountWriteGate');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcOperationRequest = require('../../../models/UgcOperationRequest');
const UgcSynchronization = require('../../../models/UgcSynchronization');
const { ACTIVE_SYNC_STATUSES } = require('../../../models/UgcSynchronization');
const UgcSyncPolicy = require('../../../models/UgcSyncPolicy');
const { isMongoDuplicateKeyError } = require('../../../utils/mongoDuplicateKey');
const { decideOperation } = require('./permissions');

const SCOPE = {
  verify: 'profile',
  collect: 'full',
  'refresh-profile': 'profile',
  'refresh-content': 'content',
  synchronize: 'full',
};

const CLIENT_FINANCIAL_FIELDS = [
  'budget', 'authorization', 'authorizationKey', 'spendingLimit', 'remainingUsd', 'planId', 'pricingModel',
  'preflight', 'creditBalance', 'approval', 'profileCapUsd', 'contentCapUsd',
];

function blocked(code, message, status = 403) {
  return { ok: false, code, message, status, providerRequests: 0, accepted: false };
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
  if (requestKey.length < 8 || requestKey.length > 200) return blocked('invalid_request', 'A unique request identity is required.', 400);
  const account = await UgcCreatorAccount.findById(input.accountId).lean();
  if (!account || account.deletionStatus) return blocked('account_unavailable', 'The account does not exist.', 404);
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
  let operationRequest;
  try {
    operationRequest = await withAccountWrite(account._id, async (session) => {
      const [row] = await UgcOperationRequest.create([{
      requestKey,
      accountId: account._id,
      operation,
        actorId: input.actorId,
        status: 'accepted',
      }], { session });
      return row;
    });
    if (!operationRequest) return blocked('account_unavailable', 'The account is no longer eligible.', 409);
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
    synchronization = await withAccountWrite(account._id, async (session) => {
      const [row] = await UgcSynchronization.create([{
      accountId: account._id,
      creatorId: account.creatorId,
      platform: account.platform,
      intent: 'manual',
        scope: operation === 'verify' ? 'profile' : scope,
        status: 'pending',
      }], { session });
      return row;
    });
    if (!synchronization) return blocked('account_unavailable', 'The account is no longer eligible.', 409);
  } catch (err) {
    await UgcOperationRequest.updateOne({ requestKey }, { $set: { status: 'failed' } });
    if (isMongoDuplicateKeyError(err)) return blocked('duplicate_synchronization', 'This account already has an active synchronization.', 409);
    throw err;
  }
  await UgcOperationRequest.updateOne({ requestKey }, { $set: { synchronizationId: synchronization._id } });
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
