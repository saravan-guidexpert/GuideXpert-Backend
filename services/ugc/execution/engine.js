'use strict';

const { randomUUID } = require('crypto');
const UgcCreator = require('../../../models/UgcCreator');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcProviderExecution = require('../../../models/UgcProviderExecution');
const { isMongoDuplicateKeyError } = require('../../../utils/mongoDuplicateKey');
const { providerError } = require('../providers/shared/errors');
const { PRIMARY_ACTOR, estimateInstagramUsd } = require('../providers/instagram/adapter');
const { presentInstagramItem } = require('../normalizers/instagram');
const { assertTransition, TERMINAL } = require('./states');
const { sanitizeError } = require('./sanitize');
const { pollingDelay } = require('./poller');
const { createBudgetPolicy, assertBudgetPolicy, unrestrictedBudgetPolicy } = require('./policy');
const budget = require('./budget');
const { withAccountWrite } = require('../accountWriteGate');
const { consumeRetryAuthorization, recordConsumedExecution, restoreRetryAuthorization } = require('./retryAuthorization');

const YOUTUBE_PROVIDER = 'youtube-data-api-v3';
const ACTIVE_STATUSES = ['queued', 'submitting', 'submitted', 'running', 'ambiguous_submission', 'timed_out'];
const UNCONFIRMED_RELEASE_MS = 24 * 60 * 60 * 1000;
const ABANDONED_READ_MS = 15 * 60 * 1000;
const RELEASABLE_OPERATIONS = new Set(['instagram_profile', 'instagram_content', 'youtube_channel', 'youtube_uploads', 'youtube_metadata']);

function platformFor(operation) {
  return operation.startsWith('youtube_') ? 'youtube' : 'instagram';
}

const HISTORY_OPERATION = 'instagram_content_history';
const HISTORY_LEDGER = `${PRIMARY_ACTOR}#historical`;
const HISTORY_MAX_ITEMS = 100;

function estimateFor(operation, request) {
  if (operation === 'instagram_profile') return estimateInstagramUsd('profile', 1);
  if (operation === 'instagram_content' || operation === HISTORY_OPERATION) return estimateInstagramUsd('content', request.resultsLimit);
  return 0;
}

// The daily ledger row. A historical batch has its own row so it never reserves against, or settles into,
// the scheduled-synchronization allowance.
function ledgerProviderOf(execution) {
  return execution.ledgerProvider || execution.provider;
}

function quotaFor(operation) {
  if (operation === 'youtube_channel') return 1;
  if (operation === 'youtube_uploads') return 2;
  if (operation === 'youtube_metadata') return 3;
  return 0;
}

function sameIntent(existing, input) {
  return existing.operation === input.operation
    && String(existing.accountId) === String(input.accountId)
    && existing.request.profileUrl === input.request.profileUrl
    && existing.maxApprovedUsd === input.maxApprovedUsd
    && existing.request.resultsLimit === (input.request.resultsLimit || null)
    && (existing.request.olderThanDate || null) === (input.request.olderThanDate || null);
}

