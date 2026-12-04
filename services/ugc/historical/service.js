'use strict';

const mongoose = require('mongoose');
const UgcCreator = require('../../../models/UgcCreator');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcAccountMetricSnapshot = require('../../../models/UgcAccountMetricSnapshot');
const UgcHistoricalCollection = require('../../../models/UgcHistoricalCollection');
const UgcProviderExecution = require('../../../models/UgcProviderExecution');
const UgcBudgetDay = require('../../../models/UgcBudgetDay');
const { evaluateFinancialReadiness, DEFAULT_LIMITS } = require('../execution/financialLimits');
const { failure, refuseProtected } = require('../onboarding/protection');
const { PRIMARY_ACTOR } = require('../providers/instagram/adapter');
const {
  ACTIVE_STATUSES,
  TERMINAL_STATUSES,
  LEDGER_PROVIDER,
  MIN_AUTHORIZED_USD,
  MAX_AUTHORIZED_USD,
  CREDIT_BUFFER_USD,
  round6,
} = require('./constants');
const { estimateCollection } = require('./estimate');
const { present } = require('./present');

const MODES = ['latest_five', 'historical', 'register_only'];
const BROWSER_EVIDENCE = ['preflight', 'budget', 'spent', 'spentUsd', 'reservedUsd', 'maxItems', 'authorizationKey', 'providerRequests', 'status', 'remainingUsd', 'creditRemainingUsd'];

function historicalActivation(env = process.env) {
  if (env && env.UGC_EMERGENCY_PAUSE === 'true') {
    return { ok: false, code: 'emergency_disabled', message: 'Provider work is paused.' };
  }
  if (!env || env.UGC_HISTORICAL_COLLECTION_ENABLED !== 'true') {
    return {
      ok: false,
      code: 'historical_collection_not_activated',
      message: 'Historical collection is not activated on this deployment. Nothing was requested or authorized.',
    };
  }
  return { ok: true };
}

function stage(status, actorId, note = '') {
  return { status, at: new Date(), actorId: actorId || null, note };
}

function validId(value) {
  return mongoose.Types.ObjectId.isValid(String(value));
}

function metric(field) {
  return field && (field.availability === 'present' || field.availability === 'zero') && Number.isInteger(field.value)
    ? field.value
    : null;
}

async function providerReportedPosts(account) {
  const snapshot = await UgcAccountMetricSnapshot.findOne({ accountId: account._id }).sort({ observedAt: -1 }).select('contentCount observedAt').lean();
  const fromSnapshot = snapshot ? metric(snapshot.contentCount) : null;
  if (fromSnapshot != null) return { posts: fromSnapshot, at: snapshot.observedAt };
  const fromVerification = account.verification && Number.isInteger(account.verification.mediaCount) ? account.verification.mediaCount : null;
  return { posts: fromVerification, at: null };
}

function isVerified(account) {
  return account.identityStatus === 'verified' && Boolean(account.platformAccountId);
}

async function activeJob(accountId) {
  return UgcHistoricalCollection.findOne({ accountId, status: { $in: ACTIVE_STATUSES } }).lean();
}

async function latestJob(accountId) {
  return UgcHistoricalCollection.findOne({ accountId }).sort({ createdAt: -1 }).lean();
}

async function defaultReadPreflight() {
  const { readProductionPreflight } = require('../sync/scheduledHttp');
  return readProductionPreflight();
}

/**
 * Money that is already spoken for on the provider account: reservations on today's ledgers and charges of
 * earlier executions whose outcome is unknown. Both count against free credit before any new batch.
 */
async function providerExposure(now = new Date()) {
  const dayKey = new Date(now).toISOString().slice(0, 10);
  const [days, unresolved, pendingChunks] = await Promise.all([
    UgcBudgetDay.find({ dayKey, provider: { $in: [PRIMARY_ACTOR, LEDGER_PROVIDER] } }).select('reservedUsd provider').lean(),
    UgcProviderExecution.find({
      chargeState: 'unknown',
      budgetStatus: { $in: ['reserved', 'unsettled'] },
      status: { $in: ['failed', 'cancelled', 'timed_out', 'ambiguous_submission'] },
    }).select('maxApprovedUsd').lean(),
    // A batch can be reserved on its collection before the execution ledger row exists. Count it once, here.
    UgcHistoricalCollection.find({ 'currentChunk.capUsd': { $gt: 0 }, 'currentChunk.executionId': null }).select('currentChunk.capUsd').lean(),
  ]);
  return {
    reservedUsd: round6(
      days.reduce((total, row) => total + Number(row.reservedUsd || 0), 0)
      + pendingChunks.reduce((total, row) => total + Number(row.currentChunk && row.currentChunk.capUsd || 0), 0)
    ),
    byProvider: {
      scheduledUsd: round6(days.filter((row) => row.provider === PRIMARY_ACTOR).reduce((total, row) => total + Number(row.reservedUsd || 0), 0)),
      historicalUsd: round6(days.filter((row) => row.provider === LEDGER_PROVIDER).reduce((total, row) => total + Number(row.reservedUsd || 0), 0)),
    },
    unresolvedUsd: round6(unresolved.reduce((total, row) => total + Number(row.maxApprovedUsd || 0), 0)),
  };
}

