'use strict';

const { withContentWrite } = require('../contentWorkGate');
const { randomUUID } = require('crypto');
const mongoose = require('mongoose');
const UgcClassificationAttempt = require('../../../models/UgcClassificationAttempt');
const UgcContentClassification = require('../../../models/UgcContentClassification');
const { sanitizeError } = require('../execution/sanitize');
const { approvedModelId, classifyEvidence } = require('./gemini');
const { sanitizeClassification, validateClassification, rejectedEnumValues } = require('./validate');
const { PROMPT_VERSION } = require('./prompt');
const { TAXONOMY_VERSION, OUTPUT_SCHEMA_VERSION, UNCLASSIFIED } = require('./taxonomy');
const { assessEvidence, evidenceFromStoredContent, prepareMediaAcquisition, prepareTranscriptAcquisition, suppliedCoverage, summarizeSupplied } = require('./evidence');
const { admitClassification } = require('./budget');
const { classificationWritesBlocked } = require('./writeGate');
const { classifyLiveWithAdmission } = require('./openai');
const { readYouTubeGenreCapabilities } = require('../policy/capabilities');
const { isExpired } = require('../policy/retention');
const { verifyRunningGrant } = require('./historicalUpgradeGrant');

const CONFIDENCE_REVIEW_THRESHOLD = 0.85;
const MAX_ATTEMPTS = 1;
const DEFAULT_LEASE_MS = 30 * 1000;

// Names only (never values from the model text): which coverage flags the model turned on that were not supplied.
function overclaimedCoverageFlags(payload, evidence) {
  const claimed = payload && payload.evidenceCoverage && typeof payload.evidenceCoverage === 'object' ? payload.evidenceCoverage : null;
  if (!claimed || !evidence) return [];
  const supplied = suppliedCoverage(evidence);
  return ['caption', 'frames', 'slides', 'transcript', 'audio'].filter((key) => claimed[key] === true && supplied[key] !== true);
}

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
    subgenre: typeof output.subgenre === 'string' ? output.subgenre.slice(0, 100) : null,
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

/**
 * Abstention that attributes the real model. Without an explicit attribution the legacy
 * mock/approved id is used, which is only correct when no live provider was involved.
 */
function abstainOutput(evidence, assessment, attribution = {}) {
  const format = evidence.dimensions && evidence.dimensions.contentFormat && evidence.dimensions.contentFormat.availability === 'present'
    ? evidence.dimensions.contentFormat.value
    : 'unknown';
  const missing = (assessment && assessment.missingEvidence) || [];
  return {
    schemaVersion: OUTPUT_SCHEMA_VERSION,
    taxonomyVersion: TAXONOMY_VERSION,
    promptVersion: PROMPT_VERSION,
    modelId: attribution.modelId || approvedModelId(),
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
    subgenre: null,
    contentSummary: null,
    contentIntent: 'unknown',
    keyTakeaways: [],
    // Coverage reports what was supplied, even when no usable classification came back.
    evidenceCoverage: {
      ...suppliedCoverage(evidence),
      note: 'Insufficient evidence for content intelligence.',
    },
  };
}

const USAGE_KEYS = ['inputTokens', 'cachedInputTokens', 'cacheWrite30mTokens', 'cacheWrite12hTokens', 'outputTokens', 'usageDerivedCostUsd'];

function usageFields(usage) {
  const out = {};
  for (const key of USAGE_KEYS) out[key] = usage && usage[key] != null ? usage[key] : null;
  return out;
}

/**
 * confirmed_usage: provider-reported token usage priced at verified rates (not an invoice).
 * unknown: a paid submission occurred but the provider reported no usage; exposure stays unresolved.
 * none: nothing was submitted to a paid provider.
 */
