'use strict';

const UgcMediaRecovery = require('../../../models/UgcMediaRecovery');
const UgcProviderExecution = require('../../../models/UgcProviderExecution');
const { withContentWrite } = require('../contentWorkGate');
const UgcBudgetDay = require('../../../models/UgcBudgetDay');
const { peekMediaHandoff, captureMediaHandoffFromRaw, extractRawActorMedia } = require('./handoff');

/**
 * Media recovery for a queued post whose short-lived media references expired.
 *
 * Tiers, cheapest first, and never more than one new provider run per post:
 *   1. handoff            a ready media handoff already exists. Nothing is fetched.
 *   2. execution_dataset  the post's own earlier collection dataset is read again (a dataset read, no actor run).
 *   3. apify_run          one provider run for the post's permalink. The claim is written before the run is
 *                         submitted and the run id is written before its dataset is read, so a crash or a retry
 *                         reads the same run and never starts a second one.
 *
 * A post whose media cannot be recovered ends as media_expired. It is never classified from metadata alone.
 */

const RECOVERY_LEDGER = 'apify-media-recovery';
// A claimed run whose id was never written means the submission outcome is unknown. It is not repeated.
const UNKNOWN_SUBMISSION_GRACE_MS = 15 * 60 * 1000;
const RATE_LIMIT_WAIT_MS = 5 * 60 * 1000;

function dayKeyOf(date) {
  return date.toISOString().slice(0, 10);
}

function matchesContent(item, content) {
  if (!item || typeof item !== 'object') return false;
  const id = String(content.platformContentId);
  return String(item.id) === id
    || String(item.shortCode) === id
    || (typeof item.url === 'string' && item.url.includes(id));
}

function pick(items, content, { single }) {
  const list = Array.isArray(items) ? items : [];
  return list.find((item) => matchesContent(item, content)) || (single ? list[0] || null : null);
}

function liveAdapter(options) {
  if (options.adapter) return options.adapter;
  if (options.allowLiveProvider !== true) return null;
  try {
    const { createLiveInstagramAdapter } = require('../providers/instagram/adapter');
    return createLiveInstagramAdapter(options.env || process.env, { requestTimeoutMs: options.requestTimeoutMs });
  } catch {
    return null;
  }
}

async function note(contentId, patch) {
  return UgcMediaRecovery.findOneAndUpdate({ contentId }, { $set: patch }, { new: true }).lean();
}

async function recordLedger(now, usd) {
  if (!(usd > 0)) return;
  await UgcBudgetDay.updateOne(
    { dayKey: dayKeyOf(now), provider: RECOVERY_LEDGER },
    { $inc: { settledUsd: Number(usd.toFixed(8)), consumedQuota: 1 } },
    { upsert: true }
  ).catch(() => null);
}

async function capture(item, content, options) {
  const identity = { platform: 'instagram', platformContentId: content.platformContentId, contentType: content.contentType, contentId: content._id };
  const extracted = extractRawActorMedia(item);
  const hasReference = Boolean((extracted.video && extracted.video.ok) || (extracted.thumbnail && extracted.thumbnail.ok) || (extracted.carousel || []).some((row) => row && row.ok));
  if (!hasReference) return { ok: false, code: 'historical_video_url_missing' };
  const allExpired = [extracted.video, extracted.thumbnail, ...(extracted.carousel || [])].filter((row) => row && row.ok).every((row) => row.expired === true);
  if (allExpired) return { ok: false, code: 'media_expired', expired: true };
  const { contentHasEligibleAccount } = require('../contentWorkGate');
  if (!(await contentHasEligibleAccount(content._id))) return { ok: false, code: 'account_unavailable' };
  const captured = await captureMediaHandoffFromRaw(item, identity, { ...options, guardContent: true });
  const ready = captured && captured.receipt && captured.receipt.readyCount > 0;
  if (!ready) return { ok: false, code: (captured && captured.code) || 'media_handoff_capture_failed' };
  return { ok: true };
}

async function tryExecutionDataset(content, adapter, options) {
  const executionId = content.lastSourceExecutionId || content.firstSourceExecutionId;
  if (!executionId || !adapter) return { ok: false, code: 'source_execution_missing' };
  const execution = await UgcProviderExecution.findById(executionId).select('providerRunId').lean();
  if (!execution || !execution.providerRunId) return { ok: false, code: 'provider_run_missing' };
  let items;
  try {
    const run = await adapter.getRun(execution.providerRunId);
    if (!run || run.outcome !== 'succeeded' || !run.datasetId) return { ok: false, code: 'provider_dataset_missing' };
    items = await adapter.getDatasetItems(run);
  } catch {
    // The dataset is gone (the provider keeps unnamed datasets for a limited time) or unreadable.
    return { ok: false, code: 'provider_dataset_missing' };
  }
  const item = pick(items, content, { single: false });
  if (!item) return { ok: false, code: 'post_not_in_dataset' };
  return capture(item, content, options);
}