function creditView(preflightResult, exposure) {
  const snapshot = preflightResult && preflightResult.ok !== false && preflightResult.snapshot ? preflightResult.snapshot : null;
  if (!snapshot || typeof snapshot.remainingUsd !== 'number') return null;
  const available = round6(Math.max(0, snapshot.remainingUsd - CREDIT_BUFFER_USD - exposure.unresolvedUsd - exposure.reservedUsd));
  return {
    remainingUsd: snapshot.remainingUsd,
    availableForCollectionUsd: available,
    bufferUsd: CREDIT_BUFFER_USD,
    readAt: new Date(),
    source: 'provider_account_read',
  };
}

async function readCredit(options) {
  try {
    const reader = options.readPreflight || defaultReadPreflight;
    const [result, exposure] = await Promise.all([reader(), providerExposure(options.now)]);
    return { result, exposure, credit: creditView(result, exposure) };
  } catch {
    return { result: null, exposure: { reservedUsd: 0, unresolvedUsd: 0 }, credit: null };
  }
}

function storedCredit(credit) {
  return credit
    ? {
      remainingUsd: credit.remainingUsd,
      availableForCollectionUsd: credit.availableForCollectionUsd,
      bufferUsd: credit.bufferUsd,
      readAt: credit.readAt,
      source: credit.source,
    }
    : { remainingUsd: null, availableForCollectionUsd: null, bufferUsd: null, readAt: null, source: null };
}

async function resumeBasis(accountId) {
  const previous = await UgcHistoricalCollection.findOne({
    accountId,
    status: { $in: ['partially_completed', 'budget_exhausted', 'failed', 'cancelled'] },
  }).sort({ createdAt: -1 }).lean();
  if (!previous || previous.exhausted === true || !previous.checkpoint || !previous.checkpoint.olderThanDate) return null;
  return previous;
}

async function refreshAwaiting(job, account) {
  if (job.status !== 'awaiting_verification' || !isVerified(account)) return job;
  const reported = await providerReportedPosts(account);
  const alreadyCollected = job.progress ? Number(job.progress.retrievedUnique || 0) : 0;
  const estimated = estimateCollection({ reportedPosts: reported.posts, alreadyCollected });
  if (!estimated.ok) return job;
  const updated = await UgcHistoricalCollection.findOneAndUpdate(
    { _id: job._id, status: 'awaiting_verification' },
    {
      $set: {
        status: 'awaiting_cost_approval',
        providerReportedPosts: reported.posts,
        reportedAt: reported.at || new Date(),
        estimate: estimated.estimate,
      },
      $push: { stageHistory: stage('awaiting_cost_approval', null, 'Identity verified. Estimate prepared.') },
    },
    { new: true }
  ).lean();
  return updated || job;
}

async function readHistoricalCollection(accountId, options = {}) {
  const env = options.env || process.env;
  const activation = historicalActivation(env);
  if (!validId(accountId)) return failure('invalid_id', 'The influencer was not found.');
  const account = await UgcCreatorAccount.findById(accountId).lean();
  if (!account || account.platform !== 'instagram') return failure('not_found', 'The influencer was not found.');
  let job = await latestJob(account._id);
  if (job && ACTIVE_STATUSES.includes(job.status)) job = await refreshAwaiting(job, account);
  let classificationMonitor = { available: false, reason: 'unavailable' };
  try {
    classificationMonitor = await require('./classificationMonitor').readClassificationMonitor(account._id);
  } catch {
    classificationMonitor = { available: false, reason: 'unavailable' };
  }
  return {
    ok: true,
    providerRequests: 0,
    activated: activation.ok,
    activation: activation.ok ? null : { code: activation.code, message: activation.message },
    initialCollectionMode: account.initialCollectionMode || 'latest_five',
    verified: isVerified(account),
    collection: present(job),
    classificationMonitor,
  };
}