function chargeFor(provider, submitted, usage) {
  if (provider !== 'openai' || submitted !== true) return { state: 'none', usd: 0 };
  if (usage && usage.usageDerivedCostUsd != null) return { state: 'confirmed_usage', usd: usage.usageDerivedCostUsd };
  return { state: 'unknown', usd: null };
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

function humanProtectedClassification(row) {
  if (!row) return false;
  if (row.locked === true) return true;
  return row.reviewStatus === 'approved' || row.reviewStatus === 'corrected';
}

/**
 * A person reviewed or corrected this row. A system lock (set after an automated upgrade) is not a review.
 * No grant, flag, or prior upgrade can ever supersede a human-reviewed classification.
 */
function humanReviewedClassification(row) {
  if (!row) return false;
  if (row.reviewStatus === 'approved' || row.reviewStatus === 'corrected' || row.reviewStatus === 'insufficient') return true;
  return (Array.isArray(row.corrections) ? row.corrections : []).some(
    (entry) => entry && !String(entry.reviewerId || '').startsWith('system:')
  );
}

/**
 * Decide whether an upgrade run may supersede the active row. A system-locked or already-upgraded row
 * can be superseded only by a verified, running, single-use grant bound to this content and this exact row.
 */
async function upgradeGate(row, options, contentId) {
  if (!row) return { ok: true };
  if (humanReviewedClassification(row)) return { ok: false, code: 'human_locked' };
  const systemLockedOrUpgraded = row.locked === true || (row.evidenceMode && row.evidenceMode !== 'metadata_only');
  if (!systemLockedOrUpgraded) return { ok: true };
  const verified = await verifyRunningGrant({ ...options, contentId }, row);
  if (verified.ok) return { ok: true, grant: verified.grant };
  return {
    ok: false,
    code: row.evidenceMode && row.evidenceMode !== 'metadata_only' ? 'multimedia_upgrade_already_applied' : 'human_locked',
  };
}

async function storeClassification(attempt, evidence, output, now, options = {}) {
  const active = await UgcContentClassification.findOne({ contentId: attempt.contentId, active: true });
  let supersedeGrant = null;
  if (active && options.multimediaUpgrade !== true) {
    return { locked: Boolean(active.locked), duplicate: true, classification: active.toObject ? active.toObject() : active };
  }
  if (active && options.multimediaUpgrade === true) {
    const activeRow = active.toObject ? active.toObject() : active;
    const gate = await upgradeGate(activeRow, options, attempt.contentId);
    if (!gate.ok) {
      return {
        locked: gate.code === 'human_locked' ? true : Boolean(active.locked),
        duplicate: true,
        code: gate.code,
        classification: activeRow,
      };
    }
    supersedeGrant = gate.grant || null;
    if (supersedeGrant && (Number(active.version) || 1) + 1 !== supersedeGrant.targetVersion) {
      return { locked: Boolean(active.locked), duplicate: true, code: 'upgrade_target_version_mismatch', classification: activeRow };
    }
  }
  const created = await withContentWrite(attempt.contentId, async (session) => {
    const [row] = await UgcContentClassification.create([{
      contentId: attempt.contentId,
      platform: attempt.platform,
      platformContentId: attempt.platformContentId,
      version: active ? (Number(active.version) || 1) + 1 : 1,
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
      provider: options.attribution ? options.attribution.provider || null : null,
      modelCalled: options.attribution && options.attribution.modelCalled != null ? options.attribution.modelCalled : null,
      failureReason: options.attribution ? options.attribution.failureReason || null : null,
      evidenceSupplied: summarizeSupplied(evidence),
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
      corrections: options.multimediaUpgrade === true
        ? [{
          action: 'multimedia_upgrade',
          reviewerId: 'system:historical-multimedia-upgrade',
          at: now,
          note: (options.upgradeReason || 'Owner-approved historical multimedia upgrade').slice(0, 300),
        }]
        : [],
      provenance: supersedeGrant
        ? [{
          action: 'granted_historical_upgrade',
          at: now,
          actor: 'system:historical-multimedia-upgrade',
          grantCode: supersedeGrant.code,
          supersedes: { classificationId: String(active._id), version: Number(active.version) || 1 },
          note: 'Promoted only after schema validation and persistence; the superseded version is preserved, not unlocked or deleted.',
        }]
        : [],
      sourceAttemptId: attempt._id,
    }], { session });
    return row;
  }, { allowArchived: true });
  if (!created) return { duplicate: true, code: 'account_unavailable', classification: null };
  // The candidate is persisted (inactive) before anything authoritative changes.
  const persisted = await UgcContentClassification.findById(created._id).select('_id active').lean();
  if (!persisted) throw Object.assign(new Error('Classification candidate was not persisted.'), { code: 'candidate_not_persisted' });
  if (active) {
    const demoted = await UgcContentClassification.updateOne({ _id: active._id, active: true }, { $set: { active: false } });
    if (demoted.modifiedCount !== 1) {
      return {
        locked: Boolean(active.locked),
        duplicate: true,
        code: 'upgrade_prior_changed',
        classification: active.toObject ? active.toObject() : active,
        candidateId: created._id,
      };
    }
  }
  let activated = null;
  try {
    activated = await UgcContentClassification.findOneAndUpdate(
      { _id: created._id, active: false },
      {
        $set: {
          active: true,
          // Permanent protection against a second inference after a successful multimedia upgrade.
          locked: options.multimediaUpgrade === true && options.lockAfterUpgrade !== false,
        },
      },
      { new: true }
    ).lean();
  } catch {
    activated = null;
  }
  if (!activated && active) {
    // Promotion failed: the previously authoritative row is restored untouched.
    await UgcContentClassification.updateOne({ _id: active._id, active: false }, { $set: { active: true } });
    return {
      locked: Boolean(active.locked),
      duplicate: true,
      code: 'upgrade_promotion_failed',
      classification: active.toObject ? active.toObject() : active,
      candidateId: created._id,
    };
  }
  return {
    classification: activated,
    upgraded: Boolean(active),
    previousClassificationId: active ? active._id : null,
  };
}

async function reopenAttemptForMultimediaUpgrade(identity, evidence, existingAttempt, options = {}) {
  const now = options.now || new Date();
  const grant = options.upgradeGrant || null;
  const { attemptHistory: priorHistory, ...snapshotSource } = existingAttempt;
  const snapshot = {
    ...snapshotSource,
    snapshotAt: now.toISOString(),
    snapshotReason: grant ? `before granted upgrade ${grant.code}` : 'before multimedia upgrade',
  };
  const upgrade = {
    grantCode: grant ? grant.code : null,
    targetVersion: grant ? grant.targetVersion : null,
    priorUpgrade: existingAttempt.upgrade || null,
    reason: options.upgradeReason || 'Owner-approved historical multimedia upgrade',
    authorizationCode: options.authorizationCode || 'ugc-production-multimedia-1',
    priorStatus: existingAttempt.status,
    priorClassificationId: existingAttempt.classificationId || null,
    priorEvidenceFingerprint: existingAttempt.evidenceFingerprint,
    priorPromptVersion: existingAttempt.promptVersion,
    priorModelId: existingAttempt.modelId,
    approvedContentId: String(identity.contentId),
    at: now.toISOString(),
  };
  const updated = await UgcClassificationAttempt.findOneAndUpdate(
    { _id: existingAttempt._id, contentId: identity.contentId, status: existingAttempt.status, attemptCount: existingAttempt.attemptCount },
    {
      $push: { attemptHistory: snapshot },
      $set: {
        evidenceFingerprint: evidence.fingerprint,
        taxonomyVersion: TAXONOMY_VERSION,
        promptVersion: PROMPT_VERSION,
        modelId: options.modelId || approvedModelId(),
        status: 'pending',
        attemptCount: 0,
        maxAttempts: MAX_ATTEMPTS,
        ambiguous: false,
        leaseToken: null,
        leaseOwner: null,
        leaseExpiresAt: null,
        submissionStarted: false,
        error: { code: null, message: null, retryable: false, submission: null },
        invalidResponseSummary: null,
        provider: null,
        modelCalled: null,
        failureReason: null,
        usageState: null,
        chargeState: null,
        providerResponse: null,
        evidenceSupplied: null,
        usage: {
          inputTokens: null,
          cachedInputTokens: null,
          cacheWrite30mTokens: null,
          cacheWrite12hTokens: null,
          outputTokens: null,
          usageDerivedCostUsd: null,
        },
        upgrade,
      },
    },
    { new: true }
  ).lean();
  if (!updated) return { ok: false, code: 'attempt_changed', duplicate: true, attempt: existingAttempt };
  return { ok: true, attempt: updated, upgraded: true, priorAttemptPreserved: upgrade };
}

async function youtubeEvidenceAllowed(contentId, env, now = new Date()) {
  if (!(await readYouTubeGenreCapabilities(env, now)).classification) return false;
  const UgcContent = require('../../../models/UgcContent');
  const row = await UgcContent.findOne({ _id: contentId, platform: 'youtube' }).select('lastObservedAt').lean();
  return Boolean(row && row.lastObservedAt && !isExpired(row.lastObservedAt, now, 'metadata'));
}

async function enqueueClassification(content, evidence, options = {}) {
  if (classificationWritesBlocked(process.env, options)) {
    return failure('persistent_validation_database', 'Classifications are not written to the validation database.');
  }
  const identity = contentIdentity(content);
  if (!identity) return failure('invalid_content', 'A canonical content identity is required.');
  if (identity.platform === 'youtube' && !(await youtubeEvidenceAllowed(identity.contentId, options.env, options.now))) {
    return failure('youtube_categorization_unavailable', 'YouTube categorization requires recorded approval and current metadata.');
  }
  const { contentHasEligibleAccount } = require('../contentWorkGate');
  if (!(await contentHasEligibleAccount(identity.contentId))) return failure('account_unavailable', 'No active account remains associated with this content.');
  if (!evidence || evidence.fingerprint == null) return failure('invalid_evidence', 'Evidence is required.');
  const key = idempotencyKey(identity);
  const stored = await findStored(identity.contentId);
  const existingAttempt = await UgcClassificationAttempt.findOne({ contentId: identity.contentId }).lean();
  if (options.multimediaUpgrade === true) {
    const gate = await upgradeGate(stored, options, identity.contentId);
    if (!gate.ok) {
      return {
        ok: false,
        code: gate.code,
        duplicate: true,
        classification: stored,
        attempt: existingAttempt,
      };
    }
    if (existingAttempt && existingAttempt.upgrade && existingAttempt.upgrade.at) {
      // A recorded upgrade is permanent unless this exact running grant, not the one that made it, applies.
      const alreadyThisGrant = gate.grant && existingAttempt.upgrade.grantCode === gate.grant.code;
      if (alreadyThisGrant && existingAttempt.status === 'pending' && existingAttempt.submissionStarted !== true) {
        // An earlier run of this same grant reopened the attempt but stopped before any submission: reuse it.
        const reused = await UgcClassificationAttempt.findOneAndUpdate(
          { _id: existingAttempt._id, status: 'pending', submissionStarted: { $ne: true } },
          { $set: { evidenceFingerprint: evidence.fingerprint } },
          { new: true }
        ).lean();
        if (reused) return { ok: true, attempt: reused, upgraded: true, reused: true };
      }
      if (!gate.grant || alreadyThisGrant) {
        return {
          ok: false,
          code: 'multimedia_upgrade_already_recorded',
          duplicate: true,
          classification: stored,
          attempt: existingAttempt,
        };
      }
    }
    if (existingAttempt) {
      return reopenAttemptForMultimediaUpgrade(identity, evidence, existingAttempt, { ...options, upgradeGrant: gate.grant || null });
    }
  } else if (options.historicalQueue === true && existingAttempt && !stored) {
    const reusable = ['awaiting_evidence', 'budget_blocked', 'pending'].includes(existingAttempt.status)
      && existingAttempt.submissionStarted !== true
      && existingAttempt.ambiguous !== true;
    if (reusable) {
      const updated = await UgcClassificationAttempt.findOneAndUpdate(
        { _id: existingAttempt._id, submissionStarted: { $ne: true }, status: existingAttempt.status },
        { $set: { evidenceFingerprint: evidence.fingerprint, status: 'awaiting_evidence', failureReason: 'historical_video_queue' } },
        { new: true }
      ).lean();
      if (updated) return { ok: true, attempt: updated, reused: true };
    }
    return { ok: true, duplicate: true, attempt: existingAttempt };
  } else {
    if (stored) {
      return { ok: true, duplicate: true, classification: stored, attempt: existingAttempt };
    }
    if (existingAttempt) return { ok: true, duplicate: true, attempt: existingAttempt };
  }
  const now = options.now || new Date();
  let status = 'pending';
  if (presentCount(evidence) === 0) status = options.waitForEvidence ? 'awaiting_evidence' : 'insufficient_evidence';
  let attempt;
  try {
    attempt = await withContentWrite(identity.contentId, async (session) => {
      const [row] = await UgcClassificationAttempt.create([{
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
        ...(identity.platform === 'youtube' ? { queueSource: options.queueSource || 'new_post' } : {}),
      }], { session });
      return row;
    });
    if (!attempt) return failure('account_unavailable', 'No active account remains associated with this content.');
  } catch (err) {
    if (err && err.code === 11000) {
      const raced = await UgcClassificationAttempt.findOne({ contentId: identity.contentId }).lean();
      if (options.multimediaUpgrade === true && raced) {
        return reopenAttemptForMultimediaUpgrade(identity, evidence, raced, options);
      }
      return { ok: true, duplicate: true, attempt: raced };
    }
    throw err;
  }
  if (status === 'insufficient_evidence') {
    const assessment = assessEvidence(evidence);
    const storedRow = await storeClassification(
      attempt,
      evidence,
      abstainOutput(evidence, assessment, { modelId: attempt.modelId }),
      now,
      { ...options, attribution: { provider: 'none', modelCalled: false, failureReason: assessment.reason } }
    );
    if (!storedRow.classification) return failure('account_unavailable', 'The post is no longer eligible.');
    await UgcClassificationAttempt.updateOne({ _id: attempt._id }, { $set: { classificationId: storedRow.classification._id } });
    attempt = await UgcClassificationAttempt.findById(attempt._id).lean();
    return { ok: true, attempt, classification: storedRow.classification };
  }
  return { ok: true, attempt: attempt.toObject ? attempt.toObject() : attempt };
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
      failureReason: { $ne: 'historical_video_queue' },
      // An attempt reopened by an upgrade grant is only ever processed by that grant's own run.
      'upgrade.grantCode': { $in: [null] },
      ...(options.platform ? { platform: options.platform } : {}),
      $and: [
        { $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $lte: now } }] },
        { $or: [{ queueNextAt: null }, { queueNextAt: { $lte: now } }] },
      ],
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

