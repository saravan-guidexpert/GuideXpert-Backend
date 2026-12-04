'use strict';

/**
 * Audited, additive reconciliation of the first live multimedia classification
 * (content 6b0da695560884340dd79d24, platform id 3930219418973018757).
 *
 * It repairs metadata only. It never changes lock state, review state, the
 * classification outcome, v1, the attempt status, the authorization status or
 * quota, spentUsd, or any ledger total. Every changed value is preserved in an
 * append-only `provenance` entry. No provider request is made.
 */

const UgcContent = require('../../../models/UgcContent');
const UgcContentClassification = require('../../../models/UgcContentClassification');
const UgcClassificationAttempt = require('../../../models/UgcClassificationAttempt');
const UgcMultimediaAuthorization = require('../../../models/UgcMultimediaAuthorization');
const { classificationExposure } = require('../media/cost');
const { PRODUCTION_CODE } = require('../media/multimediaAuthorization');

const CONTENT_ID = '6b0da695560884340dd79d24';
const PLATFORM_CONTENT_ID = '3930219418973018757';
const ACTOR = 'system:reconcile-failed-multimedia';
const ACTION = 'model_attribution_and_accounting_reconciliation';
// Values recorded in the live run record (frames, probe size) used only to recompute the offline ceiling.
const RUN_RECORD = Object.freeze({ images: 4, width: 720, height: 1280 });
// Text-input bound for the failed request, recomputed offline from the prompt-2 sources at git HEAD
// (8,792 fixed characters at 2.4 per token plus 590 evidence characters at one token each).
// The earlier 1,600-token planning figure understated the real instructions plus strict schema.
const HISTORICAL_TEXT_TOKENS_BOUND = 4254;

function plan(input) {
  const { classification, previous, attempt, authorization, content } = input;
  const reasons = [];
  if (!classification) reasons.push('multimedia_classification_missing');
  if (!attempt) reasons.push('attempt_missing');
  if (!authorization) reasons.push('authorization_missing');
  if (reasons.length) return { ok: false, reasons };

  if (classification.modelId !== 'gemini-3.8-flash' && classification.modelId !== 'gpt-6-luna') {
    reasons.push('unexpected_classification_model');
  }
  if (attempt.modelId !== 'gpt-6-luna') reasons.push('attempt_model_not_gpt_6_luna');
  if (!attempt.error || attempt.error.code !== 'invalid_model_response') reasons.push('attempt_not_invalid_model_response');
  if (authorization.status !== 'consumed') reasons.push('authorization_not_consumed');
  if (authorization.classificationModel !== 'gpt-6-luna') reasons.push('authorization_model_mismatch');
  if (reasons.length) return { ok: false, reasons };

  const captionPresent = Boolean(content && content.caption && content.caption.availability === 'present' && content.caption.value);
  const ceiling = classificationExposure({ ...RUN_RECORD, textTokens: HISTORICAL_TEXT_TOKENS_BOUND }).maximumReservationUsd;
  const failureReason = attempt.invalidResponseSummary && Array.isArray(attempt.invalidResponseSummary.validationErrors)
    ? String(attempt.invalidResponseSummary.validationErrors[0] || 'invalid_model_response').slice(0, 80)
    : 'invalid_model_response';
  const evidenceSupplied = {
    mode: classification.evidenceMode,
    kinds: { frame: RUN_RECORD.images, ...(captionPresent ? { caption: 1 } : {}) },
    imagesSupplied: RUN_RECORD.images,
    transcript: { supplied: false, state: 'not_supplied', chars: 0 },
    source: 'reconstructed_from_live_run_record',
  };
  const correctedCoverage = {
    caption: captionPresent,
    frames: true,
    slides: false,
    transcript: false,
    audio: false,
    note: 'Reconciled from the live run record: 4 sampled frames supplied; no transcript text was supplied to the model.',
  };
  const settlement = {
    reconciled: true,
    basis: 'existing_records_only_no_new_inference',
    transcription: {
      model: authorization.transcriptionModel,
      submitted: true,
      state: 'estimated_upper_bound',
      usd: authorization.spentUsd,
      transcriptState: 'not_supplied',
      note: 'Recorded spend is the fixed per-minute ceiling for gpt-transcribe, not a confirmed charge. '
        + 'The request body at the time named gpt-4o-mini-transcribe (about $0.003 per minute), which is the lower alternative estimate. '
        + 'Neither is an invoice figure. The run record shows a successful call with no failure code and no transcript text, consistent with an empty result; the provider body was not retained.',
      alternativeEstimateUsd: 0.003,
    },
    classification: {
      model: 'gpt-6-luna',
      submitted: true,
      state: 'unknown',
      usd: null,
      usage: null,
      exposureUpperBoundUsd: ceiling,
      note: 'The provider usage block was not stored for this request, so tokens and charge are unknown. '
        + 'The upper bound is the offline ceiling for 4 frames at the unverified 1.46x image multiplier plus a 4,254-token text bound, with every input token priced as a 30-minute cache write. It is not a measurement.',
    },
    confirmedUsd: 0,
    estimatedUsd: authorization.spentUsd,
    unresolvedExposureUsd: ceiling,
    spentUsd: authorization.spentUsd,
  };
  return {
    ok: true,
    previous: {
      classification: {
        modelId: classification.modelId,
        modelOutputModelId: classification.modelOutput && classification.modelOutput.modelId,
        evidenceCoverage: classification.evidenceCoverage,
        provider: classification.provider || null,
      },
      v1Untouched: previous ? { id: String(previous._id), version: previous.version, active: previous.active, locked: previous.locked } : null,
    },
    corrected: { modelId: 'gpt-6-luna', provider: 'openai', modelCalled: true, failureReason, evidenceSupplied, correctedCoverage },
    settlement,
    ceiling,
  };
}

