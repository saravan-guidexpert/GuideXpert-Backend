'use strict';

const mongoose = require('mongoose');
const UgcAccountMetricSnapshot = require('../../../models/UgcAccountMetricSnapshot');
const UgcContent = require('../../../models/UgcContent');
const UgcContentAssociation = require('../../../models/UgcContentAssociation');
const UgcContentClassification = require('../../../models/UgcContentClassification');
const UgcContentMetricSnapshot = require('../../../models/UgcContentMetricSnapshot');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcRetentionRun = require('../../../models/UgcRetentionRun');
const Attempt = require('../../../models/UgcClassificationAttempt');
const { disposableDatabase, connectionIdentity } = require('../sync/productionScheduleGate');
const { hostedSideEffectsBlocked, isProductionVercel } = require('../../../config/deploymentRuntime');
const { resolveCapabilities } = require('./capabilities');
const { isExpired } = require('./retention');

const DEFAULT_BATCH = 25;
const MAX_BATCH = 100;
const DEFAULT_TIME_LIMIT_MS = 25000;

function databaseName() {
  const { ugcDatabaseName } = require('../db/connection');
  return ugcDatabaseName() || (mongoose.connection && mongoose.connection.name) || '';
}

function persistentDatabase() {
  return databaseName() === 'ugc_validation';
}

function batchSize(limit) {
  if (!Number.isInteger(limit) || limit < 1) return DEFAULT_BATCH;
  return Math.min(limit, MAX_BATCH);
}

function audit(action, collection, ids) {
  return {
    at: new Date().toISOString(),
    action,
    collection,
    count: ids.length,
    ids: ids.map(String),
  };
}

function missingMetric() {
  return { value: null, availability: 'missing' };
}

async function expiredSnapshots(now, capabilities, limit) {
  const rows = await UgcAccountMetricSnapshot.find({ platform: 'youtube' })
    .sort({ observedAt: 1, _id: 1 })
    .limit(limit * 4)
    .select('_id accountId observedAt')
    .lean();
  return rows.filter((row) => isExpired(row.observedAt, now, 'statistic', capabilities)).slice(0, limit);
}

async function expiredContent(now, capabilities, limit) {
  const rows = await UgcContent.find({ platform: 'youtube' })
    .sort({ lastObservedAt: 1, _id: 1 })
    .limit(limit * 4)
    .select('_id lastObservedAt platformContentId')
    .lean();
  return rows.filter((row) => isExpired(row.lastObservedAt, now, 'metadata', capabilities)).slice(0, limit);
}

async function expiredContentSnapshots(contentIds, now, capabilities, limit) {
  if (!contentIds.length) {
    const rows = await UgcContentMetricSnapshot.find({})
      .sort({ observedAt: 1, _id: 1 })
      .limit(limit * 4)
      .select('_id contentId observedAt')
      .lean();
    const content = rows.length
      ? await UgcContent.find({ _id: { $in: rows.map((row) => row.contentId) } }).select('_id platform').lean()
      : [];
    const youtube = new Set(content.filter((row) => row.platform === 'youtube').map((row) => String(row._id)));
    return rows.filter((row) => youtube.has(String(row.contentId)) && isExpired(row.observedAt, now, 'statistic', capabilities)).slice(0, limit);
  }
  const rows = await UgcContentMetricSnapshot.find({ contentId: { $in: contentIds } }).select('_id contentId observedAt').lean();
  return rows.filter((row) => isExpired(row.observedAt, now, 'statistic', capabilities)).slice(0, limit);
}

async function accountsToRedact(now, capabilities, limit) {
  const newest = await UgcAccountMetricSnapshot.aggregate([
    { $match: { platform: 'youtube' } },
    { $sort: { observedAt: -1 } },
    { $group: { _id: '$accountId', observedAt: { $first: '$observedAt' } } },
  ]);
  return newest
    .filter((row) => isExpired(row.observedAt, now, 'metadata', capabilities))
    .slice(0, limit)
    .map((row) => row._id);
}