/**
 * The provider answered with a rejection that proves nothing was processed (rate limit, quota, brief outage). The
 * attempt goes back to its queue with a retry time. It is not an ambiguous submission, it does not use up one of the
 * post's attempts, and the classification slot is not burned.
 */
async function deferRejectedAttempt(attempt, err, now) {
  const retryAfterMs = Math.max(1000, Number(err.retryAfterMs) || 60000);
  const rateLimitedCount = Number(attempt.rateLimitedCount) || 0;
  // Repeated rejections wait longer each time, up to the largest wait the provider asked for or six hours.
  const delay = Math.min(6 * 60 * 60 * 1000, retryAfterMs * Math.pow(2, Math.min(rateLimitedCount, 4)));
  const queued = attempt.failureReason === 'historical_video_queue';
  const updated = await UgcClassificationAttempt.findOneAndUpdate(
    { _id: attempt._id, leaseToken: attempt.leaseToken, status: 'processing' },
    {
      $set: {
        status: queued ? 'awaiting_evidence' : 'pending',
        leaseToken: null,
        leaseExpiresAt: null,
        leaseOwner: null,
        submissionStarted: false,
        ambiguous: false,
        queueNextAt: new Date(now.getTime() + delay),
        queueLastCode: String(err.code).slice(0, 80),
        queueLastAt: now,
        error: { code: err.code, message: String(err.message || '').slice(0, 300), retryable: true, submission: 'rejected' },
      },
      $inc: { attemptCount: -1, rateLimitedCount: 1 },
    },
    { new: true }
  ).lean();
  return {
    ok: false,
    code: err.code,
    rateLimited: true,
    retryable: true,
    retryAfterMs: delay,
    submitted: false,
    modelCalled: false,
    attempt: updated,
  };
}

