'use strict';

const fs = require('fs');
const { randomUUID } = require('crypto');
const { claimMediaHandoff, discardMediaHandoff } = require('./handoff');
const { releaseDurableClaim, markDurableConsumed } = require('./durableHandoff');
const { acquireApprovedMedia } = require('./acquire');
const { prepareMultimedia } = require('./prepare');
const { admitMultimedia } = require('./cost');
const { RESERVATION_USD } = require('./multimediaAuthorization');
const { resolveClassificationAuthority } = require('./classificationAuthority');
const { assessAutomaticEligibility } = require('../classification/automaticEligibility');
const {
  enqueueClassification,
  processAttempt,
} = require('../classification/lifecycle');
const { admitClassification } = require('../classification/budget');
const { classificationWritesBlocked } = require('../classification/writeGate');
const { createJob, jobFile, removeJobObserved, recoverAbandoned } = require('./storage');
const { mayRunSameInvocation, processTimeoutForBudget } = require('./budgetMs');
const UgcClassificationAttempt = require('../../../models/UgcClassificationAttempt');

/**
 * Multimedia path for Vercel: claim handoff URLs (local and/or Atlas-encrypted),
 * download into /tmp, prepare evidence, enqueue classification.
 * When classifyInProcess is true (historical upgrade / same-invocation vision),
 * OpenAI is called once with prepared frame bytes before temp cleanup completes
 * in prepareMultimedia (images remain in-memory).
 * The single-use financial authorization is atomically reserved before any paid
 * submission (including optional transcription) and consumed only after success.
 */
