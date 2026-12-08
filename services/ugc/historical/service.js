'use strict';

const { withAccountWrite } = require('../accountWriteGate');
const mongoose = require('mongoose');
const UgcCreator = require('../../../models/UgcCreator');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcAccountMetricSnapshot = require('../../../models/UgcAccountMetricSnapshot');
const UgcHistoricalCollection = require('../../../models/UgcHistoricalCollection');
const { failure } = require('../onboarding/protection');
const { ACTIVE_STATUSES, TERMINAL_STATUSES } = require('./constants');
const { estimateCollection } = require('./estimate');
const { present } = require('./present');
const { readClassificationSummary } = require('../classification/accountSummary');

const MODES = ['latest_five', 'historical', 'register_only'];
const BROWSER_EVIDENCE = ['preflight', 'budget', 'spent', 'spentUsd', 'reservedUsd', 'maxItems', 'authorizationKey', 'providerRequests', 'status', 'remainingUsd', 'creditRemainingUsd'];

// Historical collection is part of the permanent automation. It is stopped by the emergency pause or by the
// automation settings (checked by the dispatcher), not by a per-deployment activation flag.
function historicalActivation(env = process.env) {
  if (env && env.UGC_EMERGENCY_PAUSE === 'true') {
    return { ok: false, code: 'emergency_disabled', message: 'Provider work is paused.' };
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

function discoveryEligibility(account, reportedPosts) {
  if (reportedPosts == null && account.verification?.publicAccessibility !== 'public') {
    return failure('profile_visibility_unconfirmed', 'Public visibility is required to discover posts without a reported count.');
  }
  return null;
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

async function resumeBasis(accountId) {
  const previous = await UgcHistoricalCollection.findOne({
    accountId,
    status: { $in: ['partially_completed', 'budget_exhausted', 'failed', 'cancelled'] },
  }).sort({ createdAt: -1 }).lean();
  if (!previous || previous.exhausted === true || !previous.checkpoint || !previous.checkpoint.olderThanDate) return null;
  return previous;
}

async function refreshAwaiting(job, account) {
  if (job.status !== 'awaiting_verification' || !isVerified(account) || account.verification?.publicAccessibility === 'restricted') return job;
  const reported = await providerReportedPosts(account);
  if (discoveryEligibility(account, reported.posts)) return job;
  const alreadyCollected = job.progress ? Number(job.progress.retrievedUnique || 0) : 0;
  const estimated = estimateCollection({ reportedPosts: reported.posts, alreadyCollected });
  if (!estimated.ok) return job;
  const updated = await UgcHistoricalCollection.findOneAndUpdate(
    { _id: job._id, status: 'awaiting_verification' },
    {
      $set: {
        status: 'awaiting_cost_approval',
        providerReportedPosts: reported.posts,
        reportedAt: reported.posts == null ? null : (reported.at || new Date()),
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
  const account = await UgcCreatorAccount.findOne({ _id: accountId, deletionStatus: null }).lean();
  if (!account || account.platform !== 'instagram') return failure('not_found', 'The influencer was not found.');
  let job = await latestJob(account._id);
  if (job && ACTIVE_STATUSES.includes(job.status)) job = await refreshAwaiting(job, account);
  return {
    ok: true,
    providerRequests: 0,
    activated: activation.ok,
    activation: activation.ok ? null : { code: activation.code, message: activation.message },
    initialCollectionMode: account.initialCollectionMode || 'latest_five',
    verified: isVerified(account),
    collection: present(job),
    classificationSummary: job ? await readClassificationSummary(account._id) : null,
  };
}

async function setInitialCollectionMode(actorId, accountId, mode) {
  if (!validId(accountId)) return failure('invalid_id', 'The influencer was not found.');
  if (!MODES.includes(mode)) return failure('invalid_mode', 'Choose latest five posts, all historical posts, or register only.');
  const account = await UgcCreatorAccount.findOne({ _id: accountId, deletionStatus: null }).lean();
  if (!account || account.platform !== 'instagram' || account.status !== 'active') return failure('account_unavailable', 'The influencer is not available.');
  const job = await activeJob(account._id);
  if (job && mode !== 'historical' && ['authorized', 'queued', 'collecting', 'ingesting'].includes(job.status)) {
    return failure('historical_in_progress', 'A historical collection is running. Cancel it before choosing another option.');
  }
  await UgcCreatorAccount.updateOne({ _id: account._id, status: 'active', deletionStatus: null }, { $set: { initialCollectionMode: mode, updatedBy: actorId } });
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
  if (!validId(accountId)) return failure('invalid_id', 'The influencer was not found.');
  const account = await UgcCreatorAccount.findOne({ _id: accountId, deletionStatus: null }).lean();
  if (!account || account.platform !== 'instagram' || account.status !== 'active') return failure('account_unavailable', 'The influencer is not available.');
  const creator = await UgcCreator.findById(account.creatorId).select('status').lean();
  if (!creator || creator.status !== 'active') return failure('creator_archived', 'The creator is not active.');
  if (account.onboardingStage === 'paused' || account.onboardingStage === 'archived') {
    return failure('automatic_paused', 'A paused or archived influencer cannot start a collection.');
  }
  if (account.verification?.publicAccessibility === 'restricted') {
    return failure('account_unavailable', 'A restricted profile cannot start historical collection.');
  }
  const existing = await activeJob(account._id);
  if (existing) {
    const refreshed = await refreshAwaiting(existing, account);
    return { ok: true, providerRequests: 0, existing: true, collection: present(refreshed) };
  }
  const verified = isVerified(account);
  const resumeFrom = options.resume === false ? null : await resumeBasis(account._id);
  const carried = resumeFrom && resumeFrom.progress ? resumeFrom.progress : null;
  const alreadyCollected = carried ? Number(carried.retrievedUnique || 0) : 0;
  // The automatic registration owns one historical job, including after it reaches a terminal status.
  const onboardingJobId = options.automaticOnboarding === true ? account._id : null;
  const base = {
    ...(onboardingJobId ? { _id: onboardingJobId } : {}),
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
        executionIds: resumeFrom.executionIds,
        seenContentIds: resumeFrom.seenContentIds,
      }
      : {}),
  };
  if (!verified) {
    base.status = 'awaiting_verification';
    base.stageHistory.push(stage('awaiting_verification', actorId, 'The profile must be verified before an estimate can be shown.'));
  } else {
    const reported = await providerReportedPosts(account);
    const ineligible = discoveryEligibility(account, reported.posts);
    if (ineligible) return ineligible;
    const estimated = estimateCollection({ reportedPosts: reported.posts, alreadyCollected });
    if (!estimated.ok) return failure(estimated.code, estimated.message);
    base.status = 'awaiting_cost_approval';
    base.providerReportedPosts = reported.posts;
    base.reportedAt = reported.posts == null ? null : (reported.at || new Date());
    base.estimate = estimated.estimate;
    base.stageHistory.push(stage('awaiting_cost_approval', actorId, 'Estimate prepared. Waiting for explicit approval.'));
  }
  let created;
  try {
    created = await withAccountWrite(account._id, async (session) => {
      const [job] = await UgcHistoricalCollection.create([base], { session });
      return job;
    });
    if (!created) return failure('account_unavailable', 'The influencer is not available.');
  } catch (err) {
    if (err && err.code === 11000) {
      const raced = (onboardingJobId && await UgcHistoricalCollection.findById(onboardingJobId).lean())
        || await activeJob(account._id);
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
  await UgcCreatorAccount.updateOne({ _id: account._id, status: 'active', deletionStatus: null }, { $set: { initialCollectionMode: 'historical', updatedBy: actorId } });
  return { ok: true, providerRequests: 0, existing: false, collection: present(created.toObject()) };
}

function rejectBrowserEvidence(body) {
  return BROWSER_EVIDENCE.find((name) => Object.prototype.hasOwnProperty.call(body || {}, name)) || null;
}

async function approveHistoricalCollection(actorId, accountId, body = {}, options = {}) {
  const activation = historicalActivation(options.env || process.env);
  if (!activation.ok) return failure(activation.code, activation.message);
  if (rejectBrowserEvidence(body)) {
    return failure('ignored_client_budget', 'Limits are assigned by the server, not the browser.');
  }
  if (!validId(accountId)) return failure('invalid_id', 'The influencer was not found.');
  const account = await UgcCreatorAccount.findOne({ _id: accountId, deletionStatus: null }).lean();
  if (!account || account.platform !== 'instagram' || account.status !== 'active') return failure('account_unavailable', 'The influencer is not available.');
  if (account.verification?.publicAccessibility === 'restricted') {
    return failure('account_unavailable', 'A restricted profile cannot start historical collection.');
  }
  let job = await activeJob(account._id);
  if (!job) return failure('historical_not_requested', 'No historical collection is waiting for approval.');
  job = await refreshAwaiting(job, account);
  if (job.status !== 'awaiting_cost_approval') {
    return failure(
      job.status === 'awaiting_verification' ? 'identity_unverified' : 'historical_not_awaiting_approval',
      job.status === 'awaiting_verification'
        ? 'Verify the profile before approving historical collection.'
        : 'This historical collection is not waiting for approval.'
    );
  }
  const ineligible = discoveryEligibility(account, job.providerReportedPosts);
  if (ineligible) return ineligible;
  if (body.confirmed !== true) return failure('confirmation_required', 'Explicit confirmation is required.');
  if (body.classifyAfterCollection != null && typeof body.classifyAfterCollection !== 'boolean') {
    return failure('invalid_classification_choice', 'Choose whether the collected posts are classified automatically.');
  }
  const now = options.now instanceof Date ? options.now : new Date();
  const classifyAfterCollection = body.classifyAfterCollection === true;
  const updated = await UgcHistoricalCollection.findOneAndUpdate(
    { _id: job._id, status: 'awaiting_cost_approval' },
    {
      $set: {
        status: 'authorized',
        classifyAfterCollection,
        authorization: {
          maxItems: job.estimate.maxItems + Number(job.progress && job.progress.retrievedUnique || 0),
          approvedBy: actorId,
          approvedAt: now,
          authorizationKey: `historical-${job._id}`,
        },
        nextRunAt: now,
        startedAt: now,
      },
      $push: {
        stageHistory: stage(
          'authorized',
          actorId,
          classifyAfterCollection ? 'Confirmed. Collected posts will be classified.' : 'Confirmed. Collected posts will be stored without classification.'
        ),
      },
    },
    { new: true }
  ).lean();
  if (!updated) return failure('historical_not_awaiting_approval', 'This historical collection is not waiting for approval.');
  return { ok: true, providerRequests: 0, collection: present(updated) };
}

async function cancelHistoricalCollection(actorId, accountId) {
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
  readHistoricalCollection,
  setInitialCollectionMode,
  prepareHistoricalCollection,
  approveHistoricalCollection,
  cancelHistoricalCollection,
  rejectBrowserEvidence,
  activeJob,
  latestJob,
};
