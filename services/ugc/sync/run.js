'use strict';

const crypto = require('crypto');
const UgcBudgetDay = require('../../../models/UgcBudgetDay');
const UgcContent = require('../../../models/UgcContent');
const UgcContentAssociation = require('../../../models/UgcContentAssociation');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcProviderExecution = require('../../../models/UgcProviderExecution');
const UgcSyncPolicy = require('../../../models/UgcSyncPolicy');
const UgcOperationRequest = require('../../../models/UgcOperationRequest');
const UgcSynchronization = require('../../../models/UgcSynchronization');
const { ACTIVE_SYNC_STATUSES } = require('../../../models/UgcSynchronization');
const { isMongoDuplicateKeyError } = require('../../../utils/mongoDuplicateKey');
const { createPoller } = require('../execution/poller');
const { ingestExecution } = require('../ingestion/orchestrator');
const { assertOffline, loadEligibleAccount } = require('./policy');
const { verifyProviderPreflight } = require('../execution/providerPreflight');
const { assertCumulativeAllowance, assertStagePreflight, evaluateOperationBinding } = require('../execution/operationBinding');

const TERMINAL_EXECUTION = new Set(['succeeded', 'failed', 'cancelled', 'ambiguous_submission', 'timed_out']);

function failure(code, message, extra) {
  return { ok: false, code, message, ...extra };
}

function operationsFor(platform, scope) {
  if (platform === 'instagram' && scope === 'profile') return ['instagram_profile'];
  if (platform === 'instagram' && scope === 'content') return ['instagram_content'];
  if (platform === 'instagram') return ['instagram_profile', 'instagram_content'];
  if (scope === 'profile') return ['youtube_channel'];
  if (scope === 'content') return ['youtube_uploads'];
  return ['youtube_metadata'];
}

function contentLimit(policy) {
  const value = policy && policy.maxContentItems;
  if (!Number.isInteger(value) || value < 1) return 5;
  return Math.min(value, 5);
}

function providerName(platform) {
  return platform === 'instagram' ? 'instagram-data-api/instagram-scraper' : 'youtube-data-api-v3';
}

function contentIdentity(item) {
  const field = item && item.platformContentId;
  if (!field) return null;
  if (typeof field === 'string') return field;
  return field.availability === 'present' ? field.value : null;
}

async function knownContentIds(accountId) {
  const links = await UgcContentAssociation.find({ accountId }).select('contentId').lean();
  if (links.length === 0) return new Set();
  const rows = await UgcContent.find({ _id: { $in: links.map((link) => link.contentId) } }).select('platformContentId').lean();
  return new Set(rows.map((row) => row.platformContentId));
}

async function openUnknownCharge(accountId) {
  return UgcProviderExecution.findOne({
    accountId,
    status: { $in: ['failed', 'cancelled', 'timed_out', 'ambiguous_submission'] },
    chargeState: 'unknown',
    budgetStatus: { $in: ['reserved', 'unsettled'] },
  }).lean();
}

async function spendingBlocked(provider) {
  return UgcBudgetDay.findOne({ provider, spendingRestricted: true }).lean();
}

async function claimSync(input) {
  const active = await UgcSynchronization.findOne({
    accountId: input.accountId,
    status: { $in: ACTIVE_SYNC_STATUSES },
  }).lean();
  if (active && active.claimExpiresAt && active.claimExpiresAt > input.now && active.claimOwner !== input.workerId) {
    return failure('duplicate_synchronization', 'This account already has an active synchronization.');
  }
  if (active) {
    const claimed = await UgcSynchronization.findOneAndUpdate(
      {
        _id: active._id,
        status: { $in: ACTIVE_SYNC_STATUSES },
        $or: [{ claimExpiresAt: null }, { claimExpiresAt: { $lte: input.now } }, { claimOwner: input.workerId }],
      },
      {
        $set: {
          claimToken: input.token,
          claimOwner: input.workerId,
          claimExpiresAt: new Date(input.now.getTime() + input.leaseMs),
          status: active.status === 'pending' ? 'processing' : active.status,
        },
      },
      { new: true }
    ).lean();
    if (!claimed) return failure('duplicate_synchronization', 'This account already has an active synchronization.');
    return { ok: true, synchronization: claimed, resumed: true };
  }
  try {
    const created = await UgcSynchronization.create({
      accountId: input.accountId,
      creatorId: input.creatorId,
      platform: input.platform,
      intent: input.intent,
      scope: input.scope,
      status: 'processing',
      claimToken: input.token,
      claimOwner: input.workerId,
      claimExpiresAt: new Date(input.now.getTime() + input.leaseMs),
      startedAt: input.now,
    });
    return { ok: true, synchronization: created.toObject(), resumed: false };
  } catch (err) {
    if (!isMongoDuplicateKeyError(err)) throw err;
    return failure('duplicate_synchronization', 'This account already has an active synchronization.');
  }
}

