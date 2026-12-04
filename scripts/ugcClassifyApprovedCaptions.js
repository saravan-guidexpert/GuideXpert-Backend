'use strict';

const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

const ACCOUNT_ID = '6b0d9c7f6485dc04190f76c8';
const HANDLE = '___venkat.__.32';
const {
  BATCH_APPROVAL,
  MODEL_ID,
  SAFE_INPUT_TOKENS,
  MAX_REQUEST_USD,
  describeUgcOpenAiConfig,
  prepareBoundedRequest,
  submitBoundedClassification,
} = require('../services/ugc/classification/openai');
const {
  assessEvidence,
  evidenceFromStoredContent,
} = require('../services/ugc/classification/evidence');
const {
  enqueueClassification,
  claimAttempt,
  processAttempt,
} = require('../services/ugc/classification/lifecycle');
const { readGenreAnalytics, compareGenreCoverage } = require('../services/ugc/classification/analytics');
const { isExpired } = require('../services/ugc/policy/retention');
const UgcContent = require('../models/UgcContent');
const UgcContentAssociation = require('../models/UgcContentAssociation');
const UgcContentClassification = require('../models/UgcContentClassification');
const UgcClassificationAttempt = require('../models/UgcClassificationAttempt');
const UgcContentMetricSnapshot = require('../models/UgcContentMetricSnapshot');

function text(field) {
  return field && field.availability === 'present' && typeof field.value === 'string' ? field.value : null;
}

