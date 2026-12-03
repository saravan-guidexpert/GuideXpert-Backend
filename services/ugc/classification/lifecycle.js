'use strict';

const { randomUUID } = require('crypto');
const mongoose = require('mongoose');
const UgcClassificationAttempt = require('../../../models/UgcClassificationAttempt');
const UgcContentClassification = require('../../../models/UgcContentClassification');
const { fingerprintResult } = require('../ingestion/fingerprint');
const { sanitizeError } = require('../execution/sanitize');
const { approvedModelId, classifyEvidence } = require('./gemini');
const { validateClassification } = require('./validate');
const { PROMPT_VERSION } = require('./prompt');
const { TAXONOMY_VERSION, UNCLASSIFIED } = require('./taxonomy');

const MAX_ATTEMPTS = 3;
const DEFAULT_LEASE_MS = 30 * 1000;

function failure(code, message) {
  return { ok: false, code, message };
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

function idempotencyKey(identity, evidence) {
  return fingerprintResult({
    contentId: String(identity.contentId),
    platform: identity.platform,
    platformContentId: identity.platformContentId,
    evidenceFingerprint: evidence.fingerprint,
    taxonomyVersion: TAXONOMY_VERSION,
    promptVersion: PROMPT_VERSION,
    modelId: approvedModelId(),
  });
}

function presentCount(evidence) {
  return (evidence.items || []).filter((item) => item.availability === 'present').length;
}

async function findConfig(identity, evidence) {
  return UgcContentClassification.findOne({
    contentId: identity.contentId,
    evidenceFingerprint: evidence.fingerprint,
    taxonomyVersion: TAXONOMY_VERSION,
    promptVersion: PROMPT_VERSION,
    modelId: approvedModelId(),
  }).lean();
}

async function storeClassification(attempt, evidence, output, now) {
  const active = await UgcContentClassification.findOne({ contentId: attempt.contentId, active: true });
  if (active && active.locked) return { locked: true, classification: active.toObject() };
  const existing = await findConfig(attempt, evidence);
  if (existing) return { duplicate: true, classification: existing };
  const created = await UgcContentClassification.create({
    contentId: attempt.contentId,
    platform: attempt.platform,
    platformContentId: attempt.platformContentId,
    version: active ? active.version + 1 : 1,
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
    status: output.status === 'insufficient_evidence' ? 'insufficient_evidence' : 'classified',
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
  const identity = contentIdentity(content);
  if (!identity) return failure('invalid_content', 'A canonical content identity is required.');
  if (!evidence || evidence.fingerprint == null) return failure('invalid_evidence', 'Evidence is required.');
  const key = idempotencyKey(identity, evidence);
  const existingAttempt = await UgcClassificationAttempt.findOne({ idempotencyKey: key }).lean();
  if (existingAttempt) return { ok: true, duplicate: true, attempt: existingAttempt };
  const existing = await findConfig(identity, evidence);
  if (existing) return { ok: true, duplicate: true, classification: existing, attempt: null };
  const locked = await UgcContentClassification.findOne({ contentId: identity.contentId, active: true, locked: true }).lean();
  const now = options.now || new Date();
  let status = 'pending';
  if (locked) status = 'skipped';
  else if (presentCount(evidence) === 0) status = options.waitForEvidence ? 'awaiting_evidence' : 'insufficient_evidence';
  let attempt;
  try {
    attempt = await UgcClassificationAttempt.create({
      idempotencyKey: key,
      ...identity,
      evidenceFingerprint: evidence.fingerprint,
      taxonomyVersion: TAXONOMY_VERSION,
      promptVersion: PROMPT_VERSION,
      modelId: approvedModelId(),
      status,
      attemptCount: 0,
      maxAttempts: MAX_ATTEMPTS,
      ambiguous: false,
    });
  } catch (err) {
    if (err && err.code === 11000) {
      const raced = await UgcClassificationAttempt.findOne({ idempotencyKey: key }).lean();
      return { ok: true, duplicate: true, attempt: raced };
    }
    throw err;
  }
  if (status === 'insufficient_evidence') {
    const stored = await storeClassification(attempt, evidence, {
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
      explanation: 'No supplied evidence was present, so the item stays unclassified.',
      evidenceReferences: [],
      abstained: true,
      modelConfidence: null,
    }, now);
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
      status: 'pending',
      ambiguous: { $ne: true },
      attemptCount: { $lt: MAX_ATTEMPTS },
      $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $lte: now } }],
    },
    {
      $set: {
        status: 'processing',
        leaseToken: token,
        leaseOwner: options.owner || 'worker',
        leaseExpiresAt: new Date(now.getTime() + leaseMs),
        submissionStarted: false,
      },
      $inc: { attemptCount: 1 },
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
  const duplicate = await findConfig(attempt, evidence);
  if (duplicate) {
    return finishAttempt(attempt, attempt.leaseToken, { status: 'skipped', classificationId: duplicate._id, error: { code: 'duplicate_classification', message: 'This evidence was already classified.', retryable: false, submission: null } });
  }
  const context = { submitted: false, markSubmitted() { this.submitted = true; } };
  let result;
  try {
    result = await classifyEvidence(evidence, {
      provider: 'mock',
      deadlineMs: options.deadlineMs,
      classify: options.classify,
      context,
    });
  } catch (err) {
    const sanitized = sanitizeError(err);
    if (err && err.submission === 'ambiguous') {
      return finishAttempt(attempt, attempt.leaseToken, {
        status: 'failed',
        ambiguous: true,
        submissionStarted: true,
        error: { ...sanitized, code: 'ambiguous_submission', retryable: false, submission: 'ambiguous' },
      });
    }
    const retryable = attempt.attemptCount < attempt.maxAttempts && sanitized.retryable === true;
    return finishAttempt(attempt, attempt.leaseToken, {
      status: retryable ? 'pending' : 'failed',
      submissionStarted: false,
      error: sanitized,
    });
  }
  if (context.submitted) {
    await UgcClassificationAttempt.updateOne(
      { _id: attempt._id, leaseToken: attempt.leaseToken, status: 'processing' },
      { $set: { submissionStarted: true } }
    );
  }
  const validation = validateClassification(result.output, evidence);
  if (!validation.ok) {
    const retryable = attempt.attemptCount < attempt.maxAttempts;
    return finishAttempt(attempt, attempt.leaseToken, {
      status: retryable ? 'pending' : 'failed',
      error: { code: 'invalid_model_response', message: validation.errors.join(',').slice(0, 300), retryable, submission: null },
    });
  }
  const owned = await UgcClassificationAttempt.findOne({ _id: attempt._id, leaseToken: attempt.leaseToken, status: 'processing' }).lean();
  if (!owned) return failure('stale_worker', 'The classification lease is no longer current.');
  const stored = await storeClassification(attempt, evidence, result.output, options.now || new Date());
  if (stored.locked) {
    return finishAttempt(attempt, attempt.leaseToken, { status: 'skipped', error: { code: 'human_locked', message: 'A human correction is locked.', retryable: false, submission: null } });
  }
  const status = result.output.status === 'insufficient_evidence' ? 'insufficient_evidence' : 'classified';
  return finishAttempt(attempt, attempt.leaseToken, { status, classificationId: stored.classification._id, error: { code: null, message: null, retryable: false, submission: null } });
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
            status: 'failed',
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

module.exports = {
  MAX_ATTEMPTS,
  DEFAULT_LEASE_MS,
  enqueueClassification,
  claimAttempt,
  processAttempt,
  recoverExpiredLeases,
};