async function drive(engine, execution, workerId, deadline) {
  let current = execution;
  if (current.status === 'queued') {
    const submitted = await engine.submitExecution(current._id, workerId);
    current = await engine.readExecution(current._id);
    if (!submitted.ok && (!current || !TERMINAL_EXECUTION.has(current.status))) return submitted;
  }
  const poller = createPoller(engine);
  while (current && ['submitted', 'running', 'submitting'].includes(current.status)) {
    if (Date.now() > deadline) {
      return failure('invocation_budget', 'The synchronization invocation budget ended while the provider was still running.');
    }
    await poller.runOnce(workerId);
    current = await engine.readExecution(current._id);
  }
  return { ok: true, execution: current };
}

async function finalize(sync, status, code, message, now) {
  const updated = await UgcSynchronization.findOneAndUpdate(
    { _id: sync._id, claimToken: sync.claimToken },
    {
      $set: {
        status,
        completedAt: now,
        claimExpiresAt: new Date(0),
        error: { code: code || null, message: message || null },
      },
    },
    { new: true }
  ).lean();
  return {
    ok: status === 'completed',
    status,
    code: code || null,
    message: message || null,
    synchronization: updated,
  };
}

async function releaseClaim(sync, code, message, status) {
  const updated = await UgcSynchronization.findOneAndUpdate(
    { _id: sync._id, claimToken: sync.claimToken },
    {
      $set: {
        status,
        claimExpiresAt: new Date(0),
        claimOwner: null,
        claimToken: null,
        error: { code, message },
      },
    },
    { new: true }
  ).lean();
  return { ok: false, status, code, message, synchronization: updated, providerRequests: 0 };
}

async function holdForIngestion(sync, code, message) {
  const updated = await UgcSynchronization.findOneAndUpdate(
    { _id: sync._id, claimToken: sync.claimToken },
    {
      $set: {
        status: 'awaiting_ingestion',
        claimExpiresAt: new Date(0),
        error: { code, message },
      },
    },
    { new: true }
  ).lean();
  return {
    ok: false,
    status: 'awaiting_ingestion',
    code,
    message,
    synchronization: updated,
  };
}

async function scheduleNext(policy, status, now, scope) {
  if (policy && policy.cadence === 'twice_daily_ist') {
    await UgcSyncPolicy.updateOne({ _id: policy._id }, {
      $set: {
        lastSucceededAt: status === 'completed' ? now : policy.lastSucceededAt,
        consecutiveFailures: status === 'completed' ? 0 : Number(policy.consecutiveFailures || 0) + 1,
        claimExpiresAt: new Date(0),
      },
    });
    return;
  }
  const interval = scope === 'content' ? policy.contentIntervalMs : policy.profileIntervalMs;
  const failures = status === 'completed' ? 0 : policy.consecutiveFailures + 1;
  const delay = status === 'completed'
    ? interval
    : Math.min(policy.cooldownMs * (2 ** Math.min(failures, 4)), 86400000);
  await UgcSyncPolicy.updateOne({ _id: policy._id }, {
    $set: {
      lastSucceededAt: status === 'completed' ? now : policy.lastSucceededAt,
      nextEligibleAt: new Date(now.getTime() + delay),
      consecutiveFailures: failures,
      claimExpiresAt: new Date(0),
    },
  });
}

