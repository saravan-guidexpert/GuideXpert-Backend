'use strict';

const UgcClassificationAttempt = require('../../../models/UgcClassificationAttempt');
const UgcContentClassification = require('../../../models/UgcContentClassification');
const UgcMediaHandoff = require('../../../models/UgcMediaHandoff');
const { classificationEnabled, mediaDownloadEnabled, transcriptionEnabled } = require('../classification/switches');
const UgcMultimediaAuthorization = require('../../../models/UgcMultimediaAuthorization');
const UgcClassificationSpendEntry = require('../../../models/UgcClassificationSpendEntry');
const UgcContent = require('../../../models/UgcContent');
const { readRecurringStatus } = require('../media/recurringPolicy');
const { SUPPORTED_AUTOMATIC_TYPES } = require('../classification/automaticEligibility');

const FAILED = ['failed', 'provider_failed', 'provider_unavailable'];

function countBy(rows, key) {
  const out = {};
  for (const row of rows) out[row._id == null ? 'unknown' : String(row._id)] = row.count;
  return out;
}

const DELAYED_LABELS = Object.freeze({
  waiting_for_budget: 'Waiting for budget',
  waiting_for_concurrency: 'Waiting for concurrency',
  media_expired: 'Media expired',
  unsupported_duration: 'Unsupported duration',
  insufficient_evidence: 'Insufficient evidence',
  awaiting_authorized_media_retrieval: 'Awaiting authorized media retrieval',
});

const BUDGET_OUTCOMES = ['recurring_monthly_ceiling', 'recurring_daily_ceiling', 'recurring_transcription_daily_limit'];
const EXPIRED_OUTCOMES = ['media_expired', 'media_reference_expired', 'media_unavailable', 'media_handoff_missing'];
const DURATION_OUTCOMES = ['duration_exceeds_policy', 'duration_exceeds_limit'];
const SCAN_LIMIT = 5000;

/**
 * Content that did not get classified for a recoverable or explainable reason stays visible under an explicit
 * status. Counting these never starts a retrieval: expired media is never recovered by an automatic collection.
 */
async function readDelayedClassification({ now, attempts, insufficient }) {
  const [entryRows, contents, classified, attemptRows, entries, handoffs] = await Promise.all([
    UgcClassificationSpendEntry.aggregate([
      { $match: { state: 'released', outcomeCode: { $in: [...BUDGET_OUTCOMES, 'recurring_concurrency_limit', ...EXPIRED_OUTCOMES, ...DURATION_OUTCOMES] } } },
      { $group: { _id: '$outcomeCode', count: { $sum: 1 } } },
    ]),
    UgcContent.find({ platform: 'instagram', contentType: { $in: [...SUPPORTED_AUTOMATIC_TYPES] } }).select('_id platformContentId').limit(SCAN_LIMIT).lean(),
    UgcContentClassification.find({}).select('contentId').lean(),
    UgcClassificationAttempt.find({}).select('contentId').lean(),
    UgcClassificationSpendEntry.find({}).select('platformContentId').lean(),
    UgcMediaHandoff.find({ status: 'ready', expiresAt: { $gt: now } }).select('platformContentId').lean(),
  ]);
  const byOutcome = countBy(entryRows, 'outcome');
  const sum = (keys) => keys.reduce((total, key) => total + (byOutcome[key] || 0), 0);
  const known = new Set([
    ...classified.map((row) => String(row.contentId)),
    ...attemptRows.map((row) => String(row.contentId)),
  ]);
  const spent = new Set(entries.map((row) => row.platformContentId));
  const ready = new Set(handoffs.map((row) => row.platformContentId));
  const awaitingRetrieval = contents.filter((row) => !known.has(String(row._id)) && !spent.has(row.platformContentId) && !ready.has(row.platformContentId)).length;
  const counts = {
    waiting_for_budget: sum(BUDGET_OUTCOMES) + (attempts.budget_blocked || 0),
    waiting_for_concurrency: byOutcome.recurring_concurrency_limit || 0,
    media_expired: sum(EXPIRED_OUTCOMES),
    unsupported_duration: sum(DURATION_OUTCOMES),
    insufficient_evidence: insufficient,
    awaiting_authorized_media_retrieval: awaitingRetrieval + (attempts.awaiting_evidence || 0),
  };
  return {
    statuses: Object.keys(DELAYED_LABELS).map((code) => ({ code, label: DELAYED_LABELS[code], count: counts[code] })),
    counts,
    scanTruncated: contents.length >= SCAN_LIMIT,
    mediaRecovery: 'Expired media is never recovered automatically. A new retrieval needs its own explicit authorization.',
    startsRetrieval: false,
  };
}

/**
 * Administrator view of automatic genre classification. Read-only; sanitized (no URLs, paths, payloads or
 * provider text). Financial amounts are included only when the caller holds the view_financials grant.
 */
