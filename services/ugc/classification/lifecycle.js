'use strict';

const { randomUUID } = require('crypto');
const mongoose = require('mongoose');
const UgcClassificationAttempt = require('../../../models/UgcClassificationAttempt');
const UgcContentClassification = require('../../../models/UgcContentClassification');
const { sanitizeError } = require('../execution/sanitize');
const { approvedModelId, classifyEvidence } = require('./gemini');
const { sanitizeClassification, validateClassification } = require('./validate');
const { PROMPT_VERSION } = require('./prompt');
const { TAXONOMY_VERSION, UNCLASSIFIED } = require('./taxonomy');
const { assessEvidence, evidenceFromStoredContent, prepareMediaAcquisition, prepareTranscriptAcquisition } = require('./evidence');
const { admitClassification } = require('./budget');
const { classificationWritesBlocked } = require('./writeGate');
const { classifyLiveWithAdmission } = require('./openai');

const CONFIDENCE_REVIEW_THRESHOLD = 0.85;
const MAX_ATTEMPTS = 1;
const DEFAULT_LEASE_MS = 30 * 1000;

function failure(code, message) {
  return { ok: false, code, message };
}

function storedFields(output, evidence) {
  const format = evidence && evidence.dimensions && evidence.dimensions.contentFormat;
  return {
    topics: Array.isArray(output.topics) ? output.topics.slice(0, 8) : [],
    contentFormat: output.contentFormat || (format && format.value) || null,
    language: output.language || null,
    languages: Array.isArray(output.languages) ? output.languages.slice(0, 4) : (output.language ? [output.language] : []),
    keywords: Array.isArray(output.keywords) ? output.keywords.slice(0, 12) : [],
    evidenceTypes: Array.isArray(output.evidenceTypes) ? output.evidenceTypes.slice(0, 16) : [evidence.mode],
    confidenceIndicator: output.confidenceIndicator || null,
    missingEvidence: Array.isArray(output.missingEvidence) ? output.missingEvidence.slice(0, 8) : [],
    reviewRequired: output.reviewRequired === true,
    contentTitle: typeof output.contentTitle === 'string' ? output.contentTitle.slice(0, 100) : null,
    detailedGenre: typeof output.detailedGenre === 'string' ? output.detailedGenre.slice(0, 100) : null,
    contentSummary: typeof output.contentSummary === 'string' ? output.contentSummary.slice(0, 800) : null,
    contentIntent: output.contentIntent || null,
    keyTakeaways: Array.isArray(output.keyTakeaways) ? output.keyTakeaways.slice(0, 5) : [],
    evidenceCoverage: output.evidenceCoverage && typeof output.evidenceCoverage === 'object'
      ? output.evidenceCoverage
      : null,
  };
}

function storedStatus(output) {
  if (output.status === 'insufficient_evidence') return 'insufficient_evidence';
  if (output.status === 'review_required' || output.reviewRequired === true) return 'review_required';
  return 'classified';
}

function abstainOutput(evidence, assessment) {
  const format = evidence.dimensions && evidence.dimensions.contentFormat && evidence.dimensions.contentFormat.availability === 'present'
    ? evidence.dimensions.contentFormat.value
    : 'unknown';
  const missing = (assessment && assessment.missingEvidence) || [];
  return {
    schemaVersion: 'ugc-classification-1',
    taxonomyVersion: TAXONOMY_VERSION,
    promptVersion: PROMPT_VERSION,
    modelId: approvedModelId(),
    status: 'insufficient_evidence',
    primaryGenre: UNCLASSIFIED.id,
    secondaryGenres: [],
    presentationStyle: 'unknown',
    promotionalIntent: 'unknown',
    sponsorshipIndicators: [],
    explanation: `The supplied evidence is not sufficient (${assessment ? assessment.reason : 'thin'}). Missing: ${missing.join(', ') || 'none'}.`,
    evidenceReferences: [],
    abstained: true,
    modelConfidence: null,
    topics: [],
    contentFormat: format,
    language: null,
    languages: [],
    keywords: [],
    evidenceTypes: [evidence.mode],
    confidenceIndicator: 'insufficient',
    missingEvidence: missing,
    reviewRequired: true,
    contentTitle: null,
    detailedGenre: null,
    contentSummary: null,
    contentIntent: 'unknown',
    keyTakeaways: [],
    evidenceCoverage: {
      caption: false,
      frames: false,
      slides: false,
      transcript: false,
      audio: false,
      note: 'Insufficient evidence for content intelligence.',
    },
  };
}