async function runSynchronization(input) {
  assertOffline(input);
  if (!input || !input.engine || typeof input.engine.createExecution !== 'function') {
    return failure('invalid_configuration', 'The existing execution engine is required.');
  }
  if (!input.actorId) return failure('unauthorized', 'Synchronization requires an authorized actor.');
  const now = input.now ? input.now() : new Date();
  const accountId = input.accountId;
  const active = await UgcSynchronization.findOne({ accountId, status: { $in: ACTIVE_SYNC_STATUSES } }).lean();
  const eligible = await loadEligibleAccount(accountId);
  const policy = await UgcSyncPolicy.findOne({ accountId }).lean();
  if (!active) {
    if (!eligible.ok) return { ok: false, status: 'skipped', code: eligible.code, message: eligible.message };
    if (!policy || policy.enabled !== true) return failure('synchronization_disabled', 'Synchronization is disabled for this account.');
    if (input.intent === 'manual' && policy.lastAttemptedAt && now.getTime() < new Date(policy.lastAttemptedAt).getTime() + policy.cooldownMs) {
      return failure('cooldown', 'This account is still inside its synchronization cooldown.');
    }
    if (await spendingBlocked(providerName(eligible.account.platform))) {
      return failure('spending_restricted', 'Spending is restricted for this provider.');
    }
    if (await openUnknownCharge(accountId) && !input.syncAuthorizationKey) {
      return failure('unknown_charge', 'An unknown provider charge is still unresolved.');
    }
    const scope = input.scope || 'full';
    if (operationsFor(eligible.account.platform, scope).includes('youtube_uploads') && !policy.uploadsPlaylistId) {
      return failure('playlist_unavailable', 'A stored uploads playlist is required before a content-only YouTube refresh.');
    }
  }
  const account = eligible.ok ? eligible.account : await UgcCreatorAccount.findById(accountId).lean();
  if (!account || !policy) return failure('account_unavailable', 'The tracked account does not have a synchronization policy.');
  let operationPermit = null;
  let blockNewSubmission = null;
  if (active && active.intent === 'scheduled' && !input.syncAuthorizationKey) {
    const binding = await evaluateOperationBinding({ synchronizationId: active._id, now });
    if (!binding.ok) {
      if (!active.executionIds || active.executionIds.length === 0) {
        return { ok: false, code: binding.code, message: binding.message, status: active.status, providerRequests: 0 };
      }
      blockNewSubmission = binding.code;
    } else {
      operationPermit = { ...binding.permit, scheduled: true };
    }
  } else if (active && !input.syncAuthorizationKey && await openUnknownCharge(account._id)) {
    const binding = await evaluateOperationBinding({ synchronizationId: active._id, now });
    if (!binding.ok) {
      return { ok: false, code: binding.code, message: binding.message, status: active.status, providerRequests: 0 };
    }
    operationPermit = binding.permit;
  }
  const scope = active ? active.scope : (input.scope || 'full');
  const claim = await claimSync({
    accountId: account._id,
    creatorId: account.creatorId,
    platform: account.platform,
    intent: active ? active.intent : (input.intent || 'manual'),
    scope,
    now,
    workerId: input.workerId || 'ugc-sync',
    token: crypto.randomBytes(16).toString('hex'),
    leaseMs: Number.isFinite(input.leaseMs) ? input.leaseMs : 30000,
  });
  if (!claim.ok) return claim;
  if (!claim.resumed) await UgcSyncPolicy.updateOne({ _id: policy._id }, { $set: { lastAttemptedAt: now } });
  const unresolved = await openUnknownCharge(account._id);
  const exposurePermitted = !unresolved || Boolean(input.syncAuthorizationKey) || Boolean(operationPermit && operationPermit.exposureAccepted);
  const allowSubmit = eligible.ok && policy.enabled === true && !(await spendingBlocked(providerName(account.platform))) && exposurePermitted;
  try {
    return await executeClaim(claim.synchronization, {
      ...input,
      now,
      account,
      policy,
      scope,
      allowSubmit,
      operationPermit,
      blockNewSubmission,
      resumed: claim.resumed,
    });
  } catch (err) {
    if (err && err.code === 'interrupted') throw err;
    return finalize(claim.synchronization, 'failed', err.code || 'synchronization_failed', err.message, now);
  }
}