async function processSameInvocationMultimedia(content, options = {}) {
  const env = options.env || process.env;
  if (!content || content.platform !== 'instagram' || !content.platformContentId) {
    return { ok: false, code: 'content_required', processed: false };
  }
  if (classificationWritesBlocked(env, options)) {
    return { ok: false, code: 'persistent_validation_database', processed: false };
  }
  const admission = admitMultimedia({}, env);
  if (!admission.admitted) {
    return { ok: false, code: 'multimedia_not_admitted', processed: false, admission };
  }
  const authorizationCode = options.authorizationCode || null;
  // Ordinary synchronization must never start paid work for content that already has a classification or an
  // attempt. The owner-approved historical upgrade is the only path allowed to reopen one, and it carries its own grant.
  if (options.historicalQueue === true) {
    const eligibility = await assessAutomaticEligibility(content);
    const reusable = eligibility.code === 'attempt_already_recorded'
      && ['awaiting_evidence', 'budget_blocked', 'pending'].includes(eligibility.state);
    if (!eligibility.ok && !reusable) {
      return {
        ok: false,
        code: eligibility.code,
        processed: false,
        skipped: true,
        duplicate: eligibility.code !== 'unsupported_content_type' && eligibility.code !== 'not_instagram_content',
        paid: false,
        providerRequests: 0,
      };
    }
  } else if (options.multimediaUpgrade !== true) {
    const eligibility = await assessAutomaticEligibility(content);
    if (!eligibility.ok) {
      return {
        ok: false,
        code: eligibility.code,
        processed: false,
        skipped: true,
        duplicate: eligibility.code !== 'unsupported_content_type' && eligibility.code !== 'not_instagram_content',
        paid: false,
        providerRequests: 0,
      };
    }
  }
  const authority = options.authority || await resolveClassificationAuthority({
    env,
    authorizationCode,
    multimediaUpgrade: options.multimediaUpgrade === true,
  });
  const bound = authority.ok ? authority.bound : (authority.bound || { ok: false, code: authority.code });
  if (!authority.ok) {
    return {
      ok: false,
      code: authority.code || 'multimedia_authorization_inactive',
      processed: false,
      admission,
      authorization: bound,
    };
  }
  // The exposure ceiling is the authorization's own reservation, never a looser default.
  const authorizedUsd = authority.authorizedUsd || Number(bound.authorization && bound.authorization.reservationUsd) || RESERVATION_USD;
  const envCeiling = Number(env.UGC_MULTIMEDIA_MAX_USD);
  const ceilingUsd = Number.isFinite(envCeiling) && envCeiling > 0 ? Math.min(authorizedUsd, envCeiling) : authorizedUsd;
  const guardEnv = { ...env, UGC_MULTIMEDIA_MAX_USD: String(ceilingUsd) };

  const budget = mayRunSameInvocation({
    remainingMs: options.remainingMs,
    itemCount: Number(options.itemCount) || 1,
    frames: Number(options.frames) || 4,
  });
  if (options.requireBudgetCheck !== false && budget.ok !== true && Number.isFinite(Number(options.remainingMs))) {
    return {
      ok: false,
      code: budget.code || 'invocation_budget_insufficient',
      processed: false,
      deferred: true,
      budget,
      admission,
      authorization: bound,
    };
  }

  recoverAbandoned({ now: new Date() });

  let reservation = null;
  if (options.consumeAuthorization !== false) {
    reservation = await authority.reserve({
      contentId: content._id || content.contentId,
      platformContentId: content.platformContentId,
      note: options.multimediaUpgrade
        ? 'Reserved before historical multimedia upgrade download/prepare/classification path.'
        : 'Reserved before multimedia download/prepare/transcription path.',
    });
    if (!reservation.ok) {
      return {
        ok: false,
        code: reservation.code || 'multimedia_authorization_not_reservable',
        processed: false,
        budgetBlocked: String(reservation.code || '').startsWith('recurring_') && !String(reservation.code).startsWith('recurring_policy'),
        admission,
        authorization: bound,
      };
    }
  }

  const claimed = await claimMediaHandoff('instagram', content.platformContentId, {
    consume: true,
    env,
    claimLeaseMs: options.claimLeaseMs,
  });
  if (!claimed.ok || !claimed.items.length) {
    if (reservation && reservation.reservationToken) {
      await reservation.release('Released after media handoff missing.');
    }
    return { ok: false, code: claimed.code || 'media_handoff_missing', processed: false };
  }

  const job = createJob();
  // Mutated in place by the finally block so the returned result carries the final cleanup outcome.
  const cleanupTelemetry = { state: 'pending', remainingEntries: null };
  const localPaths = [];
  const processTimeoutMs = processTimeoutForBudget(options.remainingMs);
  const timings = { downloadMs: null, prepareMs: null, classifyMs: null };
  // Tracks paid work already done so an exception can never hide it from the ledger.
  const progress = { prepared: null, classificationResult: null, paidRisk: false };
  let videoBytes = 0;
  try {
    const downloadStarted = Date.now();
    for (let index = 0; index < claimed.items.length; index += 1) {
      const item = claimed.items[index];
      if (item.expiry && new Date(item.expiry).getTime() <= Date.now()) {
        await releaseOrDiscard(content, claimed, 'media_reference_expired');
        await releaseReservation(reservation, 'Released after media reference expired.');
        return { ok: false, code: 'media_reference_expired', processed: false, admission };
      }
      const acquired = await acquireApprovedMedia(item.url, {
        ...options,
        env,
        approvedDownload: true,
        fetch: options.fetch,
      });
      if (!acquired.ok || !acquired.body) {
        await releaseOrDiscard(content, claimed, acquired.code || 'media_unavailable');
        await releaseReservation(reservation, 'Released after media acquire failed.');
        return { ok: false, code: acquired.code || 'media_unavailable', processed: false, admission };
      }
      const name = `source-${index}${acquired.extension || '.bin'}`;
      const target = jobFile(job.directory, name);
      fs.writeFileSync(target, acquired.body);
      localPaths.push(target);
      videoBytes += acquired.body.length;
    }
    timings.downloadMs = Date.now() - downloadStarted;

    const contentType = content.contentType || claimed.contentType || 'reel';
    const policyMaxSeconds = authority.kind === 'recurring' && authority.policy ? Number(authority.policy.maxDurationSeconds) : null;
    const prepareStarted = Date.now();
    // From here a paid provider request may start; any later exception is treated as ambiguous.
    progress.paidRisk = true;
    if (reservation && reservation.markPaidRisk) await reservation.markPaidRisk();
    const prepared = await prepareMultimedia({
      platform: 'instagram',
      platformContentId: content.platformContentId,
      contentType,
      caption: content.caption || (content.title && content.title.value) || '',
      localSource: localPaths[0],
      localSlides: contentType === 'carousel' ? localPaths : [],
      stored: options.multimediaUpgrade === true ? null : options.stored,
    }, {
      ...options,
      env: guardEnv,
      approvedDownload: true,
      approvedTranscription: options.allowTranscription === true && env.UGC_TRANSCRIPTION_ENABLED === 'true',
      timeoutMs: processTimeoutMs,
      maxDurationSeconds: policyMaxSeconds || undefined,
      maxFrames: authority.kind === 'recurring' && authority.policy ? Number(authority.policy.maxFrames) || undefined : undefined,
    });
    timings.prepareMs = Date.now() - prepareStarted;
    progress.prepared = prepared;

    if (!prepared.evidence && prepared.reason === 'duration_exceeds_limit' && policyMaxSeconds && Number(prepared.durationSeconds) > policyMaxSeconds) {
      prepared.reason = 'duration_exceeds_policy';
    }
    if (!prepared.ok || !prepared.evidence) {
      if (prepared.reason === 'duration_exceeds_policy') {
        if (claimed.claimToken) await markDurableConsumed('instagram', content.platformContentId, claimed.claimToken);
        else await discardMediaHandoff('instagram', content.platformContentId);
      }
      await releaseOrDiscard(content, claimed, prepared.reason || prepared.code || 'multimedia_prepare_failed');
      if (providerSubmissionAmbiguousOrSpent(prepared)) {
        await retainReservation(reservation, prepared, content, admission, 0, 'Retained after ambiguous or submitted provider path during prepare failure.');
      } else {
        await releaseReservation(reservation, 'Released after multimedia prepare failed without provider submission.', prepared.reason || prepared.code);
      }
      return {
        ok: false,
        code: prepared.reason || prepared.code || 'multimedia_prepare_failed',
        processed: false,
        deferred: true,
        admission,
        prepare: summarizePrepare(prepared, timings, videoBytes),
        reservationRetained: providerSubmissionAmbiguousOrSpent(prepared),
      };
    }

    // A recurring policy states its own duration bound. Longer media is left unclassified, never classified on partial evidence.
    if (policyMaxSeconds && prepared.probe && Number(prepared.probe.durationSeconds) > policyMaxSeconds) {
      if (claimed.claimToken) await markDurableConsumed('instagram', content.platformContentId, claimed.claimToken);
      else await discardMediaHandoff('instagram', content.platformContentId);
      if (providerSubmissionAmbiguousOrSpent(prepared)) {
        await retainReservation(reservation, prepared, content, admission, transcriptionSpend(prepared, admission), 'Retained: a provider request started before the duration bound was checked.', buildSettlement(prepared, null, { admission, modelId: 'gpt-6-luna' }));
      } else {
        await reservation.release('Released: media is longer than the recurring policy duration bound.', 'duration_exceeds_policy', { provenUnpaid: true });
      }
      return {
        ok: false,
        code: 'duration_exceeds_policy',
        processed: false,
        skipped: true,
        admission,
        prepare: summarizePrepare(prepared, timings, videoBytes),
      };
    }

    // The real request must fit inside the authorized exposure before anything is classified.
    if (prepared.admission && prepared.admission.maximumUsd > prepared.admission.configuredMaxExposureUsd + 1e-9) {
      await releaseOrDiscard(content, claimed, 'exposure_ceiling_exceeded');
      if (providerSubmissionAmbiguousOrSpent(prepared)) {
        await retainReservation(reservation, prepared, content, admission, transcriptionSpend(prepared, admission), 'Retained after transcription because the classification request exceeded the authorized exposure.', buildSettlement(prepared, null, { admission, modelId: 'gpt-6-luna' }));
      } else {
        await releaseReservation(reservation, 'Released because the classification request exceeded the authorized exposure.');
      }
      return {
        ok: false,
        code: 'exposure_ceiling_exceeded',
        processed: false,
        admission,
        prepare: summarizePrepare(prepared, timings, videoBytes),
        reservationRetained: providerSubmissionAmbiguousOrSpent(prepared),
      };
    }

    const enqueueOptions = {
      env,
      approvedValidationWrite: true,
      multimediaUpgrade: options.multimediaUpgrade === true,
      historicalQueue: options.historicalQueue === true,
      upgradeReason: options.upgradeReason || null,
      authorizationCode: options.authorizationCode || null,
      upgradeGrantCode: options.upgradeGrantCode || null,
      upgradeGrantClaimToken: options.upgradeGrantClaimToken || null,
      modelId: 'gpt-6-luna',
    };
    const enqueued = await enqueueClassification({
      contentId: content._id || content.contentId,
      platform: 'instagram',
      platformContentId: content.platformContentId,
    }, prepared.evidence, enqueueOptions);

    if (enqueued.ok === false) {
      await releaseOrDiscard(content, claimed, enqueued.code || 'enqueue_failed');
      if (providerSubmissionAmbiguousOrSpent(prepared)) {
        await retainReservation(reservation, prepared, content, admission, 0, 'Retained after enqueue failure because provider submission already occurred.');
      } else {
        await releaseReservation(reservation, 'Released after classification enqueue failed without provider spend.');
      }
      return {
        ok: false,
        code: enqueued.code || 'enqueue_failed',
        processed: false,
        admission,
        prepare: summarizePrepare(prepared, timings, videoBytes),
      };
    }

    if (enqueued.duplicate === true && options.multimediaUpgrade !== true && enqueued.reused !== true) {
      if (claimed.claimToken) {
        await markDurableConsumed('instagram', content.platformContentId, claimed.claimToken);
      } else {
        await discardMediaHandoff('instagram', content.platformContentId);
      }
      if (providerSubmissionAmbiguousOrSpent(prepared)) {
        await retainReservation(reservation, prepared, content, admission, 0, 'Retained after duplicate enqueue because provider submission already occurred.');
      } else {
        await releaseReservation(reservation, 'Released after duplicate classification enqueue without provider spend.');
      }
      return {
        ok: true,
        processed: true,
        code: 'duplicate_classification',
        duplicate: true,
        attempt: enqueued.attempt || null,
        admission,
        authorization: bound,
        reservation: reservation ? { ok: reservation.ok, code: reservation.code } : null,
        budget,
        prepare: summarizePrepare(prepared, timings, videoBytes),
      };
    }

    // Under the recurring policy the classification is always made in the invocation that holds the reservation, so
    // paid transcription is never left waiting for a separate, ungoverned classification pass.
    const shouldClassifyInProcess = options.classifyInProcess === true
      || options.multimediaUpgrade === true
      || authority.kind === 'recurring'
      || (Array.isArray(prepared.images) && prepared.images.length > 0);

    let classificationResult = null;
    let settlement = null;
    let spentUsd = transcriptionSpend(prepared, admission);

    if (shouldClassifyInProcess) {
      const classifyStarted = Date.now();
      const claimedAttempt = await claimSpecificAttempt(enqueued.attempt);
      if (!claimedAttempt) {
        await releaseOrDiscard(content, claimed, 'attempt_claim_failed');
        if (providerSubmissionAmbiguousOrSpent(prepared)) {
          await retainReservation(reservation, prepared, content, admission, spentUsd, 'Retained after attempt claim failure with prior provider submission.');
        } else {
          await releaseReservation(reservation, 'Released after classification attempt claim failed.');
        }
        return {
          ok: false,
          code: 'attempt_claim_failed',
          processed: false,
          admission,
          prepare: summarizePrepare(prepared, timings, videoBytes),
        };
      }

      const classAdmission = {
        ...admitClassification({}, env),
        admitted: true,
        liveSubmission: 'enabled',
        maxAuthorizedExposureUsd: ceilingUsd,
        message: `Multimedia same-invocation classification admitted under ${bound.authorization ? bound.authorization.code : 'the active authorization'}.`,
      };
      classificationResult = await processAttempt(claimedAttempt, prepared.evidence, {
        env,
        provider: 'openai',
        images: prepared.images || [],
        admission: classAdmission,
        allowLive: true,
        multimediaUpgrade: options.multimediaUpgrade === true,
        upgradeReason: options.upgradeReason || null,
        upgradeGrantCode: options.upgradeGrantCode || null,
        upgradeGrantClaimToken: options.upgradeGrantClaimToken || null,
        approvedValidationWrite: true,
        deadlineMs: options.deadlineMs || 45000,
        fetch: options.fetch,
        classify: options.classify,
        // A single-use authorization or the recurring policy reserved this request above.
        financialAuthority: reservation !== null && reservation.ok === true,
      });
      timings.classifyMs = Date.now() - classifyStarted;
      progress.classificationResult = classificationResult;

      settlement = buildSettlement(prepared, classificationResult, { admission, modelId: 'gpt-6-luna' });
      spentUsd = settlement.spentUsd;

      const classifiedOk = classificationResult
        && classificationResult.ok !== false
        && classificationResult.attempt
        && ['classified', 'review_required'].includes(classificationResult.attempt.status);

      const invalidResponse = Boolean(classificationResult && classificationResult.invalidResponse === true);

      if (claimed.claimToken) {
        await markDurableConsumed('instagram', content.platformContentId, claimed.claimToken);
      } else {
        await discardMediaHandoff('instagram', content.platformContentId);
      }

      if (classifiedOk || paidSubmissionOccurred(prepared, classificationResult)) {
        await retainReservation(
          reservation,
          prepared,
          content,
          admission,
          spentUsd,
          options.multimediaUpgrade
            ? 'Consumed after historical multimedia upgrade classification submission.'
            : 'Consumed after same-invocation multimedia classification submission.',
          settlement
        );
      } else {
        await releaseReservation(reservation, 'Released after in-process classification failed without provider submission.');
      }

      return {
        // A schema-invalid response is stored as an abstention but is never reported as a successful classification.
        ok: classifiedOk === true && !invalidResponse,
        processed: classifiedOk === true,
        code: invalidResponse
          ? 'invalid_model_response'
          : classifiedOk ? (options.multimediaUpgrade ? 'historical_multimedia_classified' : 'multimedia_classified') : (classificationResult && classificationResult.code) || 'classification_failed',
        duplicate: false,
        attempt: classificationResult && classificationResult.attempt ? classificationResult.attempt : enqueued.attempt,
        classification: classificationResult && classificationResult.attempt ? classificationResult.attempt.classificationId : null,
        upgraded: classificationResult && classificationResult.upgraded === true,
        promoted: classificationResult && classificationResult.promoted === true,
        classificationVersion: classificationResult && classificationResult.classificationVersion != null ? classificationResult.classificationVersion : null,
        modelCalled: Boolean(classificationResult && classificationResult.modelCalled === true),
        chargeState: classificationResult && classificationResult.chargeState ? classificationResult.chargeState : null,
        transcriptState: prepared.transcriptState || null,
        authorizationCeilingUsd: ceilingUsd,
        previousClassificationId: classificationResult && classificationResult.previousClassificationId
          ? String(classificationResult.previousClassificationId)
          : null,
        usage: classificationResult && classificationResult.usage ? classificationResult.usage : null,
        spentUsd,
        settlement,
        admission,
        authorization: bound,
        reservation: reservation ? { ok: reservation.ok, code: reservation.code } : null,
        budget,
        timings,
        prepare: summarizePrepare(prepared, timings, videoBytes),
        tempStorage: {
          jobId: job.id,
          cleanedInFinally: true,
          cleanup: cleanupTelemetry,
          videoBytes,
          frameCount: prepared.report ? prepared.report.frames : (prepared.images ? prepared.images.length : 0),
        },
      };
    }

    // Legacy enqueue-only path (no in-process vision call).
    if (claimed.claimToken) {
      await markDurableConsumed('instagram', content.platformContentId, claimed.claimToken);
    } else {
      await discardMediaHandoff('instagram', content.platformContentId);
    }
    await retainReservation(reservation, prepared, content, admission, spentUsd, 'Consumed after reserved multimedia evidence enqueue.', buildSettlement(prepared, null, { admission }));

    return {
      ok: true,
      processed: true,
      code: enqueued.code || null,
      duplicate: false,
      attempt: enqueued.attempt || null,
      admission,
      authorization: bound,
      reservation: reservation ? { ok: reservation.ok, code: reservation.code } : null,
      budget,
      timings,
      prepare: summarizePrepare(prepared, timings, videoBytes),
    };
  } catch (error) {
    await releaseOrDiscard(content, claimed, error.code || 'multimedia_processing_failed');
    if (reservation && reservation.reservationToken) {
      if (progress.paidRisk) {
        const ambiguous = buildSettlement(progress.prepared, progress.classificationResult, { admission, modelId: 'gpt-6-luna' });
        await reservation.consume({
          contentId: content._id || content.contentId,
          platformContentId: content.platformContentId,
          spentUsd: ambiguous.spentUsd,
          ambiguous: true,
          settlement: {
            ...ambiguous,
            exception: String(error.code || 'multimedia_processing_failed').slice(0, 80),
            // Outcome of any in-flight paid request is unknown: carry the authorization ceiling as unresolved exposure.
            unresolvedExposureUsd: Number(Math.max(ambiguous.unresolvedExposureUsd, authorizedUsd - ambiguous.spentUsd).toFixed(8)),
          },
          note: 'Retained/consumed after ambiguous multimedia processing exception.',
        });
      } else {
        await releaseReservation(reservation, 'Released after an exception before any paid provider path could start.');
      }
    }
    return {
      ok: false,
      code: error.code || 'multimedia_processing_failed',
      processed: false,
      deferred: true,
      message: error.message,
      admission,
      reservationRetained: progress.paidRisk,
    };
  } finally {
    Object.assign(cleanupTelemetry, removeJobObserved(job.directory));
    if (reservation && reservation.recordCleanup) {
      try { await reservation.recordCleanup({ state: cleanupTelemetry.state, remainingEntries: cleanupTelemetry.remainingEntries }); } catch { /* telemetry must never fail the run */ }
    }
  }
}