async function setInitialCollectionMode(actorId, accountId, mode) {
  const blocked = refuseProtected(accountId);
  if (blocked) return blocked;
  if (!validId(accountId)) return failure('invalid_id', 'The influencer was not found.');
  if (!MODES.includes(mode)) return failure('invalid_mode', 'Choose latest five posts, all historical posts, or register only.');
  const account = await UgcCreatorAccount.findById(accountId).lean();
  if (!account || account.platform !== 'instagram' || account.status !== 'active') return failure('account_unavailable', 'The influencer is not available.');
  const job = await activeJob(account._id);
  if (job && mode !== 'historical' && ['authorized', 'queued', 'collecting', 'ingesting'].includes(job.status)) {
    return failure('historical_in_progress', 'A historical collection is running. Cancel it before choosing another option.');
  }
  await UgcCreatorAccount.updateOne({ _id: account._id }, { $set: { initialCollectionMode: mode, updatedBy: actorId } });
  // Leaving the historical choice while nothing was authorized closes the unauthorized request. No provider call was made.
  if (job && mode !== 'historical' && ['requested', 'awaiting_verification', 'awaiting_cost_approval'].includes(job.status)) {
    await UgcHistoricalCollection.updateOne(
      { _id: job._id, status: job.status },
      { $set: { status: 'cancelled', completedAt: new Date(), stopReason: 'choice_changed' }, $push: { stageHistory: stage('cancelled', actorId, 'The operator chose another collection option.') } }
    );
  }
  return { ok: true, providerRequests: 0, initialCollectionMode: mode };
}

async function prepareHistoricalCollection(actorId, accountId, options = {}) {
  const activation = historicalActivation(options.env || process.env);
  if (!activation.ok) return failure(activation.code, activation.message);
  const blocked = refuseProtected(accountId);
  if (blocked) return blocked;
  if (!validId(accountId)) return failure('invalid_id', 'The influencer was not found.');
  const account = await UgcCreatorAccount.findById(accountId).lean();
  if (!account || account.platform !== 'instagram' || account.status !== 'active') return failure('account_unavailable', 'The influencer is not available.');
  const creator = await UgcCreator.findById(account.creatorId).select('status').lean();
  if (!creator || creator.status !== 'active') return failure('creator_archived', 'The creator is not active.');
  if (account.onboardingStage === 'paused' || account.onboardingStage === 'archived') {
    return failure('automatic_paused', 'A paused or archived influencer cannot start a collection.');
  }
  const existing = await activeJob(account._id);
  if (existing) {
    const refreshed = await refreshAwaiting(existing, account);
    return { ok: true, providerRequests: 0, existing: true, collection: present(refreshed) };
  }
  const verified = isVerified(account);
  if (verified && account.verification && account.verification.publicAccessibility === 'restricted') {
    return failure('account_unavailable', 'A restricted profile is not collected.');
  }
  const resumeFrom = options.resume === false ? null : await resumeBasis(account._id);
  const carried = resumeFrom && resumeFrom.progress ? resumeFrom.progress : null;
  const alreadyCollected = carried ? Number(carried.retrievedUnique || 0) : 0;
  const base = {
    accountId: account._id,
    creatorId: account.creatorId,
    requestedBy: actorId,
    status: 'requested',
    stageHistory: [stage('requested', actorId, 'Historical collection requested. No provider request was sent.')],
    ...(resumeFrom
      ? {
        resumedFromId: resumeFrom._id,
        checkpoint: {
          olderThanDate: resumeFrom.checkpoint.olderThanDate,
          oldestPublishedAt: resumeFrom.checkpoint.oldestPublishedAt || null,
          batchIndex: Number(resumeFrom.checkpoint.batchIndex || 0),
          lastExecutionId: resumeFrom.checkpoint.lastExecutionId || null,
          savedAt: resumeFrom.checkpoint.savedAt || null,
        },
        progress: carried,
      }
      : {}),
  };
  if (!verified) {
    base.status = 'awaiting_verification';
    base.stageHistory.push(stage('awaiting_verification', actorId, 'The profile must be verified before an estimate can be shown.'));
  } else {
    const reported = await providerReportedPosts(account);
    const estimated = estimateCollection({ reportedPosts: reported.posts, alreadyCollected });
    if (!estimated.ok) return failure(estimated.code, estimated.message);
    const read = await readCredit(options);
    base.status = 'awaiting_cost_approval';
    base.providerReportedPosts = reported.posts;
    base.reportedAt = reported.at || new Date();
    base.estimate = estimated.estimate;
    base.credit = storedCredit(read.credit);
    base.stageHistory.push(stage('awaiting_cost_approval', actorId, 'Estimate prepared. Waiting for explicit approval.'));
  }
  let created;
  try {
    created = await UgcHistoricalCollection.create(base);
  } catch (err) {
    if (err && err.code === 11000) {
      const raced = await activeJob(account._id);
      if (raced) return { ok: true, providerRequests: 0, existing: true, collection: present(raced) };
    }
    throw err;
  }
  // The unique index is the guard; this repeats it for a database that has not received the index yet.
  const competing = await UgcHistoricalCollection.find({ accountId: account._id, status: { $in: ACTIVE_STATUSES } }).sort({ createdAt: 1, _id: 1 }).lean();
  if (competing.length > 1 && String(competing[0]._id) !== String(created._id)) {
    await UgcHistoricalCollection.deleteOne({ _id: created._id });
    return { ok: true, providerRequests: 0, existing: true, collection: present(competing[0]) };
  }
  await UgcCreatorAccount.updateOne({ _id: account._id }, { $set: { initialCollectionMode: 'historical', updatedBy: actorId } });
  return { ok: true, providerRequests: 0, existing: false, collection: present(created.toObject()) };
}