function contentIdentity(content) {
  if (!content || !mongoose.Types.ObjectId.isValid(content.contentId)) return null;
  if (content.platform !== 'instagram' && content.platform !== 'youtube') return null;
  if (typeof content.platformContentId !== 'string' || !content.platformContentId.trim()) return null;
  return {
    contentId: new mongoose.Types.ObjectId(String(content.contentId)),
    platform: content.platform,
    platformContentId: content.platformContentId.trim(),
  };
}

function idempotencyKey(identity) {
  return `content:${String(identity.contentId)}`;
}

function presentCount(evidence) {
  return (evidence.items || []).filter((item) => item.availability === 'present').length;
}

async function findStored(contentId) {
  return UgcContentClassification.findOne({ contentId, active: true }).lean();
}

async function storeClassification(attempt, evidence, output, now) {
  const active = await UgcContentClassification.findOne({ contentId: attempt.contentId }).sort({ version: -1 });
  if (active) return { locked: Boolean(active.locked), duplicate: true, classification: active.toObject() };
  const created = await UgcContentClassification.create({
    contentId: attempt.contentId,
    platform: attempt.platform,
    platformContentId: attempt.platformContentId,
    version: 1,
    active: false,
    locked: false,
    primaryGenre: output.primaryGenre,
    secondaryGenres: output.secondaryGenres,
    presentationStyle: output.presentationStyle,
    promotionalIntent: output.promotionalIntent,
    sponsorshipIndicators: output.sponsorshipIndicators,
    evidenceMode: evidence.mode,
    evidenceFingerprint: evidence.fingerprint,
    modelId: output.modelId,
    taxonomyVersion: TAXONOMY_VERSION,
    promptVersion: PROMPT_VERSION,
    classifiedAt: now,
    modelConfidence: Object.prototype.hasOwnProperty.call(output, 'modelConfidence') ? output.modelConfidence : null,
    confidenceMeaning: 'model_reported_uncalibrated',
    explanation: output.explanation,
    ...storedFields(output, evidence),
    status: storedStatus(output),
    reviewStatus: 'unreviewed',
    modelOutput: output,
    corrections: [],
    sourceAttemptId: attempt._id,
  });
  if (active) {
    await UgcContentClassification.updateOne({ _id: active._id, active: true }, { $set: { active: false } });
  }
  const activated = await UgcContentClassification.findOneAndUpdate(
    { _id: created._id, active: false },
    { $set: { active: true } },
    { new: true }
  ).lean();
  return { classification: activated };
}