async function undatedYouTubeAccounts(limit) {
  const accounts = await UgcCreatorAccount.find({
    platform: 'youtube',
    identityStatus: 'verified',
    platformAccountId: { $type: 'string' },
  }).select('_id').limit(limit).lean();
  if (!accounts.length) return [];
  const dated = await UgcAccountMetricSnapshot.distinct('accountId', {
    accountId: { $in: accounts.map((row) => row._id) },
    platform: 'youtube',
  });
  const known = new Set(dated.map(String));
  return accounts.filter((row) => !known.has(String(row._id))).map((row) => row._id);
}

async function inventory({ now = new Date(), capabilities, limit = DEFAULT_BATCH } = {}) {
  const cap = batchSize(limit);
  const current = capabilities || resolveCapabilities({});
  const [accountRows, contentRows, undated] = await Promise.all([
    expiredSnapshots(now, current, cap),
    expiredContent(now, current, cap),
    undatedYouTubeAccounts(cap),
  ]);
  const contentIds = contentRows.map((row) => row._id);
  const contentSnapshots = await expiredContentSnapshots(contentIds, now, current, cap);
  const redactAccounts = await accountsToRedact(now, current, cap);
  return {
    database: databaseName(),
    accountSnapshots: accountRows.map((row) => row._id),
    contentSnapshots: contentSnapshots.map((row) => row._id),
    content: contentIds,
    accountsToRedact: redactAccounts,
    undatedProviderIdentity: undated,
    instagramIncluded: false,
  };
}

function planFrom(found) {
  return {
    ok: true,
    mode: 'dry-run',
    executed: false,
    writes: false,
    database: found.database,
    batchLimit: DEFAULT_BATCH,
    delete: {
      ugc_account_metric_snapshots: found.accountSnapshots.map(String),
      ugc_content_metric_snapshots: found.contentSnapshots.map(String),
      ugc_content: found.content.map(String),
    },
    redact: {
      ugc_creator_accounts: found.accountsToRedact.map(String),
    },
    missingRetentionMetadata: {
      ugc_creator_accounts: found.undatedProviderIdentity.map(String),
    },
    related: {
      ugc_content_associations: 'Delete associations whose content id is in the content batch.',
      ugc_content_classifications: 'Delete YouTube classification rows for that content batch.',
    },
    audit: [
      audit('plan', 'ugc_account_metric_snapshots', found.accountSnapshots),
      audit('plan', 'ugc_content_metric_snapshots', found.contentSnapshots),
      audit('plan', 'ugc_content', found.content),
      audit('plan', 'ugc_creator_accounts', found.accountsToRedact),
    ],
  };
}

async function planCleanup(options) {
  return planFrom(await inventory(options));
}

async function claimRun(now) {
  await UgcRetentionRun.createIndexes();
  await UgcRetentionRun.updateMany(
    { status: 'running', startedAt: { $lte: new Date(now.getTime() - 120000) } },
    { $set: { status: 'failed', errorCode: 'cleanup_lease_expired', finishedAt: now } },
  );
  try {
    return await UgcRetentionRun.create({
      runKey: `retention-${now.getTime()}-${Math.random().toString(16).slice(2, 10)}`,
      status: 'running',
      startedAt: now,
    });
  } catch (err) {
    if (err && err.code === 11000) return null;
    throw err;
  }
}

async function finishRun(run, status, summary, errorCode) {
  run.status = status;
  run.finishedAt = new Date();
  run.summary = summary;
  run.errorCode = errorCode || null;
  await run.save();
}

async function redactAccounts(ids) {
  const rows = await UgcCreatorAccount.find({ _id: { $in: ids }, platform: 'youtube' }).select('_id').lean();
  await Promise.all(rows.map((row) => UgcCreatorAccount.updateOne(
    { _id: row._id, platform: 'youtube' },
    {
      $set: {
        handle: null,
        platformAccountId: null,
        canonicalProfileUrl: `internal:redacted:${row._id}`,
        normalizedAccountKey: `youtube:redacted:${row._id}`,
      },
    }
  )));
  return rows.length;
}