async function readRunDataset(recovery, content, adapter, options, now) {
  let run;
  try {
    run = await adapter.getRun(recovery.runId);
  } catch (err) {
    return { ok: false, code: 'media_run_pending', deferred: true };
  }
  if (!run || run.outcome === 'running' || run.outcome === 'queued' || run.outcome === 'pending') {
    return { ok: false, code: 'media_run_pending', deferred: true };
  }
  if (run.outcome !== 'succeeded') {
    await note(content._id, { state: 'failed', lastCode: 'media_run_failed', lastAt: now });
    return { ok: false, code: 'media_expired', terminal: true, reason: 'media_run_failed' };
  }
  const charged = typeof run.actualChargedUsd === 'number' ? run.actualChargedUsd : null;
  if (charged != null && recovery.chargeState !== 'known') {
    await note(content._id, { confirmedUsd: charged, chargeState: 'known' });
    await recordLedger(now, charged);
  }
  let items;
  try {
    items = await adapter.getDatasetItems(run);
  } catch {
    return { ok: false, code: 'media_run_pending', deferred: true };
  }
  const item = pick(items, content, { single: true });
  if (!item) {
    await note(content._id, { state: 'failed', lastCode: 'post_not_returned', lastAt: now });
    return { ok: false, code: 'historical_video_url_missing' };
  }
  const captured = await capture(item, content, options);
  if (captured.ok) {
    await note(content._id, { state: 'recovered', tier: 'apify_run', lastCode: 'recovered', lastAt: now });
    return { ok: true, tier: 'apify_run' };
  }
  await note(content._id, { state: captured.expired ? 'expired' : 'failed', lastCode: captured.code, lastAt: now });
  return { ok: false, code: captured.expired ? 'media_expired' : captured.code, terminal: captured.expired === true };
}

/**
 * Makes the post's media ready for classification. Returns { ok: true, tier } when a handoff is ready, or a
 * failure: media_run_pending (deferred, try later), media_expired (terminal), or a plain code.
 */