/**
 * Financial settlement that never invents a number.
 * transcription: estimated_upper_bound (fixed per-minute ceiling, not an invoice) or none.
 * classification: confirmed_usage (provider-reported usage at verified rates), unknown
 * (paid submission without usage; carried as unresolved exposure at its reservation ceiling), or none.
 */
function buildSettlement(prepared, classificationResult, options = {}) {
  const transcriptionSubmitted = Boolean(prepared && prepared.transcriptionSubmitted === true);
  const transcriptionUsd = transcriptionSubmitted ? transcriptionSpend(prepared, options.admission) : 0;
  const classificationSubmitted = Boolean(classificationResult && (classificationResult.submitted === true || classificationResult.modelCalled === true));
  const usage = classificationResult && classificationResult.usage ? classificationResult.usage : null;
  const confirmed = classificationSubmitted && usage && usage.usageDerivedCostUsd != null;
  const ceiling = prepared && prepared.admission && prepared.admission.classification
    ? Number(prepared.admission.classification.maximumReservationUsd) || 0
    : Number(options.classificationCeilingUsd) || 0;
  const classificationState = !classificationSubmitted ? 'none' : (confirmed ? 'confirmed_usage' : 'unknown');
  const confirmedUsd = confirmed ? Number(usage.usageDerivedCostUsd) : 0;
  const unresolvedExposureUsd = classificationState === 'unknown' ? ceiling : 0;
  return {
    transcription: {
      model: prepared && prepared.transcription && prepared.transcription.model ? prepared.transcription.model : null,
      submitted: transcriptionSubmitted,
      state: transcriptionSubmitted ? 'estimated_upper_bound' : 'none',
      usd: transcriptionUsd,
      transcriptState: prepared && prepared.transcriptState ? prepared.transcriptState : null,
      providerUsage: prepared && prepared.transcription && prepared.transcription.providerUsage ? prepared.transcription.providerUsage : null,
    },
    classification: {
      model: options.modelId || null,
      submitted: classificationSubmitted,
      state: classificationState,
      usd: confirmed ? confirmedUsd : null,
      usage,
      exposureUpperBoundUsd: classificationState === 'unknown' ? ceiling : null,
    },
    confirmedUsd: Number(confirmedUsd.toFixed(8)),
    estimatedUsd: Number(transcriptionUsd.toFixed(8)),
    unresolvedExposureUsd: Number(unresolvedExposureUsd.toFixed(8)),
    // Recorded spend = confirmed + estimated. Unresolved exposure is tracked separately and never counted as spend.
    spentUsd: Number((confirmedUsd + transcriptionUsd).toFixed(8)),
  };
}