function rejectBrowserEvidence(body) {
  return BROWSER_EVIDENCE.find((name) => Object.prototype.hasOwnProperty.call(body || {}, name)) || null;
}

async function approveHistoricalCollection(actorId, accountId, body = {}, options = {}) {
  const activation = historicalActivation(options.env || process.env);
  if (!activation.ok) return failure(activation.code, activation.message);
  const blocked = refuseProtected(accountId);
  if (blocked) return blocked;
  if (rejectBrowserEvidence(body)) {
    return failure('ignored_client_budget', 'Budget, credit and limits are assigned by the server, not the browser.');
  }
  if (!validId(accountId)) return failure('invalid_id', 'The influencer was not found.');
  const account = await UgcCreatorAccount.findById(accountId).lean();
  if (!account || account.platform !== 'instagram' || account.status !== 'active') return failure('account_unavailable', 'The influencer is not available.');
  let job = await activeJob(account._id);
  if (!job) return failure('historical_not_requested', 'No historical collection is waiting for approval.');
  job = await refreshAwaiting(job, account);
  if (job.status !== 'awaiting_cost_approval') {
    return failure(
      job.status === 'awaiting_verification' ? 'identity_unverified' : 'historical_not_awaiting_approval',
      job.status === 'awaiting_verification'
        ? 'Verify the profile first. The estimate and approval need the provider-reported post count.'
        : 'This historical collection is not waiting for approval.'
    );
  }
  if (body.confirmed !== true) return failure('confirmation_required', 'Explicit confirmation is required.');
  const amount = Number(body.maxAuthorizedUsd);
  if (!Number.isFinite(amount) || amount < MIN_AUTHORIZED_USD || amount > MAX_AUTHORIZED_USD + 1e-9) {
    return failure('invalid_authorization', `The authorized amount must be between $${MIN_AUTHORIZED_USD.toFixed(2)} and $${MAX_AUTHORIZED_USD.toFixed(2)}.`);
  }
  const maxAuthorizedUsd = round6(amount);
  if (!job.estimate || body.estimateFingerprint !== job.estimate.fingerprint) {
    return failure('estimate_changed', 'The estimate changed since it was shown. Review it again before approving.');
  }
  if (maxAuthorizedUsd + 1e-9 < job.estimate.estimatedUsd && body.acceptPartial !== true) {
    return failure('authorization_below_estimate', 'This amount is below the estimate and may stop before every post is collected. Confirm that explicitly.');
  }
  // Fresh read of the provider account at the moment of approval. A missing read fails closed.
  const read = await readCredit(options);
  const exposure = read.exposure;
  const preflight = read.result && read.result.ok !== false ? read.result : null;
  if (!preflight || !preflight.snapshot) return failure('preflight_failed', 'The provider account could not be read, so free credit was not verified. Nothing was authorized.');
  const readiness = evaluateFinancialReadiness({
    preflight: preflight.snapshot,
    expectedAccountId: preflight.expectedAccountId || preflight.snapshot.userId,
    requestedUsd: maxAuthorizedUsd,
    unresolvedExposureUsd: exposure.unresolvedUsd,
    concurrentReservedUsd: exposure.reservedUsd,
    concurrentExecutions: 0,
    limits: { ...DEFAULT_LIMITS, maxOperationUsd: MAX_AUTHORIZED_USD, maxAccountDayUsd: MAX_AUTHORIZED_USD + 1, maxProviderDayUsd: MAX_AUTHORIZED_USD + 1 },
  });
  if (!readiness.ok) {
    return failure(
      readiness.code === 'insufficient_included_credit' ? 'insufficient_free_credit' : readiness.code,
      readiness.code === 'insufficient_included_credit'
        ? 'Free credit does not cover this amount plus the safety buffer. Lower the amount or wait for the next credit period.'
        : readiness.message
    );
  }
  const credit = creditView(preflight, exposure);
  const now = options.now instanceof Date ? options.now : new Date();
  const updated = await UgcHistoricalCollection.findOneAndUpdate(
    { _id: job._id, status: 'awaiting_cost_approval', 'estimate.fingerprint': job.estimate.fingerprint },
    {
      $set: {
        status: 'authorized',
        authorization: {
          maxAuthorizedUsd,
          maxItems: job.estimate.maxItems + Number(job.progress && job.progress.retrievedUnique || 0),
          estimateFingerprint: job.estimate.fingerprint,
          approvedBy: actorId,
          approvedAt: now,
          creditRemainingUsd: preflight.snapshot.remainingUsd,
          authorizationKey: `historical-${job._id}`,
        },
        credit: storedCredit(credit),
        nextRunAt: now,
        startedAt: now,
      },
      $push: { stageHistory: stage('authorized', actorId, `Authorized up to $${maxAuthorizedUsd.toFixed(2)}.`) },
    },
    { new: true }
  ).lean();
  if (!updated) return failure('historical_not_awaiting_approval', 'This historical collection is not waiting for approval.');
  return { ok: true, providerRequests: 0, collection: present(updated) };
}