async function executeClaim(sync, input) {
  if (sync && sync.occurrenceWindow) {
    const { revalidateScheduledSubmission } = require('./collectionGuard');
    const timing = await revalidateScheduledSubmission(sync, input.now);
    if (timing.action === 'wait') {
      return releaseClaim(sync, timing.code || 'spacing_deferred', timing.message, 'pending');
    }
    if (timing.action === 'cancel') {
      await UgcSynchronization.updateOne(
        { _id: sync._id, claimToken: sync.claimToken },
        {
          $set: {
            status: 'cancelled',
            completedAt: input.now,
            claimExpiresAt: new Date(0),
            claimOwner: null,
            claimToken: null,
            error: { code: timing.code || 'window_elapsed', message: timing.message },
          },
        }
      );
      await UgcOperationRequest.updateOne({ synchronizationId: sync._id }, { $set: { status: 'cancelled' } });
      return { ok: false, status: 'cancelled', code: timing.code || 'window_elapsed', message: timing.message, providerRequests: 0 };
    }
    if (sync.notBefore && (!sync.executionIds || sync.executionIds.length === 0)) {
      await UgcSynchronization.updateOne({ _id: sync._id }, { $set: { startedAt: input.now } });
    }
  }
  const operations = operationsFor(input.account.platform, input.scope);
  const known = await knownContentIds(input.account._id);
  const deadline = Date.now() + (Number.isFinite(input.invocationBudgetMs) ? input.invocationBudgetMs : 30000);
  const outcomes = [];
  for (const operation of operations) {
    if (Date.now() > deadline) {
      await UgcSynchronization.updateOne(
        { _id: sync._id, claimToken: sync.claimToken },
        { $set: { status: 'awaiting_provider', claimExpiresAt: new Date(0) } }
      );
      return failure('invocation_budget', 'The synchronization invocation budget ended before another operation.', { status: 'awaiting_provider' });
    }
    let execution = await UgcProviderExecution.findOne({ idempotencyKey: `${sync._id}:${operation}` }).lean();
    if (!execution) {
      if (input.policy && input.policy.paused === true) {
        return releaseClaim(
          sync,
          'automatic_paused',
          'Automatic synchronization is paused. No new provider run was submitted.',
          (sync.executionIds || []).length ? 'awaiting_provider' : 'pending'
        );
      }
      if (input.blockNewSubmission) {
        return releaseClaim(
          sync,
          input.blockNewSubmission,
          'A new provider run was not submitted.',
          (sync.executionIds || []).length ? 'awaiting_provider' : 'pending'
        );
      }
      if (!input.allowSubmit) {
        outcomes.push({ operation, ok: false, code: 'submission_blocked' });
        break;
      }
      if (input.operationPermit && (input.operationPermit.exposureAccepted || input.operationPermit.scheduled === true)) {
        const fresh = typeof input.rereadPreflight === 'function' ? await input.rereadPreflight() : null;
        const snapshot = fresh && fresh.snapshot ? fresh.snapshot : null;
        const cap = operation === 'instagram_profile' ? input.operationPermit.profileCapUsd : operation === 'instagram_content' ? input.operationPermit.contentCapUsd : 0;
        let preflight = failure('preflight_failed', 'The provider preflight could not be read.');
        if (snapshot && input.operationPermit.exposureAccepted) {
          preflight = await assertStagePreflight(input.operationPermit, snapshot, cap, input.now);
        } else if (snapshot && verifyProviderPreflight(snapshot).ok) {
          preflight = await assertCumulativeAllowance(input.operationPermit);
        }
        if (!preflight.ok) {
          if (outcomes.length === 0 && (sync.executionIds || []).length === 0) {
            return releaseClaim(sync, preflight.code, preflight.message, 'pending');
          }
          return releaseClaim(sync, preflight.code, preflight.message, 'awaiting_provider');
        }
        input.preflight = snapshot;
      }
      if (operation === 'instagram_content' && input.syncAuthorizationKey && typeof input.rereadPreflight === 'function') {
        const fresh = await input.rereadPreflight();
        if (!fresh || fresh.ok !== true || !fresh.snapshot) {
          outcomes.push({ operation, ok: false, code: 'preflight_failed' });
          break;
        }
        input.preflight = fresh.snapshot;
      }
      const capped = operation === 'instagram_profile' ? 0.1 : operation === 'instagram_content' ? 0.4 : 0;
      const created = await input.engine.createExecution({
        creatorId: input.account.creatorId,
        accountId: input.account._id,
        operation,
        idempotencyKey: `${sync._id}:${operation}`,
        maxApprovedUsd: capped,
        resultsLimit: operation === 'instagram_content'
          ? (input.operationPermit ? input.operationPermit.maxContentItems : contentLimit(input.policy))
          : undefined,
        maxResults: operation.startsWith('youtube') ? contentLimit(input.policy) : undefined,
        uploadsPlaylistId: operation === 'youtube_uploads' ? input.policy.uploadsPlaylistId : undefined,
        trackedAccountId: input.account.platformAccountId,
        actorId: input.actorId,
        syncAuthorizationKey: input.syncAuthorizationKey,
        operationPermit: input.operationPermit,
        preflight: input.preflight,
      });
      if (!created.ok) {
        outcomes.push({ operation, ok: false, code: created.code });
        break;
      }
      execution = created.execution;
    }
    await UgcSynchronization.updateOne({ _id: sync._id }, { $addToSet: { executionIds: execution._id } });
    if (input.interruptAfter === 'execution' && outcomes.length === 0 && execution.status === 'queued') {
      throw Object.assign(new Error('Synchronization stopped before provider submission.'), { code: 'interrupted', step: 'execution' });
    }
    if (!TERMINAL_EXECUTION.has(execution.status)) {
      if (!input.allowSubmit) {
        outcomes.push({ operation, ok: false, code: 'submission_blocked' });
        break;
      }
      await UgcSynchronization.updateOne({ _id: sync._id, claimToken: sync.claimToken }, { $set: { status: 'awaiting_provider' } });
      const driven = await drive(input.engine, execution, sync.claimOwner, deadline);
      if (!driven.ok) {
        await UgcSynchronization.updateOne(
          { _id: sync._id, claimToken: sync.claimToken },
          { $set: { status: 'awaiting_provider', claimExpiresAt: new Date(0), error: { code: driven.code, message: driven.message } } }
        );
        return failure(driven.code, driven.message, { status: 'awaiting_provider' });
      }
      execution = driven.execution;
    }
    if (input.interruptAfter === 'provider' && outcomes.length === 0) {
      throw Object.assign(new Error('Synchronization stopped before ingestion.'), { code: 'interrupted', step: 'provider' });
    }
    if (!execution || execution.status !== 'succeeded') {
      outcomes.push({ operation, ok: false, code: execution ? execution.status : 'missing_execution' });
      if ((execution && execution.chargeState === 'unknown') || input.syncAuthorizationKey || input.operationPermit) break;
      continue;
    }
    await UgcSynchronization.updateOne({ _id: sync._id, claimToken: sync.claimToken }, { $set: { status: 'awaiting_ingestion' } });
    const ingested = await ingestExecution(execution._id, { clock: () => input.now });
    if (ingested.ingestion) {
      await UgcSynchronization.updateOne({ _id: sync._id }, { $addToSet: { ingestionIds: ingested.ingestion._id } });
    }
    if (!ingested.ok) {
      return holdForIngestion(sync, ingested.code || 'ingestion_failed', ingested.message || 'Ingestion did not complete. The provider operation was not submitted again.');
    }
    const playlist = execution.result && execution.result.profile && execution.result.profile.uploadsPlaylistId && execution.result.profile.uploadsPlaylistId.value;
    if (playlist) await UgcSyncPolicy.updateOne({ _id: input.policy._id }, { $set: { uploadsPlaylistId: playlist } });
    const returned = (execution.result && Array.isArray(execution.result.content) ? execution.result.content : [])
      .map(contentIdentity)
      .filter((id) => typeof id === 'string');
    await UgcSynchronization.updateOne({ _id: sync._id }, {
      $addToSet: {
        discoveredContentIds: { $each: returned.filter((id) => !known.has(id)) },
        refreshedContentIds: { $each: returned.filter((id) => known.has(id)) },
      },
    });
    outcomes.push({ operation, ok: true });
    if (input.interruptAfter === 'ingestion') {
      throw Object.assign(new Error('Synchronization stopped after ingestion.'), { code: 'interrupted', step: 'ingestion' });
    }
  }
  const succeeded = outcomes.filter((item) => item.ok).length;
  const status = succeeded === operations.length ? 'completed' : succeeded > 0 ? 'partially_completed' : 'failed';
  await scheduleNext(input.policy, status, input.now, input.scope);
  const firstFailure = outcomes.find((item) => !item.ok);
  return finalize(
    sync,
    status,
    firstFailure && firstFailure.code,
    firstFailure ? 'A synchronization operation did not complete.' : null,
    input.now
  );
}

async function cancelPendingSynchronization(syncId, reason) {
  const code = typeof reason === 'string' && /^[a-z0-9_]{1,80}$/.test(reason) ? reason : 'cancelled';
  const updated = await UgcSynchronization.findOneAndUpdate(
    { _id: syncId, status: 'pending', executionIds: { $size: 0 } },
    {
      $set: {
        status: 'cancelled',
        completedAt: new Date(),
        error: { code, message: 'The pending synchronization was cancelled before provider submission.' },
      },
    },
    { new: true }
  ).lean();
  if (!updated) return failure('cancel_unavailable', 'A synchronization with provider work cannot be cancelled here.');
  await UgcOperationRequest.updateOne(
    { synchronizationId: updated._id, status: 'accepted' },
    { $set: { status: 'cancelled' } }
  );
  return { ok: true, synchronization: updated };
}

module.exports = {
  runSynchronization,
  cancelPendingSynchronization,
  operationsFor,
};