async function recoverMedia(content, attempt, options = {}) {
  const env = options.env || process.env;
  const now = options.now || new Date();
  if (!content || !content._id || !content.platformContentId) return { ok: false, code: 'content_required' };

  const handoff = await peekMediaHandoff('instagram', content.platformContentId, { env });
  if (handoff && handoff.readyCount > 0) return { ok: true, tier: 'handoff' };

  const permalink = content.permalink && content.permalink.availability === 'present' ? content.permalink.value : null;
  let recovery = await withContentWrite(content._id, (session) => UgcMediaRecovery.findOneAndUpdate(
    { contentId: content._id },
    { $setOnInsert: { contentId: content._id, platformContentId: String(content.platformContentId), state: 'none' } },
    { upsert: true, new: true, session }
  ).lean());
  if (!recovery) return { ok: false, code: 'account_unavailable' };
  if (recovery.state === 'expired') return { ok: false, code: 'media_expired', terminal: true };

  const adapter = liveAdapter(options);
  if (!adapter) return { ok: false, code: 'media_provider_unavailable' };

  if (recovery.runId) {
    // The one run for this post already exists. Read it again.
    return readRunDataset(recovery, content, adapter, options, now);
  }
  if (recovery.attempts > 0) {
    // A run was claimed but its id was never written, so whether it started is unknown. It is not repeated.
    const waited = now.getTime() - new Date(recovery.lastAt || recovery.updatedAt || now).getTime();
    if (waited < UNKNOWN_SUBMISSION_GRACE_MS) return { ok: false, code: 'media_run_pending', deferred: true };
    await note(content._id, { state: 'failed', lastCode: 'run_submission_unknown', lastAt: now });
    return { ok: false, code: 'media_expired', terminal: true, reason: 'run_submission_unknown' };
  }

  // Tier 2: the post's own earlier dataset, read once.
  if (recovery.datasetReads < 1) {
    await UgcMediaRecovery.updateOne({ contentId: content._id }, { $inc: { datasetReads: 1 } });
    const earlier = await tryExecutionDataset(content, adapter, options);
    if (earlier.ok) {
      await note(content._id, { state: 'recovered', tier: 'execution_dataset', lastCode: 'recovered', lastAt: now });
      return { ok: true, tier: 'execution_dataset' };
    }
    await note(content._id, { lastCode: earlier.code, lastAt: now });
  }

  // Tier 3: at most one new run for this post.
  if (!permalink) return { ok: false, code: 'permalink_missing' };
  const claimed = await withContentWrite(content._id, (session) => UgcMediaRecovery.findOneAndUpdate(
    { contentId: content._id, attempts: 0, runId: null },
    { $set: { state: 'run_submitted', tier: 'apify_run', lastCode: 'run_claimed', lastAt: now }, $inc: { attempts: 1 } },
    { new: true, session }
  ).lean());
  if (!claimed) return { ok: false, code: 'media_run_pending', deferred: true };
  let submitted;
  try {
    submitted = await adapter.submitRun({ profileUrl: permalink, mode: 'content', resultsLimit: 1, executionId: String(content._id) });
  } catch (err) {
    const rejected = err && (err.submission === 'rejected' || err.retryable === true || err.code === 'rate_limited' || err.httpStatus != null);
    if (rejected) {
      // The provider answered, so no run started. The claim is returned and the post tries again later.
      await UgcMediaRecovery.updateOne({ contentId: content._id, runId: null }, { $set: { state: 'none', attempts: 0, lastCode: String((err && err.code) || 'submit_rejected').slice(0, 80), lastAt: now } });
      return { ok: false, code: (err && err.code) || 'media_run_rejected', deferred: true, rateLimited: err && err.code === 'rate_limited', retryAfterMs: (err && err.retryAfterMs) || RATE_LIMIT_WAIT_MS };
    }
    throw err;
  }
  if (!submitted || submitted.outcome === 'ambiguous_submission' || !submitted.runId) {
    await note(content._id, { state: 'run_submitted', lastCode: 'run_submission_unknown', lastAt: now });
    return { ok: false, code: 'media_run_pending', deferred: true };
  }
  // The run id is stored before anything is read from it.
  recovery = await note(content._id, {
    runId: submitted.runId,
    datasetId: submitted.datasetId || null,
    estimatedUsd: Number(submitted.estimatedUsd) || 0,
    chargeState: submitted.actualChargedUsd != null ? 'known' : 'unknown',
    ...(submitted.actualChargedUsd != null ? { confirmedUsd: submitted.actualChargedUsd } : {}),
    lastCode: 'run_started',
    lastAt: now,
  });
  if (submitted.actualChargedUsd != null) await recordLedger(now, submitted.actualChargedUsd);
  else await recordLedger(now, Number(submitted.estimatedUsd) || 0);
  if (submitted.outcome !== 'succeeded') return { ok: false, code: 'media_run_pending', deferred: true };
  return readRunDataset(recovery, content, adapter, options, now);
}

/**
 * Called when a download of recovered media failed because the reference had expired. The post already used its
 * one new run (or its earlier dataset), so it ends as media_expired instead of being retried forever.
 */
async function markMediaExpired(contentId, code, now = new Date()) {
  const recovery = await UgcMediaRecovery.findOne({ contentId }).lean();
  if (recovery && recovery.attempts >= 1) {
    await note(contentId, { state: 'expired', lastCode: String(code || 'media_reference_expired').slice(0, 80), lastAt: now });
    return { expired: true };
  }
  return { expired: false };
}

async function reconcileDeletedContentRecovery(recovery, options) {
  if (!recovery?.runId) return;
  const adapter = liveAdapter(options);
  if (!adapter) return;
  const run = await adapter.getRun(recovery.runId);
  if (!run || !['succeeded', 'failed', 'aborted', 'timed_out'].includes(run.outcome)) return;
  const charged = typeof run.actualChargedUsd === 'number' ? run.actualChargedUsd : null;
  const session = await UgcMediaRecovery.db.startSession();
  try {
    await session.withTransaction(async () => {
      const state = await UgcMediaRecovery.findOneAndUpdate(
        { _id: recovery._id, state: 'run_submitted', runId: recovery.runId },
        { $set: {
          state: run.outcome === 'succeeded' ? 'recovered' : 'failed',
          lastCode: 'account_deletion_settled',
          lastAt: new Date(),
          ...(charged == null ? {} : { chargeState: 'known', confirmedUsd: charged }),
        } },
        { new: false, session },
      ).lean();
      if (state && state.chargeState !== 'known' && charged != null) {
        await UgcBudgetDay.updateOne(
          { provider: RECOVERY_LEDGER, dayKey: dayKeyOf(state.lastAt || new Date()) },
          { $inc: { settledUsd: charged - (state.estimatedUsd || 0) } },
          { upsert: true, session },
        );
      }
    }, { timeoutMS: 500 });
  } finally {
    await session.endSession();
  }
}

module.exports = { reconcileDeletedContentRecovery, RECOVERY_LEDGER, recoverMedia, markMediaExpired };