async function processAttempt(attempt, evidence, options = {}) {
  if (!attempt || attempt.status !== 'processing') return failure('not_processing', 'Only a claimed attempt can be processed.');
  if (attempt.platform === 'youtube') {
    if (!(await youtubeEvidenceAllowed(attempt.contentId, options.env, options.now))) {
      const retryAt = new Date((options.now || new Date()).getTime() + 3600000);
      await restoreClaim(attempt, 'pending', 'youtube_categorization_unavailable', null, retryAt);
      return failure('youtube_categorization_unavailable', 'YouTube categorization requires recorded approval and current metadata.');
    }
    // Rebuild the evidence from the current stored metadata at the submission boundary.
    evidence = await loadStoredEvidence(attempt);
    options = { ...options, images: undefined, multimediaUpgrade: false };
    if (!evidence) return failure('evidence_missing', 'YouTube metadata is unavailable.');
  }
  const { contentHasEligibleAccount } = require('../contentWorkGate');
  if (!(await contentHasEligibleAccount(attempt.contentId))) {
    if (attempt.submissionStarted === true || attempt.ambiguous === true) {
      return failure('account_deletion_waiting_for_provider', 'A submitted classification must be reconciled before account deletion can finish.');
    }
    return finishAttempt(attempt, attempt.leaseToken, {
      status: 'skipped',
      error: { code: 'account_unavailable', message: 'No active account remains associated with this content.', retryable: false, submission: null },
      provider: 'none',
      modelCalled: false,
      chargeState: 'none',
    });
  }
  const locked = await UgcContentClassification.findOne({ contentId: attempt.contentId, active: true, locked: true }).lean();
  if (locked && options.multimediaUpgrade !== true) {
    return finishAttempt(attempt, attempt.leaseToken, { status: 'skipped', error: { code: 'human_locked', message: 'A human correction is locked.', retryable: false, submission: null } });
  }
  if (locked && options.multimediaUpgrade === true) {
    const gate = await upgradeGate(locked, options, attempt.contentId);
    if (!gate.ok) {
      return finishAttempt(attempt, attempt.leaseToken, { status: 'skipped', error: { code: gate.code, message: 'A protected classification is locked.', retryable: false, submission: null } });
    }
  }
  const duplicate = await findStored(attempt.contentId);
  if (duplicate && options.multimediaUpgrade !== true) {
    return finishAttempt(attempt, attempt.leaseToken, { status: duplicate.locked ? 'skipped' : 'classified', classificationId: duplicate._id, error: { code: 'duplicate_classification', message: 'This content already has a stored classification.', retryable: false, submission: null } });
  }
  if (duplicate && options.multimediaUpgrade === true) {
    const gate = await upgradeGate(duplicate, options, attempt.contentId);
    if (!gate.ok) {
      return finishAttempt(attempt, attempt.leaseToken, {
        status: 'skipped',
        classificationId: duplicate._id,
        error: {
          code: gate.code,
          message: gate.code === 'human_locked' ? 'A human correction is locked.' : 'Multimedia upgrade already applied.',
          retryable: false,
          submission: null,
        },
      });
    }
  }
  const media = prepareMediaAcquisition();
  const transcript = prepareTranscriptAcquisition();
  if (media.available || transcript.available || media.downloads || transcript.downloads) {
    return failure('media_acquisition_disabled', 'Media and transcript acquisition stay disabled.');
  }
  const assessment = assessEvidence(evidence);
  if (!assessment.sufficient) {
    const output = abstainOutput(evidence, assessment, { modelId: attempt.modelId });
    const validation = validateClassification(output, evidence);
    if (!validation.ok) {
      return finishAttempt(attempt, attempt.leaseToken, {
        status: 'failed',
        error: { code: 'invalid_model_response', message: validation.errors.join(',').slice(0, 300), retryable: false, submission: null },
      });
    }
    const owned = await UgcClassificationAttempt.findOne({ _id: attempt._id, leaseToken: attempt.leaseToken, status: 'processing' }).lean();
    if (!owned) return failure('stale_worker', 'The classification lease is no longer current.');
    if (options.upgradeGrantCode) {
      // A granted upgrade never promotes an abstention over the existing authoritative classification.
      const failedUpgrade = await finishAttempt(attempt, attempt.leaseToken, {
        status: 'review_required',
        error: { code: 'insufficient_evidence', message: 'The upgrade evidence was insufficient; the existing classification is preserved.', retryable: false, submission: null },
        provider: 'none',
        modelCalled: false,
        chargeState: 'none',
        failureReason: assessment.reason,
        evidenceSupplied: summarizeSupplied(evidence),
      });
      return { ...failedUpgrade, modelCalled: false, submitted: false, promoted: false };
    }
    const stored = await storeClassification(attempt, evidence, output, options.now || new Date(), {
      ...options,
      attribution: { provider: 'none', modelCalled: false, failureReason: assessment.reason },
    });
    if (stored.duplicate === true) {
      return finishAttempt(attempt, attempt.leaseToken, {
        status: 'skipped',
        error: { code: stored.code || (stored.locked ? 'human_locked' : 'duplicate_classification'), message: 'Classification could not be stored.', retryable: false, submission: null },
      });
    }
    const finished = await finishAttempt(attempt, attempt.leaseToken, {
      status: 'review_required',
      classificationId: stored.classification._id,
      error: { code: null, message: null, retryable: false, submission: null },
      provider: 'none',
      modelCalled: false,
      chargeState: 'none',
      failureReason: assessment.reason,
      evidenceSupplied: summarizeSupplied(evidence),
    });
    return { ...finished, modelCalled: false, submitted: false };
  }
  if (options.provider === 'openai' && typeof options.classify !== 'function' && options.financialAuthority !== true) {
    // Refused before the attempt is marked as submitted: nothing was sent, so the attempt keeps its place in the queue.
    return failure('financial_authority_required', 'A reserved financial authority is required before any paid classification request.');
  }
  const marked = await withContentWrite(attempt.contentId, (session) => UgcClassificationAttempt.updateOne(
    { _id: attempt._id, leaseToken: attempt.leaseToken, status: 'processing', submissionStarted: { $ne: true } },
    { $set: { submissionStarted: true }, $inc: { attemptCount: 1 } },
    { session },
  ));
  if (!marked) {
    return finishAttempt(attempt, attempt.leaseToken, {
      status: 'skipped',
      error: { code: 'account_unavailable', message: 'No active account remains associated with this content.', retryable: false, submission: null },
    });
  }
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
        financialAuthority: options.financialAuthority === true,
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
    if (provider === 'openai' && err && err.submission === 'rejected' && err.retryable === true) {
      return deferRejectedAttempt(attempt, err, options.now || new Date());
    }
    const sanitized = sanitizeError(err);
    const submitted = context.submitted === true;
    const charge = chargeFor(provider, submitted, err && err.usage);
    const finished = await finishAttempt(attempt, attempt.leaseToken, {
      status: 'submission_unknown',
      ambiguous: true,
      submissionStarted: true,
      error: { ...sanitized, code: 'ambiguous_submission', retryable: false, submission: 'ambiguous' },
      provider,
      modelCalled: provider === 'openai' ? submitted : false,
      failureReason: String((err && err.code) || 'submission_failed').slice(0, 80),
      chargeState: charge.state,
      providerResponse: err && err.responseMeta ? err.responseMeta : null,
      evidenceSupplied: summarizeSupplied(evidence),
      ...(err && err.usage ? { usage: usageFields(err.usage), usageState: 'reported' } : { usageState: submitted ? 'unreported' : 'not_submitted' }),
    });
    return { ...finished, submitted, modelCalled: provider === 'openai' ? submitted : false, usage: (err && err.usage) || null, chargeState: charge.state };
  }
  const submitted = context.submitted === true;
  if (submitted) {
    await UgcClassificationAttempt.updateOne(
      { _id: attempt._id, leaseToken: attempt.leaseToken, status: 'processing' },
      { $set: { submissionStarted: true } }
    );
  }
  const live = provider === 'openai';
  const resultProvider = result.provider || provider;
  const charge = chargeFor(provider, submitted, result.usage);
  const accounting = {
    provider: resultProvider,
    modelCalled: live ? submitted : false,
    chargeState: charge.state,
    usageState: live ? (result.usage ? 'reported' : (submitted ? 'unreported' : 'not_submitted')) : 'not_applicable',
    ...(result.usage ? { usage: usageFields(result.usage) } : {}),
    providerResponse: result.responseMeta ? { ...result.responseMeta, outputState: result.outputState || null } : null,
    evidenceSupplied: summarizeSupplied(evidence),
  };
  // Record provider usage before response validation so invalid output never hides a paid request.
  try {
    await UgcClassificationAttempt.updateOne(
      { _id: attempt._id, leaseToken: attempt.leaseToken, status: 'processing' },
      { $set: accounting }
    );
  } catch { /* the final patch carries the same accounting */ }
  const attribution = {
    provider: resultProvider,
    modelCalled: accounting.modelCalled,
    failureReason: null,
  };
  const attributedModelId = result.modelId || attempt.modelId;
  // The system, not the model, owns attribution. The model's echoed id is never trusted.
  const sanitized = sanitizeClassification(result.output);
  if (sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized)) sanitized.modelId = attributedModelId;
  const validation = validateClassification(sanitized, evidence);
  if (!validation.ok) {
    const reason = (result.outputState && result.outputState !== 'ok' ? result.outputState : validation.errors[0] || 'invalid_model_response').slice(0, 80);
    // The payload may be null (unparseable) or a non-object; summaries must never throw after a paid response.
    const payload = sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized) ? sanitized : {};
    const output = abstainOutput(evidence, { reason: 'invalid_model_response', missingEvidence: [] }, { modelId: attributedModelId });
    output.explanation = 'The model output did not match the classification schema. It was not requested again.';
    // A granted upgrade records the failure on the attempt and grant only; the authoritative row stays as it was.
    const stored = options.upgradeGrantCode
      ? { classification: null }
      : await storeClassification(attempt, evidence, output, options.now || new Date(), {
        ...options,
        attribution: { ...attribution, failureReason: reason },
      });
    const finished = await finishAttempt(attempt, attempt.leaseToken, {
      status: 'review_required',
      ...(options.upgradeGrantCode ? {} : { classificationId: stored.classification ? stored.classification._id : null }),
      error: {
        code: 'invalid_model_response',
        message: validation.errors.join(',').slice(0, 300),
        retryable: false,
        submission: null,
      },
      ...accounting,
      failureReason: reason,
      invalidResponseSummary: {
        validationErrors: validation.errors.slice(0, 12),
        outputState: result.outputState || null,
        keys: payload ? Object.keys(payload).slice(0, 40) : [],
        rejectedValues: rejectedEnumValues(payload, evidence),
        overclaimedCoverage: overclaimedCoverageFlags(payload, evidence),
        missingEvidenceType: payload.missingEvidence == null ? 'absent' : Array.isArray(payload.missingEvidence) ? 'array' : typeof payload.missingEvidence,
        blankMissingEvidenceRemoved: Array.isArray(result.output && result.output.missingEvidence)
          && Array.isArray(payload.missingEvidence)
          && result.output.missingEvidence.length !== payload.missingEvidence.length,
      },
    });
    return {
      ...finished,
      submitted,
      modelCalled: accounting.modelCalled,
      usage: result.usage || null,
      chargeState: charge.state,
      invalidResponse: true,
      promoted: false,
    };
  }
  result.output = sanitized;
  // Coverage describes what was supplied; the model can neither add to nor subtract from it.
  const modelCoverageNote = result.output.evidenceCoverage && typeof result.output.evidenceCoverage.note === 'string'
    ? result.output.evidenceCoverage.note
    : null;
  result.output.evidenceCoverage = { ...suppliedCoverage(evidence), note: modelCoverageNote };
  if (typeof result.output.modelConfidence === 'number' && result.output.modelConfidence < CONFIDENCE_REVIEW_THRESHOLD) {
    result.output.reviewRequired = true;
  }
  const owned = await UgcClassificationAttempt.findOne({ _id: attempt._id, leaseToken: attempt.leaseToken, status: 'processing' }).lean();
  if (!owned) return failure('stale_worker', 'The classification lease is no longer current.');
  const stored = await storeClassification(attempt, evidence, result.output, options.now || new Date(), { ...options, attribution });
  if (stored.duplicate === true) {
    const finished = await finishAttempt(attempt, attempt.leaseToken, {
      status: 'skipped',
      error: { code: stored.code || (stored.locked ? 'human_locked' : 'duplicate_classification'), message: 'Classification could not be stored.', retryable: false, submission: null },
      ...accounting,
    });
    return { ...finished, submitted, modelCalled: accounting.modelCalled, usage: result.usage || null, chargeState: charge.state };
  }
  const status = result.output.reviewRequired === true || result.output.status === 'insufficient_evidence' ? 'review_required' : 'classified';
  const finished = await finishAttempt(attempt, attempt.leaseToken, {
    status,
    classificationId: stored.classification._id,
    error: { code: null, message: null, retryable: false, submission: null },
    ...accounting,
  });
  return {
    ...finished,
    submitted,
    modelCalled: accounting.modelCalled,
    usage: result.usage || null,
    chargeState: charge.state,
    upgraded: stored.upgraded === true,
    promoted: stored.upgraded === true,
    classificationVersion: stored.classification ? stored.classification.version : null,
    classificationRowId: stored.classification ? stored.classification._id : null,
    previousClassificationId: stored.previousClassificationId || null,
  };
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
  // A legacy budget_blocked row is waiting like any other queued post.
  if (attempt && attempt.status === 'budget_blocked') return 'queued';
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