async function main() {
  const approvalIndex = process.argv.indexOf('--approve');
  if (approvalIndex < 0 || process.argv[approvalIndex + 1] !== BATCH_APPROVAL) {
    console.log(JSON.stringify({
      ok: false,
      executed: false,
      providerRequests: 0,
      code: 'explicit_batch_approval_required',
      message: 'This manual caption batch does not run unless --approve is the exact historical batch code. It is not recurring classification authority.',
    }));
    return;
  }
  const config = describeUgcOpenAiConfig();
  if (!config.dedicatedKeyPresent || config.suffix !== 'booA' || config.model !== MODEL_ID || config.fallbackToSharedKey !== false) {
    throw new Error('The dedicated classification key is not the approved key.');
  }
  if (String(process.env.UGC_CLASSIFICATION_ENABLED) === 'true') {
    throw new Error('Global classification is enabled. This batch will not run.');
  }
  const { connectValidationDb } = require('../services/ugc/validation/connectValidationDb');
  await connectValidationDb();
  await Promise.all([
    UgcClassificationAttempt.createIndexes(),
    UgcContentClassification.createIndexes(),
  ]);
  const associations = await UgcContentAssociation.find({ accountId: ACCOUNT_ID, platform: 'instagram' }).lean();
  const content = await UgcContent.find({ _id: { $in: associations.map((row) => row.contentId) }, platform: 'instagram' }).lean();
  const selected = content.slice(0, 5).sort((left, right) => {
    const leftReady = assessEvidence(evidenceFromStoredContent(left).evidence).sufficient ? 1 : 0;
    const rightReady = assessEvidence(evidenceFromStoredContent(right).evidence).sufficient ? 1 : 0;
    return leftReady - rightReady;
  });
  const results = [];
  let stopped = null;
  for (const row of selected) {
    const built = evidenceFromStoredContent(row);
    if (!built.ok) {
      results.push({ contentId: String(row._id), platformContentId: row.platformContentId, skipped: built.code });
      continue;
    }
    const assessment = assessEvidence(built.evidence);
    const expired = isExpired(row.firstDiscoveredAt, new Date(), 'metadata', { extendedRetention: false });
    const identity = {
      contentId: row._id,
      platform: row.platform,
      platformContentId: row.platformContentId,
    };
    const existing = await UgcContentClassification.findOne({ contentId: row._id, active: true }).lean();
    const priorAttempt = await UgcClassificationAttempt.findOne({ contentId: row._id }).lean();
    if (existing || priorAttempt) {
      results.push({ contentId: String(row._id), platformContentId: row.platformContentId, duplicate: true, modelCalled: false });
      continue;
    }
    if (expired) {
      results.push({ contentId: String(row._id), platformContentId: row.platformContentId, skipped: 'retention_expired', modelCalled: false });
      continue;
    }
    if (!assessment.sufficient) {
      const queued = await enqueueClassification(identity, built.evidence, {
        approvedValidationWrite: true,
        modelId: MODEL_ID,
      });
      if (queued.attempt && queued.attempt.status === 'pending') {
        const claimed = await claimAttempt({ owner: 'approved-caption-batch' });
        if (!claimed || String(claimed.contentId) !== String(row._id)) {
          stopped = 'claim_mismatch';
          break;
        }
        const finished = await processAttempt(claimed, built.evidence);
        results.push({
          contentId: String(row._id),
          platformContentId: row.platformContentId,
          contentType: row.contentType,
          evidence: text(row.caption),
          evidenceReason: assessment.reason,
          modelCalled: false,
          attemptStatus: finished.attempt ? finished.attempt.status : finished.code,
          primaryGenre: 'unclassified',
          reviewStatus: 'unreviewed',
        });
        if (!finished.ok || finished.modelCalled) {
          stopped = 'unexpected_model_call';
          break;
        }
      } else {
        results.push({
          contentId: String(row._id),
          platformContentId: row.platformContentId,
          contentType: row.contentType,
          evidence: text(row.caption),
          evidenceReason: assessment.reason,
          modelCalled: false,
          attemptStatus: queued.attempt ? queued.attempt.status : queued.code,
          primaryGenre: 'unclassified',
          reviewStatus: 'unreviewed',
        });
      }
      continue;
    }
    const prepared = prepareBoundedRequest(built.evidence);
    if (prepared.estimatedInputTokens > SAFE_INPUT_TOKENS || prepared.worstCaseUsd > MAX_REQUEST_USD) {
      stopped = 'exposure_cap';
      results.push({
        contentId: String(row._id),
        platformContentId: row.platformContentId,
        modelCalled: false,
        estimatedInputTokens: prepared.estimatedInputTokens,
        worstCaseUsd: prepared.worstCaseUsd,
      });
      break;
    }
    const queued = await enqueueClassification(identity, built.evidence, {
      approvedValidationWrite: true,
      modelId: MODEL_ID,
    });
    if (!queued.ok || queued.duplicate || !queued.attempt || queued.attempt.status !== 'pending') {
      stopped = queued.code || 'not_pending';
      break;
    }
    const claimed = await claimAttempt({ owner: 'approved-caption-batch' });
    if (!claimed || String(claimed.contentId) !== String(row._id)) {
      stopped = 'claim_mismatch';
      break;
    }
    let captured = null;
    const finished = await processAttempt(claimed, built.evidence, {
      deadlineMs: 45000,
      classify: async () => {
        const submitted = await submitBoundedClassification(built.evidence, {
          batchApproval: BATCH_APPROVAL,
          request: prepared.request,
          estimatedInputTokens: prepared.estimatedInputTokens,
          deadlineMs: 45000,
        });
        captured = submitted;
        return submitted.output || { status: 'unparsed' };
      },
    });
    if (captured && captured.usage && finished.attempt) {
      await UgcClassificationAttempt.updateOne({ _id: finished.attempt._id }, { $set: { usage: captured.usage } });
    }
    const stored = await UgcContentClassification.findOne({ contentId: row._id, active: true }).lean();
    results.push({
      contentId: String(row._id),
      platformContentId: row.platformContentId,
      contentType: row.contentType,
      evidence: text(row.caption),
      evidenceMode: 'metadata_only',
      basis: 'stored_caption',
      modelCalled: Boolean(finished.modelCalled || captured),
      httpStatus: captured ? captured.httpStatus : null,
      usage: captured ? captured.usage : null,
      attemptStatus: finished.attempt ? finished.attempt.status : finished.code,
      primaryGenre: stored ? stored.primaryGenre : null,
      secondaryGenres: stored ? stored.secondaryGenres : [],
      confidence: stored ? stored.modelConfidence : null,
      explanation: stored ? stored.explanation : null,
      reviewStatus: stored ? stored.reviewStatus : null,
      reviewRequired: stored ? stored.reviewRequired : null,
      classificationId: stored ? String(stored._id) : null,
    });
    if (!finished.ok || (finished.attempt && ['submission_unknown', 'provider_failed'].includes(finished.attempt.status))) {
      stopped = finished.attempt ? finished.attempt.status : finished.code;
      break;
    }
  }
  const classifiedContent = results.find((row) => row.modelCalled);
  const duplicate = classifiedContent
    ? await enqueueClassification({
      contentId: classifiedContent.contentId,
      platform: 'instagram',
      platformContentId: classifiedContent.platformContentId,
    }, evidenceFromStoredContent(await UgcContent.findById(classifiedContent.contentId).lean()).evidence, {
      approvedValidationWrite: true,
      modelId: 'gpt-6-luna-replaced',
    })
    : null;
  let immutability = null;
  if (classifiedContent && duplicate && duplicate.duplicate) {
    const source = await UgcContent.findById(classifiedContent.contentId).lean();
    const snapshot = await UgcContentMetricSnapshot.findOne({ contentId: source._id }).sort({ observedAt: -1 }).lean();
    const originalCaption = source.caption.value;
    const originalLikes = snapshot && snapshot.likeCount ? snapshot.likeCount.value : null;
    try {
      await UgcContent.updateOne({ _id: source._id }, { $set: { 'caption.value': `${originalCaption}\nprobe` } });
      if (snapshot && typeof originalLikes === 'number') {
        await UgcContentMetricSnapshot.updateOne({ _id: snapshot._id }, { $set: { 'likeCount.value': originalLikes + 1, 'commentCount.value': (snapshot.commentCount.value || 0) + 1 } });
      }
      const afterChange = await enqueueClassification({
        contentId: source._id,
        platform: source.platform,
        platformContentId: source.platformContentId,
      }, evidenceFromStoredContent(await UgcContent.findById(source._id).lean()).evidence, { approvedValidationWrite: true, modelId: MODEL_ID });
      const still = await UgcContentClassification.findOne({ contentId: source._id, active: true }).lean();
      immutability = {
        captionAndMetricsStayClassified: Boolean(afterChange.duplicate && still && String(still._id) === classifiedContent.classificationId),
        primaryGenre: still ? still.primaryGenre : null,
      };
    } finally {
      await UgcContent.updateOne({ _id: source._id }, { $set: { 'caption.value': originalCaption } });
      if (snapshot && typeof originalLikes === 'number') {
        await UgcContentMetricSnapshot.updateOne({ _id: snapshot._id }, { $set: { 'likeCount.value': originalLikes, 'commentCount.value': snapshot.commentCount.value } });
      }
    }
  }
  const storedRows = await UgcContentClassification.find({ contentId: { $in: selected.map((row) => row._id) }, active: true }).lean();
  const snapshots = await UgcContentMetricSnapshot.find({ contentId: { $in: selected.map((row) => row._id) } }).sort({ observedAt: -1 }).lean();
  const latest = new Map();
  for (const snapshot of snapshots) if (!latest.has(String(snapshot.contentId))) latest.set(String(snapshot.contentId), snapshot);
  const analytics = readGenreAnalytics({
    items: selected.map((row) => ({
      contentId: row._id,
      publishedAt: row.publishedAt,
      classification: storedRows.find((item) => String(item.contentId) === String(row._id)) || null,
      snapshot: latest.get(String(row._id)) || null,
    })),
    minSample: 5,
  });
  const comparison = compareGenreCoverage([{ subject: HANDLE, report: analytics }]);
  const report = {
    handle: HANDLE,
    eligible: selected.length,
    requests: results.filter((row) => row.modelCalled).length,
    stopped,
    results,
    duplicatePrevented: Boolean(duplicate && duplicate.duplicate),
    duplicateClassificationId: duplicate && duplicate.classification ? String(duplicate.classification._id) : null,
    immutability,
    analytics: analytics.ok ? {
      coverage: analytics.coverage,
      primaryDistribution: analytics.primaryDistribution,
      secondaryDistribution: analytics.secondaryDistribution,
      dominant: analytics.dominant,
      genres: (analytics.genres || []).map((genre) => ({
        genre: genre.genre,
        content: genre.content,
        likes: genre.performance.likes,
        comments: genre.performance.comments,
        views: genre.performance.views,
        engagement: genre.performance.engagement,
      })),
    } : analytics,
    comparison,
    ledger: (() => {
      try {
        const saved = JSON.parse(fs.readFileSync(path.join(__dirname, '../.ugc-validation/openai-caption-batch.json'), 'utf8'));
        return { requestCount: saved.requestCount, spentUsd: saved.spentUsd, items: saved.items };
      } catch { return { requestCount: 0, spentUsd: 0, items: [] }; }
    })(),
    counts: {
      classifications: await UgcContentClassification.countDocuments(),
      attempts: await UgcClassificationAttempt.countDocuments(),
    },
  };
  console.log(JSON.stringify(report, null, 2));
  await mongoose.disconnect();
}

main().catch(async (error) => {
  console.error(JSON.stringify({ ok: false, code: error.code || 'batch_failed', message: String(error.message || error).slice(0, 300) }));
  try { await mongoose.disconnect(); } catch { /* already closed */ }
  process.exit(1);
});