async function load(contentId) {
  const [classifications, attempt, authorization, content] = await Promise.all([
    UgcContentClassification.find({ contentId }).sort({ version: 1 }).lean(),
    UgcClassificationAttempt.findOne({ contentId }).lean(),
    UgcMultimediaAuthorization.findOne({ code: PRODUCTION_CODE }).lean(),
    UgcContent.findById(contentId).lean(),
  ]);
  const active = classifications.find((row) => row.active === true && row.evidenceMode !== 'metadata_only') || null;
  const previous = classifications.find((row) => row.evidenceMode === 'metadata_only') || null;
  return { classifications, classification: active, previous, attempt, authorization, content };
}

async function reconcileFailedMultimediaRecord(options = {}) {
  const contentId = options.contentId || CONTENT_ID;
  if (String(contentId) !== CONTENT_ID) return { ok: false, code: 'content_not_approved_for_reconciliation' };
  const now = options.now || new Date();
  const loaded = await load(contentId);
  const already = (loaded.classification && loaded.classification.provenance || []).some((entry) => entry && entry.action === ACTION)
    || Boolean(loaded.authorization && loaded.authorization.settlement && loaded.authorization.settlement.reconciled === true);
  const proposed = plan(loaded);
  if (!proposed.ok) return { ok: false, code: 'preconditions_not_met', reasons: proposed.reasons, applied: false };
  if (already) {
    // A previously written ceiling that differs from the corrected bound is revised, with the old value kept.
    const written = loaded.authorization && loaded.authorization.settlement;
    const writtenCeiling = written && written.classification ? written.classification.exposureUpperBoundUsd : null;
    const needsRevision = written && written.reconciled === true && writtenCeiling !== proposed.ceiling;
    if (!needsRevision) return { ok: true, code: 'already_reconciled', applied: false, plan: proposed };
    if (options.apply !== true) return { ok: true, code: 'dry_run_ceiling_revision', applied: false, plan: proposed, writtenCeiling };
    await UgcMultimediaAuthorization.updateOne(
      { code: PRODUCTION_CODE, status: 'consumed', 'settlement.reconciled': true },
      {
        $set: {
          'settlement.classification.exposureUpperBoundUsd': proposed.ceiling,
          'settlement.classification.note': proposed.settlement.classification.note,
          'settlement.unresolvedExposureUsd': proposed.ceiling,
        },
        $push: {
          'settlement.revisions': {
            at: now,
            actor: ACTOR,
            previous: { exposureUpperBoundUsd: writtenCeiling, unresolvedExposureUsd: written.unresolvedExposureUsd },
            corrected: { exposureUpperBoundUsd: proposed.ceiling, unresolvedExposureUsd: proposed.ceiling },
            reason: 'The first ceiling used a 1,600-token text planning figure; the real instructions plus strict schema are larger. spentUsd unchanged.',
          },
          audit: {
            action: 'settlement_ceiling_revised',
            at: now,
            actorId: null,
            note: 'Unresolved exposure ceiling recomputed offline. spentUsd, status, quota unchanged.',
          },
        },
      }
    );
    return { ok: true, code: 'ceiling_revised', applied: true, plan: proposed, writtenCeiling, after: await load(contentId) };
  }
  if (options.apply !== true) return { ok: true, code: 'dry_run', applied: false, plan: proposed };

  const entry = (target) => ({
    action: ACTION,
    at: now,
    actor: ACTOR,
    target,
    previous: proposed.previous,
    corrected: proposed.corrected,
    basis: 'Failed v2 stored the Gemini helper model id because the abstention helper hardcoded it; the request used gpt-6-luna per the attempt and the consumed authorization.',
  });
  const cls = loaded.classification;
  await UgcContentClassification.updateOne(
    { _id: cls._id, contentId, active: true },
    {
      $set: {
        modelId: proposed.corrected.modelId,
        'modelOutput.modelId': proposed.corrected.modelId,
        provider: proposed.corrected.provider,
        modelCalled: true,
        failureReason: proposed.corrected.failureReason,
        evidenceSupplied: proposed.corrected.evidenceSupplied,
        evidenceCoverage: proposed.corrected.correctedCoverage,
      },
      $push: { provenance: entry('classification') },
    }
  );
  await UgcClassificationAttempt.updateOne(
    { _id: loaded.attempt._id, contentId },
    {
      $set: {
        provider: 'openai',
        modelCalled: true,
        usageState: 'unreported',
        chargeState: 'unknown',
        failureReason: proposed.corrected.failureReason,
        evidenceSupplied: proposed.corrected.evidenceSupplied,
      },
      $push: { provenance: entry('attempt') },
    }
  );
  await UgcMultimediaAuthorization.updateOne(
    { code: PRODUCTION_CODE, status: 'consumed', $or: [{ settlement: null }, { settlement: { $exists: false } }] },
    {
      $set: { settlement: proposed.settlement },
      $push: {
        audit: {
          action: 'settlement_reconciled',
          at: now,
          actorId: null,
          note: 'Itemized ledger from existing records. spentUsd, status, quota unchanged. No new inference.',
        },
      },
    }
  );
  return { ok: true, code: 'reconciled', applied: true, plan: proposed, after: await load(contentId) };
}

module.exports = {
  CONTENT_ID,
  PLATFORM_CONTENT_ID,
  ACTION,
  reconcileFailedMultimediaRecord,
};
