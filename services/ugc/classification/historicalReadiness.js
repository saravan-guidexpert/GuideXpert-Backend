'use strict';

/**
 * Read-only verification for the historical upgrade: financial reconciliation and media availability.
 * Never starts an Actor run, never calls OpenAI, never writes.
 */

const UgcContent = require('../../../models/UgcContent');
const UgcContentClassification = require('../../../models/UgcContentClassification');
const UgcClassificationAttempt = require('../../../models/UgcClassificationAttempt');
const UgcMultimediaAuthorization = require('../../../models/UgcMultimediaAuthorization');
const { validateMediaUrl } = require('../media/security');
const { extractRawActorMedia } = require('../media/handoff');
const {
  APPROVED_CONTENT_ID,
  recoverHistoricalRawItem,
} = require('./historicalMultimediaUpgrade');

const HISTORICAL_CODE = 'ugc-production-multimedia-1';

/**
 * Separates three different facts that were previously collapsed into "usage unknown".
 */
async function verifyHistoricalFinancials() {
  const auth = await UgcMultimediaAuthorization.findOne({ code: HISTORICAL_CODE }).lean();
  const attempt = await UgcClassificationAttempt.findOne({ contentId: APPROVED_CONTENT_ID }).lean();
  const settlement = auth && auth.settlement ? auth.settlement : null;
  const summary = attempt && attempt.invalidResponseSummary ? attempt.invalidResponseSummary : null;
  const responseCompleted = Boolean(summary && Array.isArray(summary.keys) && summary.keys.length > 0);
  const classificationUsagePersisted = Boolean(attempt && attempt.usage && attempt.usage.usageDerivedCostUsd != null);
  const classification = {
    requestSubmitted: Boolean(attempt && (attempt.modelCalled === true || attempt.submissionStarted === true)),
    // A parsed 29-field payload proves the provider returned a completed response body.
    completedResponseBodyReceived: responseCompleted,
    usagePersisted: classificationUsagePersisted,
    disposition: classificationUsagePersisted
      ? 'usage_returned_and_persisted'
      : (responseCompleted ? 'completed_response_received_usage_not_persisted' : 'no_completed_response_recorded'),
    explanation: classificationUsagePersisted
      ? 'Provider usage is stored on the attempt.'
      : (responseCompleted
        ? 'The provider returned a completed body that the earlier code parsed, but it discarded the usage block when validation failed. Whether the block carried token counts cannot be recovered from stored records.'
        : 'No completed provider response is recorded.'),
    chargeState: attempt ? attempt.chargeState || null : null,
    exposureUpperBoundUsd: settlement && settlement.classification ? settlement.classification.exposureUpperBoundUsd : null,
  };
  const transcription = settlement && settlement.transcription ? settlement.transcription : null;
  return {
    authorizationCode: HISTORICAL_CODE,
    authorizationStatus: auth ? auth.status : 'missing',
    recordedSpentUsd: auth ? auth.spentUsd : null,
    classification,
    transcription: transcription
      ? {
        submitted: transcription.submitted === true,
        state: transcription.state,
        recordedUsd: transcription.usd,
        alternativeEstimateUsd: transcription.alternativeEstimateUsd || null,
        disposition: 'request_submitted_provider_usage_never_stored_response_body_not_retained',
      }
      : null,
    unresolvedExposureUsd: settlement ? settlement.unresolvedExposureUsd : null,
    totalCostConclusivelyKnown: false,
    note: 'The recorded $0.0045 is a per-minute ceiling for transcription, not a measured charge. The classification charge and the real transcription charge are unknown; the exposure figure is an upper bound. Only the OpenAI usage dashboard can confirm actual spend.',
  };
}

function oeExpiry(url) {
  try {
    const value = new URL(url).searchParams.get('oe');
    if (!value || !/^[0-9a-f]{6,10}$/i.test(value)) return null;
    return new Date(parseInt(value, 16) * 1000).toISOString();
  } catch {
    return null;
  }
}

/**
 * Checks the existing Apify dataset's media reference. One 1 KiB range request at most; no Actor run.
 */
async function checkHistoricalMediaAvailability(options = {}) {
  const env = options.env || process.env;
  const content = await UgcContent.findById(APPROVED_CONTENT_ID).lean();
  if (!content) return { ok: false, code: 'content_missing' };
  const recovered = await recoverHistoricalRawItem({ env, content, fetch: options.fetch });
  if (!recovered.ok) {
    return { ok: false, code: recovered.code, newActorRun: false, apifyReads: recovered.apifyRequests || 0 };
  }
  const extracted = extractRawActorMedia(recovered.raw);
  const video = extracted.video;
  if (!video || !video.ok) return { ok: false, code: 'video_reference_unusable', newActorRun: false };
  const expiresAt = video.expiry || oeExpiry(video.url);
  const now = options.now || new Date();
  const expired = expiresAt ? new Date(expiresAt).getTime() <= now.getTime() : null;
  const validation = await validateMediaUrl(video.url, options);
  let probe = { attempted: false };
  if (validation.ok && expired !== true && options.probe !== false) {
    const fetchImpl = options.fetch || globalThis.fetch;
    try {
      const response = await fetchImpl(video.url, { method: 'GET', headers: { Range: 'bytes=0-1023' }, redirect: 'manual' });
      const contentRange = response.headers.get('content-range') || '';
      const total = /\/(\d+)$/.exec(contentRange);
      probe = {
        attempted: true,
        httpStatus: response.status,
        contentType: response.headers.get('content-type') || null,
        totalBytes: total ? Number(total[1]) : (Number(response.headers.get('content-length')) || null),
        bytesFetchedAtMost: 1024,
      };
      try { await response.body?.cancel(); } catch { /* ignore */ }
    } catch (error) {
      probe = { attempted: true, error: String((error && error.code) || 'probe_failed').slice(0, 60) };
    }
  }
  const reachable = probe.attempted === true && (probe.httpStatus === 200 || probe.httpStatus === 206);
  return {
    ok: true,
    code: reachable ? 'media_reference_valid' : (expired === true ? 'media_reference_expired' : 'media_reference_unverified'),
    reachable,
    expired,
    expiresAt: expiresAt || null,
    urlPolicyOk: validation.ok === true,
    probe,
    durationSec: recovered.media.durationSec,
    newActorRun: false,
    apifyActorRuns: 0,
    apifyReads: recovered.apifyRequests,
    datasetId: recovered.datasetId,
    mediaUrlPrinted: false,
  };
}

async function activeClassificationSummary() {
  const rows = await UgcContentClassification.find({ contentId: APPROVED_CONTENT_ID }).sort({ version: 1 })
    .select('version active locked evidenceMode promptVersion modelId reviewStatus status').lean();
  return rows.map((row) => ({
    id: String(row._id), version: row.version, active: row.active, locked: row.locked, evidenceMode: row.evidenceMode, promptVersion: row.promptVersion, modelId: row.modelId, reviewStatus: row.reviewStatus, status: row.status,
  }));
}

module.exports = {
  HISTORICAL_CODE,
  verifyHistoricalFinancials,
  checkHistoricalMediaAvailability,
  activeClassificationSummary,
};