/** A paid submission that began (even if its outcome is ambiguous) always keeps the reservation consumed. */
function paidSubmissionOccurred(prepared, classificationResult) {
  if (providerSubmissionAmbiguousOrSpent(prepared)) return true;
  if (!classificationResult) return false;
  return classificationResult.submitted === true || classificationResult.modelCalled === true;
}

async function claimSpecificAttempt(attempt) {
  if (!attempt || !attempt._id) return null;
  const token = randomUUID();
  const now = new Date();
  return UgcClassificationAttempt.findOneAndUpdate(
    {
      _id: attempt._id,
      status: { $in: ['pending', 'awaiting_evidence', 'budget_blocked', 'provider_unavailable'] },
      ambiguous: { $ne: true },
      submissionStarted: { $ne: true },
    },
    {
      $set: {
        status: 'processing',
        leaseToken: token,
        leaseOwner: 'same-invocation-multimedia',
        leaseExpiresAt: new Date(now.getTime() + 60 * 1000),
      },
    },
    { new: true }
  ).lean();
}

function transcriptionSpend(prepared, admission) {
  if (!(prepared && prepared.transcriptionSubmitted === true)) return 0;
  if (prepared.transcription && prepared.transcription.estimate && prepared.transcription.estimate.maximumUsd != null) {
    return Number(prepared.transcription.estimate.maximumUsd) || 0;
  }
  return Number(admission && admission.transcriptionUsd) || 0;
}

