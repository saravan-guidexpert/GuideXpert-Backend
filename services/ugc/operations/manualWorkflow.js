'use strict';

const { withAccountWrite } = require('../accountWriteGate');
const { isMongoDuplicateKeyError } = require('../../../utils/mongoDuplicateKey');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcOperationRequest = require('../../../models/UgcOperationRequest');
const UgcSynchronization = require('../../../models/UgcSynchronization');
const { decideOperation } = require('./permissions');
const { evaluateFinancialReadiness } = require('../execution/financialLimits');
const { consumeOperationalAuthorization } = require('../execution/operationalAuthorization');
const { requestManualRefresh } = require('../sync/manual');

const SCOPE = {
  verify: null,
  initial_collection: 'full',
  refresh_profile: 'profile',
  refresh_content: 'content',
  full_synchronization: 'full',
};

function blocked(code, message) {
  return { ok: false, code, message, providerRequests: 0, duplicate: false };
}

async function claimRequest(requestKey, accountId, operation) {
  try {
    const created = await withAccountWrite(accountId, async (session) => {
      const [row] = await UgcOperationRequest.create([{ requestKey, accountId, operation, status: 'accepted' }], { session });
      return row;
    });
    if (!created) return { owner: false, unavailable: true };
    return { owner: true, request: created.toObject() };
  } catch (err) {
    if (!isMongoDuplicateKeyError(err)) throw err;
    const existing = await UgcOperationRequest.findOne({ requestKey }).lean();
    return { owner: false, request: existing };
  }
}

async function requestOperationalSynchronization(input = {}) {
  const permission = decideOperation(input.admin, 'request_synchronization');
  if (!permission.allowed) return blocked(permission.code, permission.message);
  const scope = SCOPE[input.operation];
  if (!scope) return blocked('invalid_operation', 'That synchronization operation is not available.');
  if (!input.requestKey) return blocked('invalid_request', 'A unique request identity is required.');
  const account = await UgcCreatorAccount.findById(input.accountId).lean();
  if (!account) return blocked('account_unavailable', 'The account does not exist.');
  if (account.platform === 'youtube') return blocked('youtube_operational_restricted', 'YouTube synchronization remains restricted.');
  if (input.live === true || !input.engine || input.engine.live === true) {
    return blocked('provider_execution_disabled', 'Live provider submission is disabled.');
  }
  const financial = evaluateFinancialReadiness(input.financial || {});
  if (!financial.ok) return financial;
  const claim = await claimRequest(input.requestKey, account._id, input.operation);
  if (claim.unavailable) return blocked('account_unavailable', 'The account is no longer eligible.');
  if (!claim.owner) {
    const existing = claim.request && claim.request.synchronizationId
      ? await UgcSynchronization.findById(claim.request.synchronizationId).lean()
      : null;
    return {
      ok: true,
      duplicate: true,
      providerRequests: 0,
      status: existing ? existing.status : 'accepted',
      synchronizationId: claim.request ? claim.request.synchronizationId : null,
    };
  }
  if (account.identityStatus !== 'verified' || !account.platformAccountId) {
    await UgcOperationRequest.updateOne({ requestKey: input.requestKey }, { $set: { status: 'failed' } });
    return blocked('identity_unverified', 'Synchronization requires a verified platform account id.');
  }
  const operations = scope === 'full' ? ['profile', 'content'] : [scope === 'content' ? 'content' : 'profile'];
  for (const operation of operations) {
    const consumed = await consumeOperationalAuthorization({
      authorizationKey: input.authorizationKey,
      operation,
      idempotencyKey: `${input.requestKey}:${operation}`,
      actorId: input.actorId,
      now: input.now ? input.now() : new Date(),
    });
    if (!consumed.ok) {
      await UgcOperationRequest.updateOne({ requestKey: input.requestKey }, { $set: { status: 'failed' } });
      return { ...consumed, providerRequests: 0, duplicate: false };
    }
  }
  const started = Date.now();
  const result = await requestManualRefresh({
    accountId: account._id,
    engine: input.engine,
    actorId: input.actorId,
    budget: input.budget,
    now: input.now,
    workerId: input.workerId || 'ugc-operational-request',
    scope,
    live: false,
  });
  if (result && result.synchronization && result.synchronization._id) {
    await UgcOperationRequest.updateOne(
      { requestKey: input.requestKey },
      { $set: { synchronizationId: result.synchronization._id, status: result.ok === false ? 'failed' : 'completed' } }
    );
  }
  return {
    ...result,
    duplicate: false,
    providerRequests: result && result.providerRequests != null ? result.providerRequests : null,
    elapsedMs: Date.now() - started,
  };
}

module.exports = {
  requestOperationalSynchronization,
};
