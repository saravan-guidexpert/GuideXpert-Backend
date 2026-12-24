'use strict';

const { withAccountWrite } = require('../accountWriteGate');
const crypto = require('crypto');
const UgcCreator = require('../../../models/UgcCreator');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const { recordAccountSyncOutcome } = require('./accountSyncStatus');
const { captureThumbnails } = require('../media/thumbnailStore');
const UgcProviderExecution = require('../../../models/UgcProviderExecution');
const UgcIngestion = require('../../../models/UgcIngestion');
const { sanitizeError } = require('../execution/sanitize');
const { persistAccountMetrics, persistContentItem, persistNormalizedResult } = require('../persistence/ingest');
const { fingerprintResult } = require('./fingerprint');

const SUPPORTED = new Set([
  'instagram_profile',
  'instagram_content',
  'instagram_content_history',
  'youtube_channel',
  'youtube_uploads',
  'youtube_metadata',
]);
const REJECTED_EXECUTION = new Set(['failed', 'ambiguous_submission', 'cancelled', 'timed_out', 'queued', 'submitting', 'submitted', 'running']);

function failure(code, message, extra) {
  return { ok: false, code, message, ...extra };
}

function observedAt(record) {
  const value = record && record.retrievedAt;
  const date = new Date(value);
  if (!value || Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

function contentKey(item) {
  return item && item.platformContentId && item.platformContentId.availability === 'present'
    ? item.platformContentId.value
    : null;
}

function planFor(execution) {
  const result = execution.result;
  if (!result || typeof result !== 'object') return failure('result_missing', 'The succeeded execution has no stored normalized result.');
  const profile = result.profile || null;
  const content = Array.isArray(result.content) ? result.content : [];
  if (execution.operation === 'instagram_profile' && !profile) return failure('result_missing', 'The Instagram profile result is missing.');
  if (execution.operation === 'instagram_content' && content.length === 0) return failure('result_missing', 'The Instagram content result is missing.');
  // A batch past the last post legitimately returns nothing; the collection worker records that as provider exhaustion.
  if (execution.operation === 'youtube_channel' && !profile) return failure('result_missing', 'The YouTube channel result is missing.');
  if (execution.operation === 'youtube_uploads' && content.length === 0) return failure('result_missing', 'The YouTube uploads result is missing.');
  if (execution.operation === 'youtube_metadata' && (!profile || content.length === 0)) {
    return failure('result_missing', 'The YouTube metadata result is missing a channel or its videos.');
  }
  if (profile && !observedAt(profile)) return failure('invalid_timestamp', 'The stored profile observation time is missing.');
  if (content.some((item) => !observedAt(item) || !contentKey(item))) {
    return failure('invalid_timestamp', 'A stored content item is missing its id or observation time.');
  }
  return { ok: true, profile, content };
}

async function claimIngestion(execution, fingerprint, options) {
  const now = options.clock ? options.clock() : new Date();
  const leaseMs = Number.isFinite(options.leaseMs) ? options.leaseMs : 30000;
  const base = {
    executionId: execution._id,
    accountId: execution.accountId,
    creatorId: execution.creatorId,
    platform: execution.platform,
    operation: execution.operation,
    resultFingerprint: fingerprint,
    progress: { total: options.total, completedKeys: [], failed: [] },
  };
  await UgcIngestion.updateOne(
    { executionId: execution._id },
    { $setOnInsert: { ...base, status: 'pending', attemptCount: 0 } },
    { upsert: true, session: options.session },
  );
  const token = crypto.randomBytes(16).toString('hex');
  const claimed = await UgcIngestion.findOneAndUpdate(
    {
      executionId: execution._id,
      $or: [
        { status: { $in: ['pending', 'failed', 'partially_completed'] } },
        { status: 'processing', claimExpiresAt: { $lte: now } },
      ],
    },
    {
      $set: {
        status: 'processing',
        claimToken: token,
        claimOwner: options.workerId || 'ugc-ingestion',
        claimExpiresAt: new Date(now.getTime() + leaseMs),
        startedAt: now,
        resultFingerprint: fingerprint,
        error: { code: null, message: null },
        recovery: { lastStep: null, interrupted: false },
      },
      $inc: { attemptCount: 1 },
    },
    { new: true, session: options.session }
  ).lean();
  if (!claimed) return failure('claim_rejected', 'Another ingestion worker holds this execution.');
  return { ok: true, ingestion: claimed, token };
}

async function ownedUpdate(ingestion, token, patch) {
  const updated = await UgcIngestion.findOneAndUpdate(
    { _id: ingestion._id, claimToken: token, status: 'processing' },
    { $set: patch },
    { new: true }
  ).lean();
  if (!updated) return failure('stale_worker', 'The ingestion claim is no longer current.');
  return { ok: true, ingestion: updated };
}

async function currentResult(executionId, fingerprint) {
  const execution = await UgcProviderExecution.findById(executionId).lean();
  if (!execution) return failure('execution_not_found', 'The source execution does not exist.');
  if (fingerprintResult(execution.result) !== fingerprint) {
    return failure('result_changed', 'The stored normalized result changed during ingestion and was not replaced.');
  }
  return { ok: true, execution };
}

async function ingestExecution(executionId, options = {}) {
  if (options && Object.prototype.hasOwnProperty.call(options, 'result')) {
    return failure('client_result_rejected', 'Ingestion reads only the stored execution result.');
  }
  const execution = await UgcProviderExecution.findById(executionId).lean();
  if (!execution) return failure('execution_not_found', 'The source execution does not exist.');
  if (REJECTED_EXECUTION.has(execution.status) || !SUPPORTED.has(execution.operation)) {
    const code = SUPPORTED.has(execution.operation) ? 'execution_not_succeeded' : 'operation_not_supported';
    await withAccountWrite(execution.accountId, (session) => UgcIngestion.updateOne(
      { executionId: execution._id, status: { $nin: ['completed', 'processing'] } },
      {
        $setOnInsert: {
          accountId: execution.accountId,
          creatorId: execution.creatorId,
          platform: execution.platform,
          operation: execution.operation,
          attemptCount: 0,
          progress: { total: 0, completedKeys: [], failed: [] },
        },
        $set: {
          status: 'skipped',
          completedAt: options.clock ? options.clock() : new Date(),
          error: { code, message: 'This execution is not eligible for ingestion.' },
        },
      },
      { upsert: true, session }
    ), { allowArchived: true });
    return failure(code, 'This execution is not eligible for ingestion.');
  }
  if (execution.youtubePayloadRedactedAt) return failure('expired_provider_result', 'The stored provider result has expired.');
  const plan = planFor(execution);
  if (!plan.ok) return plan;
  const fingerprint = fingerprintResult(execution.result);
  const existing = await UgcIngestion.findOne({ executionId: execution._id }).lean();
  if (existing && existing.status === 'completed') {
    if (existing.resultFingerprint !== fingerprint) {
      return failure('result_changed', 'The stored normalized result no longer matches the completed ingestion.');
    }
    // A replayed completed ingestion repairs an account that still shows an older synchronization state.
    try {
      await recordAccountSyncOutcome(existing.accountId, 'completed', existing.completedAt);
    } catch {
      // Display field only.
    }
    return { ok: true, replayed: true, status: 'completed', ingestion: existing };
  }
  const claim = await withAccountWrite(execution.accountId, async (session) => {
    if (execution.platform === 'youtube' && !(await UgcProviderExecution.exists({
      _id: execution._id, youtubePayloadRedactedAt: null,
    }).session(session))) return failure('expired_provider_result', 'The stored provider result has expired.');
    return claimIngestion(execution, fingerprint, { ...options, session, total: (plan.profile ? 1 : 0) + plan.content.length });
  }, { allowArchived: true });
  if (!claim) return failure('account_deletion_in_progress', 'The account is no longer eligible for ingestion.');
  if (!claim.ok) return claim;
  try {
    return await runClaimed(claim.ingestion, claim.token, execution, plan, options);
  } catch (err) {
    if (err && err.code === 'interrupted') {
      await ownedUpdate(claim.ingestion, claim.token, {
        recovery: { lastStep: err.step || 'interrupted', interrupted: true },
      });
      throw err;
    }
    const error = sanitizeError(err);
    await ownedUpdate(claim.ingestion, claim.token, {
      status: 'failed',
      completedAt: options.clock ? options.clock() : new Date(),
      error: { code: error.code, message: error.message },
    });
    return failure(error.code, error.message);
  }
}

async function runClaimed(ingestion, token, execution, plan, options) {
  const account = await UgcCreatorAccount.findById(execution.accountId).lean();
  const creator = account ? await UgcCreator.findById(account.creatorId).lean() : null;
  const submittedBeforeArchive = account?.status === 'archived' && account.archivedAt
    && (execution.submittedAt || execution.createdAt) <= account.archivedAt;
  if (!account || account.deletionStatus || (account.status !== 'active' && !submittedBeforeArchive)) {
    return finish(ingestion, token, 'failed', 'account_unavailable', 'The tracked account is not active.', options);
  }
  if (!creator || creator.status !== 'active') {
    return finish(ingestion, token, 'failed', 'creator_archived', 'The creator is not active.', options);
  }
  if (account.identityStatus !== 'verified') {
    return finish(ingestion, token, 'failed', 'identity_unverified', 'The tracked account is not verified.', options);
  }
  if (plan.profile && plan.profile.platformAccountId.value !== account.platformAccountId) {
    return finish(ingestion, token, 'failed', 'identity_mismatch', 'The stored profile id does not match the verified account.', options);
  }
  let current = ingestion;
  const completed = new Set(current.progress.completedKeys || []);
  const failures = [];
  if (plan.profile && !completed.has('profile')) {
    const fresh = await currentResult(execution._id, current.resultFingerprint);
    if (!fresh.ok) return finish(ingestion, token, 'failed', fresh.code, fresh.message, options);
    const saved = await persistAccountMetrics({
      accountId: account._id,
      sourceExecutionId: execution._id,
      observedAt: observedAt(plan.profile),
      profile: plan.profile,
    });
    if (!saved.ok) return finish(ingestion, token, 'failed', saved.code, saved.message, options);
    completed.add('profile');
    const progress = await ownedUpdate(current, token, { 'progress.completedKeys': [...completed], 'recovery.lastStep': 'profile' });
    if (!progress.ok) return progress;
    current = progress.ingestion;
  }
  const content = plan.content.filter((item) => !completed.has(contentKey(item)));
  const sharedObservedAt = content.length > 0 && content.every((item) => observedAt(item) === observedAt(content[0]))
    ? observedAt(content[0])
    : null;
  if (!options.interruptAfter && sharedObservedAt && content.length > 1) {
    const fresh = await currentResult(execution._id, current.resultFingerprint);
    if (!fresh.ok) return finish(ingestion, token, 'failed', fresh.code, fresh.message, options);
    const batch = await persistNormalizedResult({
      accountId: account._id,
      sourceExecutionId: execution._id,
      observedAt: sharedObservedAt,
      content,
    });
    (batch.contentResults || []).forEach((result, index) => {
      const key = contentKey(content[index]) || 'content';
      if (result.ok) completed.add(content[index].platformContentId.value);
      else failures.push({ key, code: result.code, message: result.message });
    });
    if (!batch.contentResults) failures.push({ key: 'content', code: batch.code, message: batch.message });
  } else {
    for (const item of content) {
      const fresh = await currentResult(execution._id, current.resultFingerprint);
      if (!fresh.ok) return finish(ingestion, token, 'failed', fresh.code, fresh.message, options);
      const key = contentKey(item);
      const saved = await persistContentItem({
        accountId: account._id,
        sourceExecutionId: execution._id,
        observedAt: observedAt(item),
        content: item,
        interruptAfter: ['content', 'association', 'snapshot'].includes(options.interruptAfter) && completed.size === (plan.profile ? 1 : 0)
          ? options.interruptAfter
          : undefined,
      });
      if (!saved.ok) {
        failures.push({ key, code: saved.code, message: saved.message });
        continue;
      }
      completed.add(key);
      const progress = await ownedUpdate(current, token, { 'progress.completedKeys': [...completed], 'recovery.lastStep': key });
      if (!progress.ok) return progress;
      current = progress.ingestion;
      if (options.interruptAfter === 'item') {
        throw Object.assign(new Error('Ingestion stopped between content items.'), { code: 'interrupted', step: 'item' });
      }
    }
  }
  const recorded = await ownedUpdate(current, token, {
    'progress.completedKeys': [...completed],
    'progress.failed': failures,
    'recovery.lastStep': 'ready_to_complete',
  });
  if (!recorded.ok) return recorded;
  if (options.interruptAfter === 'completion') {
    throw Object.assign(new Error('Ingestion stopped before completion was recorded.'), { code: 'interrupted', step: 'completion' });
  }
  const status = failures.length === 0 ? 'completed' : completed.size > 0 ? 'partially_completed' : 'failed';
  const finished = await finish(recorded.ingestion, token, status, failures[0] ? failures[0].code : null, failures[0] ? failures[0].message : null, options);
  if (finished && finished.status === status) {
    if (account.platform === 'instagram') {
      await captureThumbnails(execution.result && execution.result.content, { fetchImage: options.fetchImage });
    }
    try {
      await recordAccountSyncOutcome(account._id, status, options.clock ? options.clock() : new Date());
    } catch {
      // Account status is a display field; it must never fail an ingestion that already completed.
    }
  }
  return finished;
}

async function finish(ingestion, token, status, code, message, options) {
  const now = options.clock ? options.clock() : new Date();
  const updated = await ownedUpdate(ingestion, token, {
    status,
    completedAt: now,
    error: { code, message },
    'recovery.interrupted': false,
  });
  if (!updated.ok) return updated;
  return {
    ok: status === 'completed',
    status,
    code: status === 'completed' ? null : code,
    message,
    replayed: false,
    ingestion: updated.ingestion,
  };
}

async function ingestExecutions(executionIds, options = {}) {
  const limit = Number.isFinite(options.limit) ? options.limit : 25;
  const selected = executionIds.slice(0, Math.max(0, limit));
  const results = [];
  for (const executionId of selected) {
    results.push(await ingestExecution(executionId, options));
  }
  return { ok: results.every((result) => result.ok), processed: results.length, results };
}

module.exports = {
  ingestExecution,
  ingestExecutions,
  SUPPORTED,
};