const VISUAL_TYPES = new Set(['reel', 'video', 'carousel', 'image']);

async function restoreClaim(attempt, status, code, message, queueNextAt) {
  const patch = { status, leaseToken: null, leaseExpiresAt: null, leaseOwner: null };
  if (queueNextAt) patch.queueNextAt = queueNextAt;
  if (code) patch.error = { code, message: message || code, retryable: false, submission: null };
  return UgcClassificationAttempt.findOneAndUpdate(
    { _id: attempt._id, leaseToken: attempt.leaseToken, status: 'processing', submissionStarted: { $ne: true } },
    { $set: patch },
    { new: true }
  ).lean();
}

/** Settlement for a caption or text classification: no transcription, one classification request. */
function governedSettlement(result, ceilingUsd) {
  const submitted = Boolean(result && (result.submitted === true || result.modelCalled === true));
  const usage = result && result.usage ? result.usage : null;
  const confirmed = submitted && usage && usage.usageDerivedCostUsd != null;
  const state = !submitted ? 'none' : (confirmed ? 'confirmed_usage' : 'unknown');
  const confirmedUsd = confirmed ? Number(usage.usageDerivedCostUsd) : 0;
  const unresolved = state === 'unknown' ? Number(ceilingUsd) || 0 : 0;
  return {
    transcription: { model: null, submitted: false, state: 'none', usd: 0, transcriptState: null, providerUsage: null },
    classification: {
      model: 'gpt-6-luna',
      submitted,
      state,
      usd: confirmed ? confirmedUsd : null,
      usage,
      exposureUpperBoundUsd: state === 'unknown' ? unresolved : null,
    },
    confirmedUsd: Number(confirmedUsd.toFixed(8)),
    estimatedUsd: 0,
    unresolvedExposureUsd: Number(unresolved.toFixed(8)),
    spentUsd: Number(confirmedUsd.toFixed(8)),
  };
}