async function enqueueClassification(content, evidence, options = {}) {
  if (classificationWritesBlocked(process.env, options)) {
    return failure('persistent_validation_database', 'Classifications are not written to the validation database.');
  }
  const identity = contentIdentity(content);
  if (!identity) return failure('invalid_content', 'A canonical content identity is required.');
  if (!evidence || evidence.fingerprint == null) return failure('invalid_evidence', 'Evidence is required.');
  const key = idempotencyKey(identity);
  const stored = await findStored(identity.contentId);
  if (stored) {
    const attempt = await UgcClassificationAttempt.findOne({ contentId: identity.contentId }).lean();
    return { ok: true, duplicate: true, classification: stored, attempt };
  }
  const existingAttempt = await UgcClassificationAttempt.findOne({ contentId: identity.contentId }).lean();
  if (existingAttempt) return { ok: true, duplicate: true, attempt: existingAttempt };
  const now = options.now || new Date();
  let status = 'pending';
  if (presentCount(evidence) === 0) status = options.waitForEvidence ? 'awaiting_evidence' : 'insufficient_evidence';
  let attempt;
  try {
    attempt = await UgcClassificationAttempt.create({
      idempotencyKey: key,
      ...identity,
      evidenceFingerprint: evidence.fingerprint,
      taxonomyVersion: TAXONOMY_VERSION,
      promptVersion: PROMPT_VERSION,
      modelId: options.modelId || approvedModelId(),
      status,
      attemptCount: 0,
      maxAttempts: MAX_ATTEMPTS,
      ambiguous: false,
    });
  } catch (err) {
    if (err && err.code === 11000) {
      const raced = await UgcClassificationAttempt.findOne({ contentId: identity.contentId }).lean();
      return { ok: true, duplicate: true, attempt: raced };
    }
    throw err;
  }
  if (status === 'insufficient_evidence') {
    const stored = await storeClassification(attempt, evidence, abstainOutput(evidence, assessEvidence(evidence)), now);
    await UgcClassificationAttempt.updateOne({ _id: attempt._id }, { $set: { classificationId: stored.classification._id } });
    attempt = await UgcClassificationAttempt.findById(attempt._id).lean();
    return { ok: true, attempt, classification: stored.classification };
  }
  return { ok: true, attempt: attempt.toObject() };
}

async function claimAttempt(options = {}) {
  const now = options.now || new Date();
  const leaseMs = options.leaseMs || DEFAULT_LEASE_MS;
  const token = randomUUID();
  const attempt = await UgcClassificationAttempt.findOneAndUpdate(
    {
      status: { $in: ['pending', 'budget_blocked', 'provider_unavailable'] },
      ambiguous: { $ne: true },
      submissionStarted: { $ne: true },
      $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $lte: now } }],
    },
    {
      $set: {
        status: 'processing',
        leaseToken: token,
        leaseOwner: options.owner || 'worker',
        leaseExpiresAt: new Date(now.getTime() + leaseMs),
      },
    },
    { sort: { createdAt: 1 }, new: true }
  ).lean();
  return attempt;
}

async function finishAttempt(attempt, leaseToken, patch) {
  const updated = await UgcClassificationAttempt.findOneAndUpdate(
    { _id: attempt._id, leaseToken, status: 'processing' },
    { $set: { ...patch, leaseToken: null, leaseExpiresAt: null, leaseOwner: null } },
    { new: true }
  ).lean();
  if (!updated) return failure('stale_worker', 'The classification lease is no longer current.');
  return { ok: true, attempt: updated };
}