function summarizePrepare(prepared, timings, videoBytes) {
  if (!prepared) return null;
  return {
    operationalState: prepared.operationalState,
    transcriptionSubmitted: prepared.transcriptionSubmitted === true,
    transcriptionCode: prepared.transcription && prepared.transcription.code ? prepared.transcription.code : null,
    transcriptState: prepared.transcriptState || null,
    transcriptionModel: prepared.transcription && prepared.transcription.model ? prepared.transcription.model : null,
    frameCount: prepared.report ? prepared.report.frames : (prepared.images ? prepared.images.length : null),
    audio: prepared.audio || null,
    probe: prepared.probe
      ? {
        durationSeconds: prepared.probe.durationSeconds,
        width: prepared.probe.width,
        height: prepared.probe.height,
        hasAudio: prepared.probe.hasAudio,
      }
      : null,
    evidenceMode: prepared.evidence ? prepared.evidence.mode : null,
    evidenceCoverage: prepared.evidence && prepared.evidence.coverage ? prepared.evidence.coverage : null,
    storageBytes: prepared.storageBytes != null ? prepared.storageBytes : null,
    videoBytes,
    timings,
  };
}

function providerSubmissionAmbiguousOrSpent(prepared) {
  if (!prepared) return false;
  if (prepared.transcriptionSubmitted === true) return true;
  const transcription = prepared.transcription || {};
  if (transcription.submitted === true) return true;
  if (transcription.code === 'submission_unknown' || transcription.code === 'timeout' || transcription.code === 'provider_failure') {
    return true;
  }
  return false;
}

async function retainReservation(reservation, prepared, content, admission, spentUsd, note, settlement = null) {
  if (!reservation || !reservation.reservationToken) return;
  await reservation.consume({
    contentId: content._id || content.contentId,
    platformContentId: content.platformContentId,
    spentUsd: Number(spentUsd) || 0,
    settlement,
    note,
  });
}

async function releaseReservation(reservation, note, reason) {
  if (!reservation || !reservation.reservationToken) return;
  // Every call site is an unpaid branch: it runs only after the provider-submission checks found nothing.
  await reservation.release(note, reason, { provenUnpaid: true });
}

async function releaseOrDiscard(content, claimed, reason) {
  if (claimed && claimed.claimToken) {
    await releaseDurableClaim('instagram', content.platformContentId, claimed.claimToken);
    return;
  }
  if (reason === 'media_unavailable' || reason === 'media_reference_expired') {
    await discardMediaHandoff('instagram', content.platformContentId);
  }
}

module.exports = {
  buildSettlement,
  paidSubmissionOccurred,
  processSameInvocationMultimedia,
};