/**
 * The automatic path that sends a stored-content (caption) classification to the provider. Every attempt takes a
 * record-only reservation, so the ledger shows the estimate and then the confirmed, estimated and unresolved
 * amounts. Nothing here is capped or approved. The pass stops early only when the provider asks it to slow down.
 */
async function runGovernedOpenAiPass({ options, env, now, limit, admission }) {
  const ledger = require('./spendLedger');
  const base = { ok: true, provider: 'openai', admission, authority: 'unrestricted' };
  const worstCaseUsd = ledger.defaultEstimateUsd();
  const results = [];
  let providerCalls = 0;
  let stopped = null;
  for (let index = 0; index < limit; index += 1) {
    const attempt = await claimAttempt({ owner: options.owner || 'classification-pass', now, leaseMs: options.leaseMs, platform: options.platform || 'instagram' });
    if (!attempt) break;
    const { contentHasEligibleAccount } = require('../contentWorkGate');
    if (!(await contentHasEligibleAccount(attempt.contentId))) {
      results.push(await processAttempt(attempt, null, { ...options, now, provider: 'openai', admission }));
      continue;
    }
    let evidence = null;
    let contentType = null;
    if (options.evidenceFor) {
      evidence = await options.evidenceFor(attempt);
    } else {
      const UgcContent = require('../../../models/UgcContent');
      const content = await UgcContent.findById(attempt.contentId).lean();
      contentType = content ? content.contentType : null;
      const built = content ? evidenceFromStoredContent(content) : { ok: false };
      evidence = built.ok ? built.evidence : null;
    }
    if (!evidence) {
      results.push(await finishAttempt(attempt, attempt.leaseToken, {
        status: 'failed',
        error: { code: 'evidence_missing', message: 'Stored evidence could not be prepared.', retryable: false, submission: null },
      }));
      continue;
    }
    if (attempt.platform === 'instagram' && contentType && VISUAL_TYPES.has(contentType)) {
      // Visual content is classified only from its media. A caption-only request would use up its one classification.
      results.push(await restoreClaim(attempt, 'awaiting_evidence', 'awaiting_multimedia_evidence', 'Waiting for media evidence. No caption-only request was sent.'));
      continue;
    }
    if (!assessEvidence(evidence).sufficient) {
      // Abstention involves no provider, so nothing is recorded in the ledger.
      results.push(await processAttempt(attempt, evidence, { ...options, now, provider: 'openai', admission }));
      continue;
    }
    const reservation = await ledger.reserveSpend({
      now,
      contentId: attempt.contentId,
      platformContentId: attempt.platformContentId,
      note: 'Recorded before an automatic stored-content classification request.',
    });
    if (!reservation.ok) {
      // Another worker holds this item. Put it back and try the next one on the following pass.
      results.push(await restoreClaim(attempt, 'pending', null, 'Another worker is processing this item.'));
      stopped = reservation.code;
      break;
    }
    await ledger.markPaidRisk({ reservationToken: reservation.reservationToken });
    let result;
    try {
      result = await processAttempt(attempt, evidence, { ...options, now, provider: 'openai', admission, financialAuthority: true });
    } catch (error) {
      // The outcome is unknown, so the worst-case estimate stays recorded as unresolved.
      await ledger.settleSpend({ reservationToken: reservation.reservationToken, spentUsd: 0, settlement: null, ambiguous: true, note: 'Retained after an exception during a paid classification path.' });
      throw error;
    }
    const stored = await UgcClassificationAttempt.findById(attempt._id).select('submissionStarted').lean();
    const provenUnpaid = result && result.submitted === false && result.modelCalled !== true;
    const paid = result && (result.submitted === true || result.modelCalled === true);
    if (paid) {
      providerCalls += 1;
      const settlement = governedSettlement(result, worstCaseUsd);
      await ledger.settleSpend({ reservationToken: reservation.reservationToken, spentUsd: settlement.spentUsd, settlement, note: 'Settled after an automatic stored-content classification request.' });
    } else if (provenUnpaid || (stored && stored.submissionStarted !== true && result && result.ok === false)) {
      await ledger.releaseSpend({ reservationToken: reservation.reservationToken, note: 'Released: no provider request was started.', reason: (result && result.code) || 'not_submitted', provenUnpaid: true });
    } else {
      // Submission state cannot be proven either way: the estimate stays recorded as unresolved.
      await ledger.settleSpend({ reservationToken: reservation.reservationToken, spentUsd: 0, settlement: null, ambiguous: true, note: 'Retained because it could not be proven that no provider request began.' });
    }
    results.push(result);
    if (result && (result.code === 'rate_limited' || result.rateLimited === true)) {
      stopped = 'rate_limited';
      break;
    }
  }
  return {
    ...base,
    liveSubmission: providerCalls > 0 ? 'enabled' : 'disabled',
    providerCalls,
    processed: results.length,
    results,
    ...(stopped ? { code: stopped } : {}),
  };
}