async function processAttempt(attempt, evidence, options = {}) {
  if (!attempt || attempt.status !== 'processing') return failure('not_processing', 'Only a claimed attempt can be processed.');
  const locked = await UgcContentClassification.findOne({ contentId: attempt.contentId, active: true, locked: true }).lean();
  if (locked) return finishAttempt(attempt, attempt.leaseToken, { status: 'skipped', error: { code: 'human_locked', message: 'A human correction is locked.', retryable: false, submission: null } });
  const duplicate = await findStored(attempt.contentId);
  if (duplicate) {
    return finishAttempt(attempt, attempt.leaseToken, { status: duplicate.locked ? 'skipped' : 'classified', classificationId: duplicate._id, error: { code: 'duplicate_classification', message: 'This content already has a stored classification.', retryable: false, submission: null } });
  }
  const media = prepareMediaAcquisition();
  const transcript = prepareTranscriptAcquisition();
  if (media.available || transcript.available || media.downloads || transcript.downloads) {
    return failure('media_acquisition_disabled', 'Media and transcript acquisition stay disabled.');
  }
  const assessment = assessEvidence(evidence);
  if (!assessment.sufficient) {
    const output = abstainOutput(evidence, assessment);
    const validation = validateClassification(output, evidence);
    if (!validation.ok) {
      return finishAttempt(attempt, attempt.leaseToken, {
        status: 'failed',
        error: { code: 'invalid_model_response', message: validation.errors.join(',').slice(0, 300), retryable: false, submission: null },
      });
    }
    const owned = await UgcClassificationAttempt.findOne({ _id: attempt._id, leaseToken: attempt.leaseToken, status: 'processing' }).lean();
    if (!owned) return failure('stale_worker', 'The classification lease is no longer current.');
    const stored = await storeClassification(attempt, evidence, output, options.now || new Date());
    if (stored.locked) {
      return finishAttempt(attempt, attempt.leaseToken, { status: 'skipped', error: { code: 'human_locked', message: 'A human correction is locked.', retryable: false, submission: null } });
    }
    const finished = await finishAttempt(attempt, attempt.leaseToken, {
      status: 'review_required',
      classificationId: stored.classification._id,
      error: { code: null, message: null, retryable: false, submission: null },
    });
    return { ...finished, modelCalled: false };
  }
  const marked = await UgcClassificationAttempt.updateOne(
    { _id: attempt._id, leaseToken: attempt.leaseToken, status: 'processing', submissionStarted: { $ne: true } },
    { $set: { submissionStarted: true }, $inc: { attemptCount: 1 } }
  );
  if (marked.matchedCount !== 1) return failure('stale_worker', 'The classification lease is no longer current.');
  const context = { submitted: false, markSubmitted() { this.submitted = true; } };
  const provider = options.provider || 'mock';
  let result;
  try {
    if (provider === 'openai') {
      result = await classifyLiveWithAdmission(evidence, {
        allowLive: options.admission ? options.admission.admitted === true : false,
        admission: options.admission || admitClassification(),
        deadlineMs: options.deadlineMs,
        classify: options.classify,
        images: options.images,
        context,
        env: options.env,
        fetch: options.fetch,
      });
    } else {
      result = await classifyEvidence(evidence, {
        provider: 'mock',
        deadlineMs: options.deadlineMs,
        classify: options.classify,
        context,
      });
    }
  } catch (err) {
    const sanitized = sanitizeError(err);
    return finishAttempt(attempt, attempt.leaseToken, {
      status: 'submission_unknown',
      ambiguous: true,
      submissionStarted: true,
      error: { ...sanitized, code: 'ambiguous_submission', retryable: false, submission: 'ambiguous' },
    });
  }
  if (context.submitted) {
    await UgcClassificationAttempt.updateOne(
      { _id: attempt._id, leaseToken: attempt.leaseToken, status: 'processing' },
      { $set: { submissionStarted: true } }
    );
  }
  const sanitized = sanitizeClassification(result.output);
  const validation = validateClassification(sanitized, evidence);
  if (!validation.ok) {
    const output = abstainOutput(evidence, { reason: 'invalid_model_response', missingEvidence: [] });
    output.explanation = 'The model output did not match the classification schema. It was not requested again.';
    const stored = await storeClassification(attempt, evidence, output, options.now || new Date());
    return finishAttempt(attempt, attempt.leaseToken, {
      status: 'review_required',
      classificationId: stored.classification ? stored.classification._id : null,
      error: {
        code: 'invalid_model_response',
        message: validation.errors.join(',').slice(0, 300),
        retryable: false,
        submission: null,
      },
      invalidResponseSummary: {
        validationErrors: validation.errors.slice(0, 12),
        keys: sanitized && typeof sanitized === 'object' ? Object.keys(sanitized).slice(0, 40) : [],
        missingEvidenceType: sanitized && sanitized.missingEvidence == null ? 'absent' : Array.isArray(sanitized.missingEvidence) ? 'array' : typeof (sanitized && sanitized.missingEvidence),
        blankMissingEvidenceRemoved: Array.isArray(result.output && result.output.missingEvidence)
          && Array.isArray(sanitized.missingEvidence)
          && result.output.missingEvidence.length !== sanitized.missingEvidence.length,
      },
    });
  }
  result.output = sanitized;
  if (typeof result.output.modelConfidence === 'number' && result.output.modelConfidence < CONFIDENCE_REVIEW_THRESHOLD) {
    result.output.reviewRequired = true;
  }
  const owned = await UgcClassificationAttempt.findOne({ _id: attempt._id, leaseToken: attempt.leaseToken, status: 'processing' }).lean();
  if (!owned) return failure('stale_worker', 'The classification lease is no longer current.');
  const stored = await storeClassification(attempt, evidence, result.output, options.now || new Date());
  if (stored.locked) {
    return finishAttempt(attempt, attempt.leaseToken, { status: 'skipped', error: { code: 'human_locked', message: 'A human correction is locked.', retryable: false, submission: null } });
  }
  const status = result.output.reviewRequired === true || result.output.status === 'insufficient_evidence' ? 'review_required' : 'classified';
  const finished = await finishAttempt(attempt, attempt.leaseToken, { status, classificationId: stored.classification._id, error: { code: null, message: null, retryable: false, submission: null } });
  return { ...finished, modelCalled: true };
}