async function executeCleanup(options = {}) {
  const now = options.now ? new Date(options.now) : new Date();
  const started = Date.now();
  const budgetMs = Number.isFinite(options.timeLimitMs) ? options.timeLimitMs : DEFAULT_TIME_LIMIT_MS;
  if (options.execute !== true) return planCleanup({ ...options, now });
  if (persistentDatabase() || !disposableDatabase(connectionIdentity(UgcContent.db))
    || hostedSideEffectsBlocked() || isProductionVercel()) {
    const plan = await planCleanup({ ...options, now });
    return { ok: false, code: 'persistent_database_refused', executed: false, plan };
  }
  const plan = await planCleanup({ ...options, now });
  const run = await claimRun(now);
  if (!run) return { ok: false, code: 'cleanup_in_progress', executed: false, plan };
  try {
    if (options.injectFailure === 'before-delete') {
      const error = new Error('injected');
      error.code = 'injected_failure';
      throw error;
    }
    if (Date.now() - started >= budgetMs) {
      await finishRun(run, 'partial', { deleted: 0, reason: 'time_limit' }, 'cleanup_time_limit');
      return { ok: true, executed: false, partial: true, code: 'cleanup_time_limit', plan, runId: String(run._id) };
    }
    const events = [];
    const snapshotIds = plan.delete.ugc_content_metric_snapshots;
    const contentIds = [];
    for (const id of plan.delete.ugc_content) {
      if (await Attempt.exists({ contentId: id, submissionStarted: true, status: { $in: ['processing', 'submission_unknown'] } })) continue;
      contentIds.push(id);
    }
    const accountIds = plan.delete.ugc_account_metric_snapshots;
    const redactIds = plan.redact.ugc_creator_accounts;
    if (snapshotIds.length) {
      await UgcContentMetricSnapshot.deleteMany({ _id: { $in: snapshotIds } });
      events.push(audit('delete', 'ugc_content_metric_snapshots', snapshotIds));
    }
    if (contentIds.length) {
      await UgcContentAssociation.deleteMany({ contentId: { $in: contentIds } });
      await UgcContentMetricSnapshot.deleteMany({ contentId: { $in: contentIds } });
      await UgcContentClassification.deleteMany({ contentId: { $in: contentIds }, platform: 'youtube' });
      await Attempt.deleteMany({ contentId: { $in: contentIds }, platform: 'youtube' });
      await UgcContent.deleteMany({ _id: { $in: contentIds }, platform: 'youtube' });
      events.push(audit('delete', 'ugc_content', contentIds));
    }
    if (accountIds.length) {
      await UgcAccountMetricSnapshot.deleteMany({ _id: { $in: accountIds }, platform: 'youtube' });
      events.push(audit('delete', 'ugc_account_metric_snapshots', accountIds));
    }
    if (redactIds.length) {
      await redactAccounts(redactIds);
      events.push(audit('redact', 'ugc_creator_accounts', redactIds));
    }
    const again = await planCleanup({ ...options, now });
    const summary = {
      accountSnapshots: accountIds.length,
      contentSnapshots: snapshotIds.length,
      content: contentIds.length,
      accountsRedacted: redactIds.length,
    };
    const clear = again.delete.ugc_account_metric_snapshots.length === 0
      && again.delete.ugc_content_metric_snapshots.length === 0
      && again.delete.ugc_content.length === 0;
    await finishRun(run, clear ? 'completed' : 'partial', summary, null);
    return {
      ok: true,
      mode: 'execute',
      executed: true,
      idempotent: clear,
      deleted: { ...plan.delete, ugc_content: contentIds },
      audit: events,
      remaining: again.delete,
      runId: String(run._id),
    };
  } catch (err) {
    await finishRun(run, 'failed', { deleted: 0 }, err.code || 'cleanup_failed');
    return { ok: false, code: 'cleanup_failed', executed: false, errorCode: err.code || 'cleanup_failed', runId: String(run._id) };
  }
}

async function runRetentionSimulation({ now, timeLimitMs }) {
  if (!disposableDatabase(connectionIdentity(UgcContent.db)) || hostedSideEffectsBlocked() || isProductionVercel()) {
    return { ok: false, executed: false, code: 'disposable_database_required' };
  }
  return executeCleanup({ execute: true, now, timeLimitMs, batchSize: 5 });
}

module.exports = {
  runRetentionSimulation,
  DEFAULT_BATCH,
  DEFAULT_TIME_LIMIT_MS,
  executeCleanup,
  inventory,
  planCleanup,
};