async function runClassificationPass(options = {}) {
  if (classificationWritesBlocked(options.env || process.env, options)) {
    return failure('persistent_validation_database', 'Classifications are not written to the validation database.');
  }
  const limit = Math.min(4, Math.max(1, Number.isInteger(options.limit) ? options.limit : 2));
  const now = options.now || new Date();
  if (options.platform === 'youtube' && !(await readYouTubeGenreCapabilities(options.env, now)).classification) {
    return { ok: true, providerCalls: 0, processed: 0, code: 'youtube_categorization_unavailable' };
  }
  await recoverExpiredLeases({ now });
  const admission = admitClassification({ blocked: options.budgetBlocked === true }, options.env || process.env);
  const requested = options.provider || (admission.admitted ? 'openai' : (options.platform === 'youtube' ? 'unavailable' : 'mock'));
  if (requested !== 'mock' && requested !== 'openai') {
    // An unknown provider sends nothing. Queued attempts stay as they are and wait.
    return { ok: true, liveSubmission: 'disabled', providerCalls: 0, processed: 0, results: [], code: 'provider_unavailable', admission };
  }
  if (requested === 'openai' && admission.admitted !== true) {
    // The key is missing, the emergency pause is on or a conflicting provider mode is set. Attempts keep their place
    // in the queue instead of being marked blocked, so they resume as soon as the cause is cleared.
    return { ok: true, liveSubmission: 'disabled', providerCalls: 0, processed: 0, results: [], code: 'provider_unavailable', admission };
  }
  const provider = requested;
  if (provider === 'openai') {
    // Every automatic paid request, caption-only included, takes a record-only ledger reservation.
    return runGovernedOpenAiPass({ options, env: options.env || process.env, now, limit, admission });
  }
  let claimed = 0;
  let providerCalls = 0;
  const results = [];
  async function worker() {
    for (;;) {
      if (claimed >= limit) return;
      claimed += 1;
      const attempt = await claimAttempt({ owner: options.owner || 'classification-pass', now, leaseMs: options.leaseMs, platform: options.platform || 'instagram' });
      if (!attempt) return;
      const { contentHasEligibleAccount } = require('../contentWorkGate');
      if (!(await contentHasEligibleAccount(attempt.contentId))) {
        results.push(await processAttempt(attempt, null, { ...options, now, provider, admission }));
        continue;
      }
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
  humanReviewedClassification,
  MAX_ATTEMPTS,
  DEFAULT_LEASE_MS,
  enqueueClassification,
  reopenAttemptForMultimediaUpgrade,
  claimAttempt,
  processAttempt,
  recoverExpiredLeases,
  publicClassificationState,
  runClassificationPass,
  humanProtectedClassification,
};