async function recoverExpiredLeases(options = {}) {
  const now = options.now || new Date();
  const expired = await UgcClassificationAttempt.find({ status: 'processing', leaseExpiresAt: { $lte: now } }).lean();
  const results = [];
  for (const attempt of expired) {
    if (attempt.submissionStarted || attempt.ambiguous) {
      const updated = await UgcClassificationAttempt.findOneAndUpdate(
        { _id: attempt._id, status: 'processing', leaseToken: attempt.leaseToken },
        {
          $set: {
            status: 'submission_unknown',
            ambiguous: true,
            leaseToken: null,
            leaseExpiresAt: null,
            leaseOwner: null,
            error: { code: 'ambiguous_submission', message: 'The lease expired after a submission started. It was not repeated.', retryable: false, submission: 'ambiguous' },
          },
        },
        { new: true }
      ).lean();
      results.push(updated || { ok: false, code: 'stale_worker' });
    } else {
      const updated = await UgcClassificationAttempt.findOneAndUpdate(
        { _id: attempt._id, status: 'processing', leaseToken: attempt.leaseToken },
        { $set: { status: 'pending', leaseToken: null, leaseExpiresAt: null, leaseOwner: null } },
        { new: true }
      ).lean();
      results.push(updated || { ok: false, code: 'stale_worker' });
    }
  }
  return results;
}

function publicClassificationState(attempt, classification) {
  if (classification && (classification.reviewStatus === 'approved' || classification.reviewStatus === 'corrected')) return 'human_verified';
  if (classification && classification.reviewStatus === 'insufficient') return 'human_unclassified';
  if (attempt && (attempt.status === 'submission_unknown' || attempt.ambiguous === true)) return 'submission_unknown';
  if (attempt && attempt.status === 'provider_failed') return 'provider_failed';
  if (attempt && attempt.status === 'budget_blocked') return 'budget_blocked';
  if (attempt && attempt.status === 'provider_unavailable') return 'provider_unavailable';
  if (attempt && attempt.status === 'failed') return 'provider_failed';
  if (attempt && (attempt.status === 'pending' || attempt.status === 'awaiting_evidence')) return 'queued';
  if (attempt && attempt.status === 'processing') return 'processing';
  if (attempt && attempt.status === 'review_required') return 'review_required';
  if (attempt && attempt.status === 'insufficient_evidence') return 'insufficient_evidence';
  if (attempt && attempt.status === 'classified') return 'classified';
  if (classification && classification.status === 'insufficient_evidence') return 'insufficient_evidence';
  if (classification && classification.status === 'review_required') return 'review_required';
  if (classification && classification.status === 'classified') return 'classified';
  return 'not_classified';
}