function createExecutionEngine(options = {}) {
  const policy = assertBudgetPolicy(options.policy || (options.unrestricted === true ? unrestrictedBudgetPolicy() : createBudgetPolicy({
    dailyLimitUsd: options.dailyLimitUsd,
    dailyQuotaUnits: options.dailyQuotaUnits,
  })));
  const now = typeof options.now === 'function' ? options.now : () => new Date();
  const leaseMs = options.leaseMs || 30000;
  const requestTimeoutMs = options.requestTimeoutMs || Math.min(20000, leaseMs - 1);
  if (requestTimeoutMs >= leaseMs) {
    throw providerError('budget_restriction', 'A provider request must time out before its lease expires.', { retryable: false });
  }
  const invocationBudgetMs = options.invocationBudgetMs == null ? 25000 : options.invocationBudgetMs;
  if (!Number.isFinite(invocationBudgetMs) || invocationBudgetMs <= 0) {
    throw providerError('budget_restriction', 'An invocation time budget is required.', { retryable: false });
  }
  const monotonicNow = typeof options.monotonicNow === 'function' ? options.monotonicNow : Date.now;
  const pollIntervalMs = options.pollIntervalMs || 20000;
  const maxBackoffMs = options.maxBackoffMs || 120000;
  const maxPollDurationMs = options.maxPollDurationMs || 15 * 60 * 1000;
  const pollBatchSize = options.pollBatchSize || 5;
  // After this long no provider run can still be alive (runs are submitted with a much shorter provider timeout),
  // so a job whose outcome was never confirmed may safely give up its account slot.
  const unconfirmedReleaseMs = options.unconfirmedReleaseMs || UNCONFIRMED_RELEASE_MS;
  const abandonedReadMs = options.abandonedReadMs || ABANDONED_READ_MS;
  const secrets = Array.isArray(options.redactSecrets) ? options.redactSecrets : [];
  const hooks = options.hooks || {};
  const adapters = {
    instagram: options.instagram || null,
    youtube: options.youtube || null,
  };

  function clock() {
    return new Date(now());
  }

  function failure(code, message) {
    return { ok: false, code, message };
  }

  async function writeOwned(execution, patch, nextStatus, transitionOptions) {
    if (nextStatus) assertTransition(execution.status, nextStatus, transitionOptions);
    const updated = await UgcProviderExecution.findOneAndUpdate(
      { _id: execution._id, leaseToken: execution.leaseToken, status: execution.status },
      { $set: { ...patch, ...(nextStatus ? { status: nextStatus } : {}), updatedBy: execution.updatedBy } },
      { new: true }
    ).lean();
    if (!updated) return failure('stale_worker', 'The execution lease is no longer current.');
    return { ok: true, execution: updated };
  }

  function olderThan(execution, ms) {
    // Measured from when the provider could first have started, not from when the problem was noticed.
    const since = execution.submittedAt || execution.startedAt || execution.ambiguousAt || execution.createdAt;
    return Boolean(since) && clock().getTime() - new Date(since).getTime() > ms;
  }

  function leaseExpired(execution) {
    return !execution.leaseExpiresAt || new Date(execution.leaseExpiresAt) <= clock();
  }

  async function closeStale(execution, status) {
    const patch = { status, completedAt: clock(), leaseToken: null, leaseExpiresAt: null, leaseOwner: null, nextPollAt: null };
    // A queued job never reached the provider, so its charge is a known zero.
    if (execution.status === 'queued') {
      Object.assign(patch, { chargeState: 'known', actualUsd: 0 });
      if (execution.budgetStatus === 'reserved') {
        const ledger = await applyLedger({ ...execution, ...patch });
        if (!ledgerAccepted(ledger)) return;
        patch.budgetStatus = 'settled';
      }
    }
    // Charge fields of a submitted job are left as they are: an unreported charge stays visible for reconciliation.
    await UgcProviderExecution.updateOne({ _id: execution._id, status: execution.status }, { $set: patch });
  }

  /** True only when the provider can no longer be working on this Instagram job. */
  async function providerHasFinished(execution) {
    if (execution.providerRunId && adapters.instagram && typeof adapters.instagram.getRun === 'function') {
      try {
        const run = await adapters.instagram.getRun(execution.providerRunId);
        return run.outcome !== 'pending';
      } catch {
        return olderThan(execution, unconfirmedReleaseMs);
      }
    }
    return olderThan(execution, unconfirmedReleaseMs);
  }

  /**
   * One account operation holds one slot. This frees the slot when the job holding it is finished or abandoned,
   * and never while a provider run may still be working. Historical batches are not touched.
   */
  async function releaseStale({ accountId, operation, exceptKey }) {
    if (!RELEASABLE_OPERATIONS.has(operation)) return;
    const holder = () => UgcProviderExecution.findOne({
      accountId,
      operation,
      status: { $in: ACTIVE_STATUSES },
      ...(exceptKey ? { idempotencyKey: { $ne: exceptKey } } : {}),
    }).lean();
    let execution = await holder();
    if (!execution) return;
    if (execution.status === 'submitting' || execution.settlementPending) {
      await recoverInterrupted({ accountId });
      execution = await holder();
      if (!execution) return;
    }
    if (execution.status === 'queued') {
      if (leaseExpired(execution) && olderThan(execution, abandonedReadMs)) await closeStale(execution, 'cancelled');
      return;
    }
    // YouTube reads start no run and no charge, so an interrupted one can simply be repeated.
    if (execution.platform === 'youtube') {
      const interrupted = execution.status === 'timed_out' || execution.status === 'ambiguous_submission';
      if (interrupted || (leaseExpired(execution) && olderThan(execution, abandonedReadMs))) await closeStale(execution, 'failed');
      return;
    }
    if (execution.status === 'submitted' || execution.status === 'running') {
      if (adapters.instagram && olderThan(execution, maxPollDurationMs)) {
        await pollOne(execution._id, 'ugc-stale-release', monotonicNow());
        execution = await holder();
      }
    }
    if (execution && (execution.status === 'timed_out' || execution.status === 'ambiguous_submission')) {
      if (await providerHasFinished(execution)) await closeStale(execution, 'failed');
    }
  }

  async function createExecution(input) {
    const operation = input && input.operation;
    const platform = platformFor(operation || '');
    if (!UgcProviderExecution.OPERATIONS.includes(operation)) return failure('invalid_configuration', 'The operation is not supported.');
    const creator = await UgcCreator.findById(input.creatorId).lean();
    if (!creator) return failure('not_found', 'Creator not found.');
    const account = await UgcCreatorAccount.findOne({ _id: input.accountId, creatorId: input.creatorId }).lean();
    if (!account) return failure('account_not_found', 'Account not found for this creator.');
    if (creator.status !== 'active') return failure('creator_archived', 'Archived creators cannot start an execution.');
    if (account.status !== 'active') return failure('account_archived', 'Archived accounts cannot start an execution.');
    if (account.deletionStatus) return failure('account_deletion_in_progress', 'An account in deletion cannot start an execution.');
    if (account.platform !== platform) return failure('invalid_configuration', 'The account platform does not match the operation.');
    await releaseStale({ accountId: account._id, operation, exceptKey: input.idempotencyKey });
    const unrestricted = input.unrestricted === true;
    // Permanent automation does not stop on a failed run whose charge was never reported. A run that may still be
    // billing is an ambiguous submission, which stays active and blocks a duplicate on its own.
    const openCharge = unrestricted ? null : await UgcProviderExecution.findOne({
      accountId: account._id,
      operation,
      status: { $in: ['failed', 'cancelled'] },
      chargeState: 'unknown',
      budgetStatus: { $in: ['reserved', 'unsettled'] },
    }).lean();
    let retryConsumed = null;
    if (openCharge) {
      const existingRetry = input.idempotencyKey
        ? await UgcProviderExecution.findOne({ idempotencyKey: input.idempotencyKey }).lean()
        : null;
      if (existingRetry && String(existingRetry._id) !== String(openCharge._id)) {
        const same = existingRetry.operation === operation
          && String(existingRetry.accountId) === String(account._id)
          && existingRetry.request.profileUrl === account.canonicalProfileUrl
          && existingRetry.maxApprovedUsd === input.maxApprovedUsd;
        if (same) return { ok: true, created: false, execution: existingRetry };
        return failure('duplicate_execution', 'This idempotency key was used for a different execution.');
      }
    }
    const request = {
      profileUrl: account.canonicalProfileUrl,
      resultsLimit: input.resultsLimit || null,
      maxResults: input.maxResults || null,
      uploadsPlaylistId: input.uploadsPlaylistId || null,
      pageToken: input.pageToken || null,
      trackedAccountId: input.trackedAccountId || null,
      olderThanDate: input.olderThanDate || null,
      historicalCollectionId: input.historicalCollectionId || null,
      historicalChunkIndex: Number.isInteger(input.historicalChunkIndex) ? input.historicalChunkIndex : null,
    };
    if (operation === 'instagram_content' && (!Number.isInteger(request.resultsLimit) || request.resultsLimit < 1 || request.resultsLimit > 5)) {
      return failure('budget_restriction', 'Content retrieval must request between 1 and 5 items.');
    }
    if (operation !== HISTORY_OPERATION && (request.historicalCollectionId || request.olderThanDate)) {
      return failure('invalid_configuration', 'Only a historical batch may carry a historical checkpoint.');
    }
    if (operation === HISTORY_OPERATION) {
      if (!Number.isInteger(request.resultsLimit) || request.resultsLimit < 1 || request.resultsLimit > HISTORY_MAX_ITEMS) {
        return failure('budget_restriction', `A historical batch must request between 1 and ${HISTORY_MAX_ITEMS} items.`);
      }
      if (request.olderThanDate && !/^\d{4}-\d{2}-\d{2}$/.test(request.olderThanDate)) {
        return failure('invalid_configuration', 'The historical checkpoint must be a calendar date.');
      }
      // A historical batch exists only for its own confirmed job and current batch. This is what keeps the larger
      // batch size away from every other caller.
      const UgcHistoricalCollection = require('../../../models/UgcHistoricalCollection');
      const job = request.historicalCollectionId && request.historicalChunkIndex != null
        ? await UgcHistoricalCollection.findOne({
          _id: request.historicalCollectionId,
          accountId: account._id,
          status: { $in: ['authorized', 'queued', 'collecting'] },
          'currentChunk.index': request.historicalChunkIndex,
        }).lean()
        : null;
      if (!job || !job.currentChunk || job.currentChunk.limit !== request.resultsLimit
        || (job.currentChunk.olderThanDate || null) !== request.olderThanDate) {
        return failure('historical_authorization_required', 'A historical batch requires its own confirmed collection.');
      }
    }
    if ((operation === 'youtube_uploads') && !request.uploadsPlaylistId) {
      return failure('invalid_configuration', 'An uploads playlist id is required.');
    }
    const estimatedUsd = estimateFor(operation, request);
    const maxApprovedUsd = unrestricted ? estimatedUsd : input.maxApprovedUsd;
    if (!unrestricted) {
      if (typeof maxApprovedUsd !== 'number' || !Number.isFinite(maxApprovedUsd) || maxApprovedUsd < estimatedUsd) {
        return failure('budget_restriction', 'The approved expenditure does not cover the estimate.');
      }
      if (platform === 'instagram' && (maxApprovedUsd <= 0 || maxApprovedUsd > 1)) {
        return failure('budget_restriction', 'The Instagram charge cap must be greater than 0 and at most 1.');
      }
    }
    const payload = {
      creatorId: creator._id,
      accountId: account._id,
      platform,
      provider: platform === 'instagram' ? PRIMARY_ACTOR : YOUTUBE_PROVIDER,
      operation,
      idempotencyKey: input.idempotencyKey,
      estimatedUsd,
      maxApprovedUsd,
      capEnforced: !unrestricted,
      estimatedQuotaUnits: quotaFor(operation),
      ledgerProvider: operation === HISTORY_OPERATION ? HISTORY_LEDGER : null,
      request,
      createdBy: input.actorId,
      updatedBy: input.actorId,
    };
    let syncConsumed = null;
    let operationPermit = null;
    if (input.operationPermit) {
      if (input.syncAuthorizationKey || input.retryAuthorizationKey) {
        return failure('invalid_configuration', 'A bound operation cannot also use a historical authorization.');
      }
      const { assertSubmissionPermit } = require('./operationBinding');
      const permitted = await assertSubmissionPermit(input.operationPermit, {
        operation,
        idempotencyKey: input.idempotencyKey,
        maxApprovedUsd,
        resultsLimit: request.resultsLimit,
        now: clock(),
      });
      if (!permitted.ok) {
        return { ok: false, code: permitted.code, message: permitted.message, execution: openCharge };
      }
      operationPermit = permitted.permit;
    } else if (openCharge && !retryConsumed) {
      if (input.syncAuthorizationKey && input.retryAuthorizationKey) {
        return failure('invalid_configuration', 'A new synchronization cannot also retry the historical submission.');
      }
      if (input.syncAuthorizationKey) {
        const { consumeSyncAuthorization } = require('./syncAuthorization');
        const consumed = await consumeSyncAuthorization({
          authorizationKey: input.syncAuthorizationKey,
          accountId: account._id,
          platformAccountId: account.platformAccountId,
          profileUrl: account.canonicalProfileUrl,
          operation,
          idempotencyKey: input.idempotencyKey,
          maxApprovedUsd,
          resultsLimit: request.resultsLimit,
          preflight: input.preflight,
          dayKey: budget.dayKeyFrom(clock()),
        });
        if (!consumed.ok) {
          return {
            ok: false,
            code: consumed.code === 'authorization_exhausted' ? 'duplicate_operation' : consumed.code,
            message: consumed.message,
            execution: openCharge,
          };
        }
        syncConsumed = operation;
      } else {
        const consumed = await consumeRetryAuthorization({
          authorizationKey: input.retryAuthorizationKey,
          accountId: account._id,
          operation,
          idempotencyKey: input.idempotencyKey,
          supersededExecutionId: openCharge._id,
        });
        if (!consumed.ok) {
          return {
            ok: false,
            code: 'duplicate_operation',
            message: 'An earlier execution for this account operation still has an unknown provider charge.',
            execution: openCharge,
          };
        }
        retryConsumed = operation;
      }
    }
    try {
      const created = await withAccountWrite(account._id, async (session) => {
        const [execution] = await UgcProviderExecution.create([payload], { session });
        return execution;
      });
      if (!created) {
        if (retryConsumed) await restoreRetryAuthorization(retryConsumed);
        if (syncConsumed) await restoreSyncAuthorization(input.syncAuthorizationKey, syncConsumed);
        return failure('account_deletion_in_progress', 'The account is no longer eligible for new provider work.');
      }
      if (retryConsumed) await recordConsumedExecution(retryConsumed, created._id);
      if (operationPermit) {
        const { recordStageSubmission } = require('./operationBinding');
        await recordStageSubmission(operationPermit, operation, created._id);
      }
      if (syncConsumed) {
        const { recordSyncConsumption } = require('./syncAuthorization');
        await recordSyncConsumption(input.syncAuthorizationKey, syncConsumed, created._id);
      }
      return { ok: true, created: true, execution: created.toObject() };
    } catch (err) {
      if (!isMongoDuplicateKeyError(err)) {
        if (retryConsumed) await restoreRetryAuthorization(retryConsumed);
        if (syncConsumed) {
          const { restoreSyncAuthorization } = require('./syncAuthorization');
          await restoreSyncAuthorization(input.syncAuthorizationKey, syncConsumed);
        }
        throw err;
      }
      const existing = await UgcProviderExecution.findOne({ idempotencyKey: input.idempotencyKey }).lean();
      if (existing && sameIntent(existing, payload)) {
        if (operationPermit) {
          const { recordStageSubmission } = require('./operationBinding');
          await recordStageSubmission(operationPermit, operation, existing._id);
        }
        return { ok: true, created: false, execution: existing };
      }
      const active = await UgcProviderExecution.findOne({
        accountId: account._id,
        operation,
        status: { $in: ACTIVE_STATUSES },
      }).lean();
      if (active) return { ok: false, code: 'duplicate_operation', message: 'This account operation is already active.', execution: active };
      return failure('duplicate_execution', 'This idempotency key was used for a different execution.');
    }
  }

  function exceedsCap(execution, actualUsd) {
    if (execution.capEnforced === false) return false;
    return typeof actualUsd === 'number' && actualUsd - Number(execution.maxApprovedUsd) > 1e-9;
  }

  function terminalBudgetStatus(execution) {
    if (execution.chargeState === 'known' && exceedsCap(execution, execution.actualUsd)) return 'restricted';
    return execution.chargeState === 'known' ? 'settled' : 'unsettled';
  }

  async function ensureReserved(execution, session = null) {
    if (execution.budgetStatus === 'reserved') return { ok: true, execution };
    if (execution.budgetStatus !== 'none') return failure('budget_restriction', 'This execution is not waiting for a budget reservation.');
    const existingHold = await budget.findExistingReservation(ledgerProviderOf(execution), execution._id, session);
    const dayKey = existingHold ? existingHold.dayKey : budget.dayKeyFrom(clock());
    const reserved = existingHold
      ? { ok: true, already: true, day: existingHold }
      : await budget.reserveExecution({
        dayKey,
        provider: ledgerProviderOf(execution),
        executionId: execution._id,
        usd: execution.maxApprovedUsd,
        quota: execution.estimatedQuotaUnits,
        policy,
        session,
      });
    if (!reserved.ok) {
      await UgcProviderExecution.updateOne(
        { _id: execution._id, status: 'queued', budgetStatus: 'none' },
        { $set: { status: 'failed', budgetStatus: 'rejected', completedAt: clock(), error: { code: 'budget_restriction', message: 'The daily provider limit would be exceeded.' } } },
        { session }
      );
      return failure('budget_restriction', 'The daily provider limit would be exceeded.');
    }
    if (!reserved.already && hooks.afterReserve) await hooks.afterReserve(execution);
    const updated = await UgcProviderExecution.findOneAndUpdate(
      { _id: execution._id, status: 'queued', budgetStatus: 'none' },
      {
        $set: {
          budgetStatus: 'reserved',
          budgetDayKey: dayKey,
          reservedUsd: execution.maxApprovedUsd,
          reservedQuotaUnits: execution.estimatedQuotaUnits,
        },
      },
      { new: true, session }
    ).lean();
    return { ok: true, execution: updated || await UgcProviderExecution.findById(execution._id).session(session).lean() };
  }

  async function markSubmissionIntent(executionId, workerId, session) {
    const current = clock();
    return UgcProviderExecution.findOneAndUpdate(
      {
        _id: executionId,
        status: 'queued',
        budgetStatus: 'reserved',
        $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $lte: current } }],
      },
      {
        $set: {
          status: 'submitting',
          attemptCount: 1,
          startedAt: current,
          leaseToken: randomUUID(),
          leaseOwner: workerId,
          leaseExpiresAt: new Date(current.getTime() + leaseMs),
        },
      },
      { new: true, session }
    ).lean();
  }

  async function renewLease(execution) {
    const current = clock();
    return UgcProviderExecution.findOneAndUpdate(
      { _id: execution._id, leaseToken: execution.leaseToken, status: execution.status },
      { $set: { leaseExpiresAt: new Date(current.getTime() + leaseMs) } },
      { new: true }
    ).lean();
  }

  function budgetRemaining(startedAt) {
    if (startedAt == null) return requestTimeoutMs;
    return invocationBudgetMs - (monotonicNow() - startedAt);
  }

  async function runBounded(execution, work, startedAt) {
    const owned = await renewLease(execution);
    if (!owned) return failure('stale_worker', 'The execution lease is no longer current.');
    const remaining = budgetRemaining(startedAt);
    if (remaining <= 0) return { ok: false, code: 'invocation_budget', execution: owned };
    const waitMs = Math.min(requestTimeoutMs, remaining);
    let timer;
    let expired = false;
    try {
      const result = await Promise.race([
        Promise.resolve().then(work),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            expired = true;
            const error = new Error('The provider request exceeded the local time limit.');
            error.code = 'timeout';
            reject(error);
          }, waitMs);
          if (timer.unref) timer.unref();
        }),
      ]);
      if (expired) return { ok: false, timedOut: true, invocationLimited: waitMs < requestTimeoutMs, execution: owned };
      return { ok: true, result, execution: owned };
    } catch (err) {
      if (expired || (err && (err.code === 'timeout' || err.code === 'network_timeout' || err.name === 'AbortError'))) {
        return { ok: false, timedOut: true, invocationLimited: waitMs < requestTimeoutMs, execution: owned, error: err };
      }
      return { ok: false, timedOut: false, execution: owned, error: err };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function ledgerDay(execution) {
    return execution.budgetDayKey || budget.dayKeyFrom(execution.startedAt || execution.createdAt || clock());
  }

  async function applyLedger(execution) {
    if (execution.chargeState === 'known' && typeof execution.actualUsd === 'number') {
      const input = {
        dayKey: ledgerDay(execution),
        provider: ledgerProviderOf(execution),
        executionId: execution._id,
        reservedUsd: execution.reservedUsd,
        actualUsd: execution.actualUsd,
      };
      if (exceedsCap(execution, execution.actualUsd)) return budget.restrictForOverCap(input);
      return budget.settleKnownCharge(input);
    }
    return budget.markChargeUnsettled({
      dayKey: ledgerDay(execution),
      provider: ledgerProviderOf(execution),
      executionId: execution._id,
    });
  }

  async function commitOutcome(execution, { nextStatus, actualUsd, chargeState, result, error, patch = {} }) {
    const overCap = chargeState === 'known' && exceedsCap(execution, actualUsd);
    const resolvedStatus = overCap ? 'failed' : nextStatus;
    const resolvedError = overCap
      ? { code: 'budget_restriction', message: 'The provider charge exceeded the approved cap. Further spending for this provider is stopped.' }
      : (error || { code: null, message: null });
    const prepared = await writeOwned(execution, {
      actualUsd: chargeState === 'known' ? actualUsd : null,
      chargeState,
      result: result === undefined ? execution.result : result,
      error: resolvedError,
      settlementPending: true,
      pendingStatus: resolvedStatus,
      ...patch,
    });
    if (!prepared.ok) return prepared;
    if (hooks.afterSettlementPersist) await hooks.afterSettlementPersist(prepared.execution);
    const ledger = await applyLedger(prepared.execution);
    if (!ledgerAccepted(ledger)) return { ok: false, code: ledger.code || 'budget_missing', execution: prepared.execution };
    if (hooks.afterLedger) await hooks.afterLedger(prepared.execution);
    return finishTerminal(prepared.execution, resolvedStatus, {
      budgetStatus: terminalBudgetStatus(prepared.execution),
      settlementPending: false,
      pendingStatus: null,
    });
  }

  async function finishTerminal(execution, nextStatus, patch) {
    return writeOwned(execution, {
      leaseToken: null,
      leaseExpiresAt: null,
      leaseOwner: null,
      nextPollAt: null,
      completedAt: nextStatus === 'ambiguous_submission' ? null : clock(),
      ambiguousAt: nextStatus === 'ambiguous_submission' ? clock() : execution.ambiguousAt,
      ...patch,
    }, nextStatus);
  }

  function ledgerAccepted(ledger) {
    return Boolean(ledger && (ledger.ok || ledger.code === 'already_settled'));
  }

  async function rememberQuota(execution, knownUnits) {
    if (typeof knownUnits !== 'number') return execution;
    const accounted = await budget.accountQuota({
      dayKey: ledgerDay(execution),
      provider: ledgerProviderOf(execution),
      executionId: execution._id,
      knownUnits,
    });
    if (!accounted.ok) return execution;
    const written = await writeOwned(execution, { quotaAccounted: knownUnits, consumedQuotaUnits: knownUnits });
    return written.ok ? written.execution : execution;
  }

  async function readInstagram(execution, run) {
    const items = await adapters.instagram.getDatasetItems(run);
    const retrievedAt = clock().toISOString();
    if (execution.operation === 'instagram_profile') {
      const presented = await presentInstagramItem(items[0], PRIMARY_ACTOR, retrievedAt, { runId: run.runId });
      if (!presented.ok || !presented.profile) {
        throw providerError('invalid_provider_response', 'The provider profile could not be normalized.', { retryable: false });
      }
      return { profile: presented.profile };
    }
    const history = execution.operation === HISTORY_OPERATION;
    const content = [];
    // A historical batch never captures temporary media. Without a handoff there is nothing for the
    // multimedia classifier to pick up, so an import cannot start AI work.
    const presentOptions = history ? { skipMediaHandoff: true } : { sourceAccountId: execution.accountId };
    for (const item of items) {
      const presented = await presentInstagramItem(item, PRIMARY_ACTOR, retrievedAt, { runId: run.runId }, presentOptions);
      if (!presented.ok || !presented.content) continue;
      if (history && (item.error || item.errorMessage || !presented.content.platformContentId.value)) continue;
      const ownerId = presented.content.platformAccountId.value;
      presented.content.collaboratorOwned = Boolean(execution.request.trackedAccountId)
        && ownerId != null
        && ownerId !== execution.request.trackedAccountId;
      content.push(presented.content);
    }
    return history ? { content, datasetItems: items.length } : { content };
  }

  async function finishInstagramRun(execution, run, startedAt) {
    if (execution.providerRunId !== run.runId && hooks.afterProviderResult) {
      await hooks.afterProviderResult({ execution, run });
    }
    const withRun = execution.providerRunId === run.runId
      ? { ok: true, execution }
      : await writeOwned(execution, { providerRunId: run.runId, submittedAt: execution.submittedAt || clock() });
    if (!withRun.ok) return withRun;
    let current = withRun.execution;
    if (run.outcome === 'pending') {
      return writeOwned(current, {
        submittedAt: current.submittedAt || clock(),
        nextPollAt: new Date(clock().getTime() + pollIntervalMs),
        leaseToken: null,
        leaseExpiresAt: null,
        leaseOwner: null,
      }, current.status === 'submitting' ? 'submitted' : undefined);
    }
    if (run.outcome === 'failed' || run.outcome === 'aborted' || run.outcome === 'timed_out') {
      const reported = typeof run.actualChargedUsd === 'number' ? run.actualChargedUsd : null;
      return commitOutcome(current, {
        nextStatus: run.outcome === 'timed_out' ? 'timed_out' : 'failed',
        actualUsd: reported,
        chargeState: reported == null ? 'unknown' : 'known',
        error: {
          code: run.outcome === 'timed_out' ? 'timed_out' : 'provider_failed',
          message: 'The provider run did not succeed. A missing charge was not treated as zero.',
        },
      });
    }
    if (run.outcome !== 'succeeded') {
      return commitOutcome(current, {
        nextStatus: 'failed',
        actualUsd: null,
        chargeState: 'unknown',
        error: { code: 'invalid_provider_response', message: 'The provider run status could not be used.' },
      });
    }
    const account = await UgcCreatorAccount.findById(current.accountId).select('deletionStatus').lean();
    if (account?.deletionStatus) {
      const actualUsd = typeof run.actualChargedUsd === 'number' ? run.actualChargedUsd : null;
      return commitOutcome(current, {
        nextStatus: 'succeeded', actualUsd, chargeState: actualUsd == null ? 'unknown' : 'known', result: null,
      });
    }
    // Results collected long ago must not be stored as if they were observed now.
    const expired = olderThan(current, unconfirmedReleaseMs);
    const boundedRead = expired ? null : await runBounded(current, () => readInstagram(current, run), startedAt);
    if (expired || (!boundedRead.ok && boundedRead.code !== 'stale_worker' && boundedRead.code !== 'invocation_budget'
      && olderThan(current, maxPollDurationMs))) {
      const charged = typeof run.actualChargedUsd === 'number' ? run.actualChargedUsd : null;
      return commitOutcome(current, {
        nextStatus: 'failed',
        actualUsd: charged,
        chargeState: charged == null ? 'unknown' : 'known',
        error: { code: 'dataset_unavailable', message: 'The provider run finished but its results can no longer be used. The next collection reads the account again.' },
      });
    }
    if (!boundedRead.ok) {
      if (boundedRead.code === 'stale_worker') return boundedRead;
      const scheduled = await writeOwned(current, {
        status: current.status === 'submitting' ? 'submitted' : current.status,
        submittedAt: current.submittedAt || clock(),
        nextPollAt: new Date(clock().getTime() + pollIntervalMs),
        leaseToken: null,
        leaseExpiresAt: null,
        leaseOwner: null,
        error: boundedRead.code === 'invocation_budget'
          ? { code: 'invocation_budget', message: 'The local invocation budget ended before the dataset was read. The provider run was kept.' }
          : sanitizeError(boundedRead.error, secrets),
      });
      if (current.status === 'submitting' && scheduled.ok) assertTransition('submitting', 'submitted');
      return scheduled.ok ? scheduled : failure('stale_worker', 'The execution lease is no longer current.');
    }
    const result = boundedRead.result;
    const actualUsd = typeof run.actualChargedUsd === 'number' ? run.actualChargedUsd : null;
    return commitOutcome(current, {
      nextStatus: 'succeeded',
      actualUsd,
      chargeState: actualUsd == null ? 'unknown' : 'known',
      result,
    });
  }

  function boundedStop(bounded, timeoutMessage) {
    if (bounded.code === 'invocation_budget') {
      return {
        nextStatus: 'failed',
        error: { code: 'invocation_budget', message: 'The local invocation budget ended before the next provider request. That request was not sent.' },
      };
    }
    // Only YouTube reads use this. A GET starts no run and no charge, so a timeout is safe to repeat.
    if (bounded.timedOut) {
      return { nextStatus: 'failed', error: { code: 'temporary_provider_failure', message: timeoutMessage } };
    }
    return { nextStatus: 'failed', error: sanitizeError(bounded.error, secrets) };
  }

  async function quarantineSubmission(execution, message) {
    return commitOutcome(execution, {
      nextStatus: 'ambiguous_submission',
      actualUsd: null,
      chargeState: 'unknown',
      error: { code: 'ambiguous_submission', message },
    });
  }

  async function continueInstagram(execution) {
    const startedAt = monotonicNow();
    const bounded = await runBounded(execution, () => adapters.instagram.submitRun({
      profileUrl: execution.request.profileUrl,
      mode: execution.operation === 'instagram_profile' ? 'profile' : execution.operation === HISTORY_OPERATION ? 'history' : 'content',
      maxTotalChargeUsd: execution.capEnforced === false ? undefined : execution.maxApprovedUsd,
      resultsLimit: execution.request.resultsLimit,
      olderThanDate: execution.request.olderThanDate || undefined,
      executionId: String(execution._id),
    }), startedAt);
    if (!bounded.ok && (bounded.code === 'stale_worker' || bounded.code === 'invocation_budget')) return bounded;
    const outcome = bounded.ok ? bounded.result : null;
    if (!bounded.ok) {
      if (bounded.timedOut || (bounded.error && bounded.error.code === 'ambiguous_submission')) {
        return quarantineSubmission(bounded.execution, 'Submission timed out before a provider run id was stored. The provider may still be running. It was not resubmitted.');
      }
      // An HTTP error answer means the provider refused the request and created no run, so nothing was charged.
      // That is a known zero, not an unresolved charge. Only a missing answer is ambiguous.
      const refused = Boolean(bounded.error && bounded.error.submission === 'rejected');
      return commitOutcome(bounded.execution, {
        nextStatus: 'failed',
        actualUsd: refused ? 0 : null,
        chargeState: refused ? 'known' : 'unknown',
        error: sanitizeError(bounded.error, secrets),
      });
    }
    if (!outcome || outcome.outcome === 'ambiguous_submission' || !outcome.runId) {
      return quarantineSubmission(bounded.execution, 'Submission did not return a provider run id. It was not resubmitted.');
    }
    return finishInstagramRun(bounded.execution, outcome, startedAt);
  }

  async function continueYouTube(execution) {
    const startedAt = monotonicNow();
    const owned = await renewLease(execution);
    if (!owned) return failure('stale_worker', 'The execution lease is no longer current.');
    try {
      if (execution.operation === 'youtube_uploads') {
        const bounded = await runBounded(owned, () => adapters.youtube.fetchContentPage({
          uploadsPlaylistId: execution.request.uploadsPlaylistId,
          pageToken: execution.request.pageToken,
          maxResults: execution.request.maxResults || 5,
        }), startedAt);
        if (!bounded.ok) {
          const stop = boundedStop(bounded, 'The YouTube request exceeded the local time limit. Quota consumption is unknown. The read can be repeated safely.');
          return commitOutcome(bounded.execution || owned, {
            nextStatus: stop.nextStatus,
            actualUsd: null,
            chargeState: 'unknown',
            patch: { quotaProject: 'unverified' },
            error: stop.error,
          });
        }
        const page = bounded.result;
        const current = await rememberQuota(bounded.execution, page.quota && page.quota.sharedUnits);
        return commitOutcome(current, {
          nextStatus: 'succeeded',
          actualUsd: 0,
          chargeState: 'known',
          patch: { quotaProject: 'unverified' },
          result: { content: page.content, missingVideoIds: page.missingVideoIds, pagination: page.pagination || null, quota: page.quota },
        });
      }
      const channelCall = await runBounded(owned, () => adapters.youtube.resolveAccount(execution.request.profileUrl), startedAt);
      if (!channelCall.ok) {
        const stop = boundedStop(channelCall, 'The YouTube request exceeded the local time limit. Quota consumption is unknown. The read can be repeated safely.');
        return commitOutcome(channelCall.execution || owned, {
          nextStatus: stop.nextStatus,
          actualUsd: null,
          chargeState: 'unknown',
          patch: { quotaProject: 'unverified' },
          error: stop.error,
        });
      }
      const channel = channelCall.result;
      let current = await rememberQuota(channelCall.execution, channel.quota.sharedUnits);
      if (execution.operation === 'youtube_channel' || channel.outcome !== 'succeeded') {
        return commitOutcome(current, {
          nextStatus: 'succeeded',
          actualUsd: 0,
          chargeState: 'known',
          patch: { quotaProject: 'unverified' },
          result: { outcome: channel.outcome, profile: channel.profile, reason: channel.reason || null, quota: channel.quota },
        });
      }
      const playlistId = channel.profile && channel.profile.uploadsPlaylistId && channel.profile.uploadsPlaylistId.value;
      const pageCall = await runBounded(current, () => adapters.youtube.fetchContentPage({
        uploadsPlaylistId: playlistId,
        maxResults: execution.request.maxResults || 5,
      }), startedAt);
      if (!pageCall.ok) {
        const stop = boundedStop(pageCall, 'The uploads request exceeded the local time limit. The remaining quota is unknown. The read can be repeated safely.');
        return commitOutcome(current, {
          nextStatus: stop.nextStatus,
          actualUsd: null,
          chargeState: 'unknown',
          patch: { quotaProject: 'unverified' },
          error: stop.error,
        });
      }
      const page = pageCall.result;
      const units = channel.quota.sharedUnits + (page.quota ? page.quota.sharedUnits : 0);
      current = await rememberQuota(current, units);
      return commitOutcome(current, {
        nextStatus: 'succeeded',
        actualUsd: 0,
        chargeState: 'known',
        patch: { quotaProject: 'unverified' },
        result: { profile: channel.profile, content: page.content, missingVideoIds: page.missingVideoIds, pagination: page.pagination || null, quota: page.quota },
      });
    } catch (err) {
      return commitOutcome(owned, {
        nextStatus: 'failed',
        actualUsd: null,
        chargeState: 'unknown',
        patch: { quotaProject: 'unverified' },
        error: sanitizeError(err, secrets),
      });
    }
  }

  async function submitExecution(executionId, workerId) {
    const existing = await UgcProviderExecution.findById(executionId).lean();
    if (!existing) return failure('not_found', 'Execution not found.');
    if (TERMINAL.has(existing.status) || existing.status === 'submitting' || existing.status === 'submitted' || existing.status === 'running') {
      return failure(TERMINAL.has(existing.status) ? 'terminal' : 'claim_rejected', 'This execution is not waiting to be submitted.');
    }
    const reserved = await withAccountWrite(existing.accountId, async (session) => {
      const fresh = await UgcProviderExecution.findOne({ _id: existing._id, status: 'queued' }).session(session).lean();
      return fresh ? ensureReserved(fresh, session) : failure('claim_rejected', 'Another worker already claimed this execution.');
    });
    if (!reserved) return failure('account_deletion_in_progress', 'The account is no longer eligible to submit provider work.');
    if (!reserved.ok) return reserved;
    const intent = await withAccountWrite(existing.accountId, (session) => markSubmissionIntent(existing._id, workerId, session));
    if (!intent) return failure('claim_rejected', 'Another worker already claimed this execution.');
    if (hooks.afterIntent) await hooks.afterIntent(intent);
    if (intent.platform === 'instagram') return continueInstagram(intent);
    return continueYouTube(intent);
  }

  async function pollDue({ workerId, limit, accountId } = {}) {
    const current = clock();
    const batch = Math.min(limit || pollBatchSize, pollBatchSize);
    const due = await UgcProviderExecution.find({
      platform: 'instagram',
      status: { $in: ['submitted', 'running'] },
      nextPollAt: { $lte: current },
      ...(accountId ? { accountId } : {}),
      providerRunId: { $type: 'string' },
      $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $lte: current } }],
    }).sort({ nextPollAt: 1 }).limit(batch).lean();
    const startedAt = monotonicNow();
    const results = [];
    for (const execution of due) {
      if (budgetRemaining(startedAt) <= 0) {
        results.push({ ok: false, code: 'invocation_budget', message: 'The invocation time budget was reached before another provider request.' });
        break;
      }
      results.push(await pollOne(execution._id, workerId, startedAt));
    }
    return results;
  }

  async function pollOne(executionId, workerId, startedAt) {
    const current = clock();
    const claimed = await UgcProviderExecution.findOneAndUpdate(
      {
        _id: executionId,
        status: { $in: ['submitted', 'running'] },
        nextPollAt: { $lte: current },
        $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $lte: current } }],
      },
      {
        $set: {
          leaseToken: randomUUID(),
          leaseOwner: workerId,
          leaseExpiresAt: new Date(current.getTime() + leaseMs),
        },
        $inc: { pollCount: 1 },
      },
      { new: true }
    ).lean();
    if (!claimed) return failure('claim_rejected', 'Another worker already claimed this poll.');
    if (hooks.afterPollClaim) await hooks.afterPollClaim(claimed);
    const fresh = await UgcProviderExecution.findById(claimed._id).lean();
    if (!fresh || fresh.leaseToken !== claimed.leaseToken) return failure('stale_worker', 'The execution lease is no longer current.');
    const pollStarted = fresh.submittedAt || fresh.startedAt || fresh.createdAt;
    // Being late to poll (a missed cron, a deployment) says nothing about the run, so the provider is always
    // asked first. The maximum duration applies only to a run it still reports as working, or cannot report.
    const overdue = Boolean(pollStarted) && current.getTime() - new Date(pollStarted).getTime() > maxPollDurationMs;
    const giveUp = () => commitOutcome(fresh, {
      nextStatus: 'timed_out',
      actualUsd: null,
      chargeState: 'unknown',
      error: {
        code: 'timed_out',
        message: 'Local polling stopped after the maximum duration. This does not show that the provider stopped processing or charging. The run was not resubmitted.',
      },
    });
    const bounded = await runBounded(fresh, () => adapters.instagram.getRun(fresh.providerRunId), startedAt);
    if (!bounded.ok && bounded.code === 'stale_worker') return bounded;
    if (!bounded.ok && bounded.code === 'invocation_budget') {
      return writeOwned(fresh, {
        nextPollAt: new Date(current.getTime() + pollIntervalMs),
        leaseToken: null,
        leaseExpiresAt: null,
        leaseOwner: null,
        error: { code: 'invocation_budget', message: 'The local invocation budget ended before the status request. The provider run was not treated as stopped.' },
      });
    }
    if (!bounded.ok) {
      if (overdue) return giveUp();
      const err = bounded.error;
      if ((bounded.invocationLimited || bounded.timedOut || (err && err.code === 'rate_limited'))) {
        const delay = pollingDelay({
          pollCount: fresh.pollCount,
          pollIntervalMs,
          maxBackoffMs,
          retryAfterMs: err && err.retryAfterMs,
        });
        return writeOwned(fresh, {
          nextPollAt: new Date(current.getTime() + delay),
          leaseToken: null,
          leaseExpiresAt: null,
          error: sanitizeError(err, secrets),
        }, fresh.status === 'submitted' ? 'running' : undefined);
      }
      if (bounded.timedOut) {
        return commitOutcome(fresh, {
          nextStatus: 'timed_out',
          actualUsd: null,
          chargeState: 'unknown',
          error: {
            code: 'timed_out',
            message: 'The status request exceeded the local time limit. This does not show that the provider stopped. The run was not resubmitted.',
          },
        });
      }
      return commitOutcome(fresh, {
        nextStatus: 'failed',
        actualUsd: null,
        chargeState: 'unknown',
        error: sanitizeError(err, secrets),
      });
    }
    const run = bounded.result;
    if (run.outcome === 'pending') {
      if (overdue) return giveUp();
      const delay = pollingDelay({ pollCount: fresh.pollCount, pollIntervalMs, maxBackoffMs });
      const nextStatus = fresh.status === 'submitted' ? 'running' : undefined;
      return writeOwned(fresh, {
        nextPollAt: new Date(current.getTime() + delay),
        leaseToken: null,
        leaseExpiresAt: null,
      }, nextStatus);
    }
    return finishInstagramRun(fresh, run, startedAt);
  }

  async function recoverInterrupted({ accountId, limit } = {}) {
    const current = clock();
    const scope = accountId ? { accountId } : {};
    const stuck = await UgcProviderExecution.find({
      ...scope,
      status: 'submitting',
      $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $lte: current } }],
    }).limit(limit || 0).lean();
    const results = [];
    for (const execution of stuck) {
      if (execution.providerRunId) {
        assertTransition('submitting', 'submitted');
        const updated = await UgcProviderExecution.findOneAndUpdate(
          { _id: execution._id, status: 'submitting', providerRunId: execution.providerRunId },
          { $set: { status: 'submitted', nextPollAt: current, leaseToken: null, leaseExpiresAt: null, submittedAt: execution.submittedAt || current } },
          { new: true }
        ).lean();
        results.push({ ok: Boolean(updated), status: updated ? 'submitted' : execution.status });
        continue;
      }
      assertTransition('submitting', 'ambiguous_submission');
      const updated = await UgcProviderExecution.findOneAndUpdate(
        { _id: execution._id, status: 'submitting', providerRunId: null },
        {
          $set: {
            status: 'ambiguous_submission',
            leaseToken: null,
            leaseExpiresAt: null,
            ambiguousAt: current,
            actualUsd: null,
            chargeState: 'unknown',
            budgetStatus: 'unsettled',
            settlementPending: true,
            pendingStatus: 'ambiguous_submission',
            error: { code: 'ambiguous_submission', message: 'The process stopped before a provider run id was stored. It was not resubmitted.' },
          },
        },
        { new: true }
      ).lean();
      results.push({ ok: Boolean(updated), status: 'ambiguous_submission' });
    }
    const pending = await UgcProviderExecution.find({
      ...scope,      settlementPending: true,
      status: { $nin: ['succeeded', 'failed', 'timed_out', 'cancelled'] },
      $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $lte: current } }],
    }).limit(limit || 0).lean();
    for (const execution of pending) {
      const claimed = await UgcProviderExecution.findOneAndUpdate(
        {
          _id: execution._id,
          settlementPending: true,
          status: execution.status,
          $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $lte: current } }],
        },
        { $set: { leaseToken: randomUUID(), leaseExpiresAt: new Date(current.getTime() + leaseMs), leaseOwner: 'recovery' } },
        { new: true }
      ).lean();
      if (!claimed || !claimed.pendingStatus) continue;
      const ledger = await applyLedger(claimed);
      if (!ledgerAccepted(ledger)) {
        results.push({ ok: false, code: ledger.code || 'budget_missing', status: claimed.status });
        continue;
      }
      if (claimed.pendingStatus === claimed.status) {
        await UgcProviderExecution.updateOne(
          { _id: claimed._id, leaseToken: claimed.leaseToken, settlementPending: true },
          { $set: { settlementPending: false, pendingStatus: null, leaseToken: null, leaseExpiresAt: null, leaseOwner: null } }
        );
        results.push({ ok: true, status: claimed.status });
        continue;
      }
      const finished = await finishTerminal(claimed, claimed.pendingStatus, {
        budgetStatus: terminalBudgetStatus(claimed),
        settlementPending: false,
        pendingStatus: null,
      });
      results.push({ ok: finished.ok, status: finished.ok ? claimed.pendingStatus : claimed.status });
    }
    await UgcProviderExecution.updateMany(
      { ...scope, status: { $in: ['submitted', 'running'] }, leaseExpiresAt: { $ne: null, $lte: current } },
      { $set: { leaseToken: null, leaseExpiresAt: null, leaseOwner: null } }
    );
    return results;
  }

  async function resolveAmbiguous({ executionId, decision, providerRunId }) {
    const execution = await UgcProviderExecution.findById(executionId).lean();
    if (!execution) return failure('not_found', 'Execution not found.');
    if (decision === 'adopt_run') {
      const evidence = providerRunId && typeof providerRunId === 'object' ? providerRunId : null;
      const discoveredRunId = evidence ? evidence.providerRunId : providerRunId;
      if (!evidence || evidence.executionId !== String(execution._id) || String(evidence.accountId) !== String(execution.accountId)) {
        return failure('verification_unavailable', 'The discovered run is not tied to this execution and account.');
      }
      if (execution.platform !== 'instagram' || !adapters.instagram || typeof adapters.instagram.inspectRun !== 'function') {
        return failure('verification_unavailable', 'The provider run cannot be verified from the stored execution.');
      }
      let inspected;
      try {
        inspected = await adapters.instagram.inspectRun(discoveredRunId);
      } catch (err) {
        return failure('verification_unavailable', 'The provider run could not be verified.');
      }
      const matchesActor = inspected.actorId === execution.provider;
      const matchesAccount = Array.isArray(inspected.profileUrls) && inspected.profileUrls.includes(execution.request.profileUrl);
      const matchesExecution = inspected.executionMarker === `GuideXpertUGC/${execution._id}`;
      if (!matchesActor || !matchesAccount || !matchesExecution || inspected.runId !== discoveredRunId) {
        return failure('verification_unavailable', 'The provider run does not prove it belongs to this execution.');
      }
      assertTransition(execution.status, 'submitted', { manual: true });
      const updated = await UgcProviderExecution.findOneAndUpdate(
        { _id: execution._id, status: 'ambiguous_submission', providerRunId: null },
        { $set: { status: 'submitted', providerRunId: discoveredRunId, nextPollAt: clock(), submittedAt: clock(), ambiguousAt: null } },
        { new: true }
      ).lean();
      if (!updated) return failure('terminal', 'The ambiguous execution was not changed.');
      return { ok: true, execution: updated };
    }
    if (execution.status !== 'ambiguous_submission' && execution.status !== 'timed_out') {
      return failure('terminal', 'This execution cannot be closed manually.');
    }
    const nextStatus = decision === 'cancel' ? 'cancelled' : 'failed';
    assertTransition(execution.status, nextStatus, { manual: true });
    const updated = await UgcProviderExecution.findOneAndUpdate(
      { _id: execution._id, status: execution.status },
      {
        $set: {
          status: nextStatus,
          completedAt: clock(),
          actualUsd: null,
          chargeState: 'unknown',
          budgetStatus: 'unsettled',
          error: { code: 'ambiguous_submission', message: 'The ambiguous execution was closed without a new provider submission.' },
        },
      },
      { new: true }
    ).lean();
    if (!updated) return failure('terminal', 'The ambiguous execution was not changed.');
    return { ok: true, execution: updated };
  }

  async function reserveOnly(executionId) {
    const existing = await UgcProviderExecution.findById(executionId).lean();
    if (!existing) return failure('not_found', 'Execution not found.');
    if (existing.status !== 'queued') return { ok: true, execution: existing };
    return (await withAccountWrite(existing.accountId, (session) => ensureReserved(existing, session)))
      || failure('account_deletion_in_progress', 'The account is no longer eligible to submit provider work.');
  }

  async function readExecution(executionId) {
    return UgcProviderExecution.findById(executionId).lean();
  }

  async function readBudget(provider, date = clock()) {
    return budget.readDay(budget.dayKeyFrom(date), provider);
  }

  return {
    releaseStale,
    createExecution,
    reserveOnly,
    markSubmissionIntent,
    submitExecution,
    pollDue,
    pollExecution: pollOne,
    recoverInterrupted,
    resolveAmbiguous,
    readExecution,
    readBudget,
  };
}

module.exports = { createExecutionEngine };