async function cancelHistoricalCollection(actorId, accountId) {
  const blocked = refuseProtected(accountId);
  if (blocked) return blocked;
  if (!validId(accountId)) return failure('invalid_id', 'The influencer was not found.');
  const job = await activeJob(accountId);
  if (!job) return failure('historical_not_active', 'There is no active historical collection.');
  const idle = !job.currentChunk && ['requested', 'awaiting_verification', 'awaiting_cost_approval', 'authorized', 'queued'].includes(job.status);
  if (idle) {
    const cancelled = await UgcHistoricalCollection.findOneAndUpdate(
      { _id: job._id, status: job.status, currentChunk: null },
      {
        $set: { status: 'cancelled', completedAt: new Date(), stopReason: 'cancelled_by_operator', cancelRequestedAt: new Date(), cancelRequestedBy: actorId },
        $push: { stageHistory: stage('cancelled', actorId, 'Cancelled before any further provider request.') },
      },
      { new: true }
    ).lean();
    if (cancelled) return { ok: true, providerRequests: 0, cancelled: true, collection: present(cancelled) };
  }
  // A batch is already with the provider. It is not aborted: stored results and its charge are accounted first.
  const marked = await UgcHistoricalCollection.findOneAndUpdate(
    { _id: job._id, status: { $in: ACTIVE_STATUSES } },
    { $set: { cancelRequestedAt: new Date(), cancelRequestedBy: actorId } },
    { new: true }
  ).lean();
  if (!marked) return failure('historical_not_active', 'There is no active historical collection.');
  return {
    ok: true,
    providerRequests: 0,
    cancelled: false,
    cancelRequested: true,
    collection: present(marked),
    message: 'The current batch will finish and be stored. No further batch will start.',
  };
}

module.exports = {
  MODES,
  TERMINAL_STATUSES,
  historicalActivation,
  providerReportedPosts,
  providerExposure,
  creditView,
  readHistoricalCollection,
  setInitialCollectionMode,
  prepareHistoricalCollection,
  approveHistoricalCollection,
  cancelHistoricalCollection,
  rejectBrowserEvidence,
  activeJob,
  latestJob,
};