async function loadStoredEvidence(attempt) {
  const UgcContent = require('../../../models/UgcContent');
  const content = await UgcContent.findById(attempt.contentId).lean();
  if (!content) return null;
  const built = evidenceFromStoredContent(content);
  return built.ok ? built.evidence : null;
}

async function runClassificationPass(options = {}) {
  if (classificationWritesBlocked(options.env || process.env, options)) {
    return failure('persistent_validation_database', 'Classifications are not written to the validation database.');
  }
  const limit = Math.min(4, Math.max(1, Number.isInteger(options.limit) ? options.limit : 2));
  const now = options.now || new Date();
  await recoverExpiredLeases({ now });
  const admission = admitClassification({ blocked: options.budgetBlocked === true }, options.env || process.env);
  const requested = options.provider || (admission.admitted ? 'openai' : 'mock');
  if (requested !== 'mock' && requested !== 'openai') {
    const status = options.budgetBlocked === true ? 'budget_blocked' : 'provider_unavailable';
    const pending = await UgcClassificationAttempt.find({ status: 'pending', ambiguous: { $ne: true } }).sort({ createdAt: 1 }).limit(limit).lean();
    const results = [];
    for (const attempt of pending) {
      const updated = await UgcClassificationAttempt.findOneAndUpdate(
        { _id: attempt._id, status: 'pending' },
        { $set: {
          status,
          error: {
            code: status,
            message: status === 'budget_blocked'
              ? 'Classification budget admission refused a live call.'
              : 'The classification provider is not available. No live request was sent.',
            retryable: false,
            submission: null,
          },
        } },
        { new: true }
      ).lean();
      if (updated) results.push(updated);
    }
    return { ok: true, liveSubmission: 'disabled', providerCalls: 0, processed: results.length, results, admission };
  }
  if (requested === 'openai' && admission.admitted !== true) {
    const pending = await UgcClassificationAttempt.find({ status: 'pending', ambiguous: { $ne: true } }).sort({ createdAt: 1 }).limit(limit).lean();
    const results = [];
    for (const attempt of pending) {
      const updated = await UgcClassificationAttempt.findOneAndUpdate(
        { _id: attempt._id, status: 'pending' },
        { $set: {
          status: 'budget_blocked',
          error: {
            code: 'budget_blocked',
            message: 'Classification budget admission refused a live call.',
            retryable: false,
            submission: null,
          },
        } },
        { new: true }
      ).lean();
      if (updated) results.push(updated);
    }
    return { ok: true, liveSubmission: 'disabled', providerCalls: 0, processed: results.length, results, admission };
  }
  const provider = requested;
  let claimed = 0;
  let providerCalls = 0;
  const results = [];
  async function worker() {
    for (;;) {
      if (claimed >= limit) return;
      claimed += 1;
      const attempt = await claimAttempt({ owner: options.owner || 'classification-pass', now, leaseMs: options.leaseMs });
      if (!attempt) return;
      const evidence = options.evidenceFor ? await options.evidenceFor(attempt) : await loadStoredEvidence(attempt);
      if (!evidence) {
        results.push(await finishAttempt(attempt, attempt.leaseToken, {
          status: 'failed',
          error: { code: 'evidence_missing', message: 'Stored evidence could not be prepared.', retryable: false, submission: null },
        }));
        continue;
      }
      if (assessEvidence(evidence).sufficient) providerCalls += 1;
      results.push(await processAttempt(attempt, evidence, {
        ...options,
        now,
        provider,
        admission,
      }));
    }
  }
  await Promise.all([worker(), worker()]);
  return {
    ok: true,
    liveSubmission: provider === 'openai' && admission.admitted ? 'enabled' : 'disabled',
    provider,
    providerCalls,
    processed: results.length,
    results,
    admission,
  };
}

module.exports = {
  MAX_ATTEMPTS,
  DEFAULT_LEASE_MS,
  enqueueClassification,
  claimAttempt,
  processAttempt,
  recoverExpiredLeases,
  publicClassificationState,
  runClassificationPass,
};