async function readClassificationStatus(options = {}) {
  const env = options.env || process.env;
  const now = options.now || new Date();
  const includeFinancials = options.includeFinancials === true;
  const [policy, attemptRows, classifiedRows, audioRows, readyHandoffs, recent, authorizations, blockedEntries] = await Promise.all([
    readRecurringStatus({ now }),
    UgcClassificationAttempt.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
    UgcContentClassification.aggregate([
      { $match: { active: true } },
      { $group: { _id: { status: '$status', mode: '$evidenceMode' }, count: { $sum: 1 } } },
    ]),
    UgcContentClassification.aggregate([
      // A reel whose spoken text was received is stored as multimodal; every media-evidence mode carries a transcript state.
      { $match: { active: true, evidenceMode: { $in: ['visual', 'multimodal'] } } },
      { $group: { _id: '$evidenceSupplied.transcript.state', count: { $sum: 1 } } },
    ]),
    UgcMediaHandoff.countDocuments({ status: 'ready', expiresAt: { $gt: now } }),
    UgcClassificationAttempt.find({}).sort({ updatedAt: -1 }).limit(10)
      .select('platform status error.code modelCalled chargeState usageState updatedAt ambiguous').lean(),
    UgcMultimediaAuthorization.find({}).select('code status spentUsd settlement boundContentId').lean(),
    UgcClassificationSpendEntry.countDocuments({ state: 'released', outcomeCode: { $regex: '^recurring_(monthly|daily|transcription)' } }),
  ]);
  const attempts = countBy(attemptRows, 'status');
  const classified = { classified: 0, insufficient_evidence: 0, review_required: 0, other: 0 };
  for (const row of classifiedRows) {
    const status = row._id.status;
    if (status in classified) classified[status] += row.count;
    else classified.other += row.count;
  }
  const audio = countBy(audioRows, 'state');
  const authorityKind = policy && policy.spendable ? 'recurring' : (authorizations.some((a) => a.status === 'active' && !a.boundContentId) ? 'single_use' : 'none');
  const body = {
    automatic: {
      authority: authorityKind,
      spendable: Boolean(policy && policy.spendable) || authorityKind === 'single_use',
      flags: {
        classificationEnabled: classificationEnabled(),
        mediaDownloadEnabled: mediaDownloadEnabled(),
        transcriptionEnabled: transcriptionEnabled(),
        ownerApprovalAcknowledged: env.UGC_MULTIMEDIA_APPROVAL === 'owner-approved',
        emergencyPauseEnvironment: env.UGC_EMERGENCY_PAUSE === 'true',
      },
      emergencyPaused: Boolean((policy && policy.policy && policy.policy.paused) || env.UGC_EMERGENCY_PAUSE === 'true'),
      aiComparison: { runsAutomatically: false, authorizedByClassificationPolicy: false },
    },
    policy: policy && policy.policy
      ? {
        ...policy.policy,
        limits: includeFinancials ? policy.limits : { maxConcurrentJobs: policy.limits.maxConcurrentJobs, maxClassificationRequestsPerDay: policy.limits.maxClassificationRequestsPerDay, maxTranscriptionRequestsPerDay: policy.limits.maxTranscriptionRequestsPerDay, maxDurationSeconds: policy.limits.maxDurationSeconds, maxFrames: policy.limits.maxFrames },
      }
      : null,
    capacity: policy && policy.remaining
      ? {
        authorizedItemsRemaining: policy.remaining.authorizedItems,
        classificationRequestsRemainingToday: policy.remaining.classificationRequestsToday,
        transcriptionRequestsRemainingToday: policy.remaining.transcriptionRequestsToday,
        concurrentSlots: policy.remaining.concurrentSlots,
        inFlight: policy.usage.inFlight,
      }
      : null,
    pipeline: {
      pendingMediaHandoffs: readyHandoffs,
      pendingClassifications: attempts.pending || 0,
      processing: attempts.processing || 0,
      successful: classified.classified + classified.review_required,
      reviewRequired: classified.review_required,
      failed: FAILED.reduce((total, status) => total + (attempts[status] || 0), 0),
      ambiguousSubmissions: (attempts.submission_unknown || 0),
      insufficientEvidence: classified.insufficient_evidence + (attempts.insufficient_evidence || 0),
      budgetBlocked: (attempts.budget_blocked || 0) + blockedEntries,
      attemptsByStatus: attempts,
    },
    delayed: await readDelayedClassification({ now, attempts, insufficient: classified.insufficient_evidence + (attempts.insufficient_evidence || 0) }),
    audioEvidence: {
      transcriptStates: audio,
      withSpokenText: audio.received_text || 0,
      receivedEmpty: audio.received_empty || 0,
      noSpeechRequired: audio.not_required || 0,
      noAudio: audio.not_applicable || 0,
      failedOrMissing: (audio.failed || 0) + (audio.not_attempted || 0),
      // Rows classified before transcript state was recorded have no state at all.
      unrecorded: audio.unknown || 0,
    },
    recentAttempts: recent.map((row) => ({
      platform: row.platform,
      status: row.status,
      errorCode: row.error ? row.error.code || null : null,
      modelCalled: row.modelCalled === true,
      chargeState: row.chargeState || null,
      ambiguous: row.ambiguous === true,
      updatedAt: row.updatedAt,
    })),
    cleanup: policy && policy.cleanup ? policy.cleanup : [],
    legacySingleUse: authorizations.map((auth) => ({
      code: auth.code,
      status: auth.status,
      bound: Boolean(auth.boundContentId),
      ...(includeFinancials ? { spentUsd: auth.spentUsd, unresolvedExposureUsd: auth.settlement ? auth.settlement.unresolvedExposureUsd || 0 : 0 } : {}),
    })),
    providerRequests: 0,
  };
  if (includeFinancials && policy && policy.usage) {
    body.expenditure = { month: policy.usage.month, day: policy.usage.day, remaining: policy.remaining, limits: policy.limits };
  }
  return body;
}

module.exports = { readClassificationStatus };
