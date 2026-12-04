'use strict';

const fs = require('fs');
const { claimMediaHandoff, discardMediaHandoff } = require('./handoff');
const { releaseDurableClaim, markDurableConsumed } = require('./durableHandoff');
const { acquireApprovedMedia } = require('./acquire');
const { prepareMultimedia } = require('./prepare');
const { admitMultimedia } = require('./cost');
const {
  assertMultimediaExecutionAuthorized,
  reserveMultimediaAuthorization,
  releaseMultimediaAuthorizationReservation,
  consumeMultimediaAuthorization,
} = require('./multimediaAuthorization');
const { enqueueClassification } = require('../classification/lifecycle');
const { classificationWritesBlocked } = require('../classification/writeGate');
const { createJob, jobFile, removeJob, recoverAbandoned } = require('./storage');
const { mayRunSameInvocation, processTimeoutForBudget } = require('./budgetMs');

/**
 * Multimedia path for Vercel: claim handoff URLs (local and/or Atlas-encrypted),
 * download into /tmp, prepare evidence, enqueue classification. Does not call
 * OpenAI unless a later classification pass is admitted separately.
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
  const bound = await assertMultimediaExecutionAuthorized({ env });
  if (!bound.ok) {
    return {
      ok: false,
      code: bound.code || 'multimedia_authorization_inactive',
      processed: false,
      admission,
      authorization: bound,
    };
  }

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
    reservation = await reserveMultimediaAuthorization({
      env,
      contentId: content._id || content.contentId,
      platformContentId: content.platformContentId,
      note: 'Reserved before multimedia download/prepare/transcription path.',
    });
    if (!reservation.ok) {
      return {
        ok: false,
        code: reservation.code || 'multimedia_authorization_not_reservable',
        processed: false,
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
      await releaseMultimediaAuthorizationReservation({
        reservationToken: reservation.reservationToken,
        note: 'Released after media handoff missing.',
      });
    }
    return { ok: false, code: claimed.code || 'media_handoff_missing', processed: false };
  }

  const job = createJob();
  const localPaths = [];
  const processTimeoutMs = processTimeoutForBudget(options.remainingMs);
  try {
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
    }
    const contentType = content.contentType || claimed.contentType || 'reel';
    const prepared = await prepareMultimedia({
      platform: 'instagram',
      platformContentId: content.platformContentId,
      contentType,
      caption: content.caption || (content.title && content.title.value) || '',
      localSource: localPaths[0],
      localSlides: contentType === 'carousel' ? localPaths : [],
      stored: options.stored,
    }, {
      ...options,
      env,
      approvedDownload: true,
      approvedTranscription: options.allowTranscription === true && env.UGC_TRANSCRIPTION_ENABLED === 'true',
      timeoutMs: processTimeoutMs,
    });

    if (!prepared.ok || !prepared.evidence) {
      await releaseOrDiscard(content, claimed, prepared.reason || prepared.code || 'multimedia_prepare_failed');
      // If a provider submission already happened (including ambiguous/unknown), keep the reservation.
      if (providerSubmissionAmbiguousOrSpent(prepared)) {
        await retainReservation(reservation, prepared, content, admission, 'Retained after ambiguous or submitted provider path during prepare failure.');
      } else {
        await releaseReservation(reservation, 'Released after multimedia prepare failed without provider submission.');
      }
      return {
        ok: false,
        code: prepared.reason || prepared.code || 'multimedia_prepare_failed',
        processed: false,
        deferred: true,
        admission,
        prepare: prepared,
        reservationRetained: providerSubmissionAmbiguousOrSpent(prepared),
      };
    }

    const enqueued = await enqueueClassification({
      contentId: content._id || content.contentId,
      platform: 'instagram',
      platformContentId: content.platformContentId,
    }, prepared.evidence, { env, approvedValidationWrite: true });

    if (enqueued.ok !== false && enqueued.duplicate !== true) {
      if (claimed.claimToken) {
        await markDurableConsumed('instagram', content.platformContentId, claimed.claimToken);
      } else {
        await discardMediaHandoff('instagram', content.platformContentId);
      }
      await retainReservation(reservation, prepared, content, admission, 'Consumed after reserved multimedia evidence enqueue.');
    } else if (enqueued.duplicate === true) {
      if (claimed.claimToken) {
        await markDurableConsumed('instagram', content.platformContentId, claimed.claimToken);
      } else {
        await discardMediaHandoff('instagram', content.platformContentId);
      }
      if (providerSubmissionAmbiguousOrSpent(prepared)) {
        await retainReservation(reservation, prepared, content, admission, 'Retained after duplicate enqueue because provider submission already occurred.');
      } else {
        await releaseReservation(reservation, 'Released after duplicate classification enqueue without provider spend.');
      }
    } else {
      await releaseOrDiscard(content, claimed, enqueued.code || 'enqueue_failed');
      if (providerSubmissionAmbiguousOrSpent(prepared)) {
        await retainReservation(reservation, prepared, content, admission, 'Retained after enqueue failure because provider submission already occurred.');
      } else {
        await releaseReservation(reservation, 'Released after classification enqueue failed without provider spend.');
      }
    }

    return {
      ok: enqueued.ok !== false,
      processed: enqueued.ok !== false,
      code: enqueued.code || null,
      duplicate: enqueued.duplicate === true,
      attempt: enqueued.attempt || null,
      admission,
      authorization: bound,
      reservation: reservation ? { ok: reservation.ok, code: reservation.code } : null,
      budget,
      prepare: {
        operationalState: prepared.operationalState,
        transcriptionSubmitted: prepared.transcriptionSubmitted === true,
      },
    };
  } catch (error) {
    await releaseOrDiscard(content, claimed, error.code || 'multimedia_processing_failed');
    // Exceptions after a possible provider call are treated as ambiguous: retain reservation.
    if (reservation && reservation.reservationToken) {
      await consumeMultimediaAuthorization({
        env,
        reservationToken: reservation.reservationToken,
        contentId: content._id || content.contentId,
        platformContentId: content.platformContentId,
        spentUsd: 0,
        note: 'Retained/consumed after ambiguous multimedia processing exception.',
      });
    }
    return {
      ok: false,
      code: error.code || 'multimedia_processing_failed',
      processed: false,
      deferred: true,
      message: error.message,
      admission,
      reservationRetained: true,
    };
  } finally {
    try { removeJob(job.directory); } catch { /* ignore */ }
  }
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

async function retainReservation(reservation, prepared, content, admission, note) {
  if (!reservation || !reservation.reservationToken) return;
  await consumeMultimediaAuthorization({
    env: process.env,
    reservationToken: reservation.reservationToken,
    contentId: content._id || content.contentId,
    platformContentId: content.platformContentId,
    spentUsd: prepared && prepared.transcriptionSubmitted === true
      ? (admission && admission.transcriptionUsd) || 0
      : 0,
    note,
  });
}

async function releaseReservation(reservation, note) {
  if (!reservation || !reservation.reservationToken) return;
  await releaseMultimediaAuthorizationReservation({
    reservationToken: reservation.reservationToken,
    note,
  });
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
  processSameInvocationMultimedia,
};
