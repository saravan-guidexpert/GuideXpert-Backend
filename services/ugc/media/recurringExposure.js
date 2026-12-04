'use strict';

const { boundedTextTokens } = require('../classification/openai');
const { buildEvidencePackage } = require('./packageEvidence');
const { classificationExposure } = require('./cost');
const { estimateTranscriptionUsd } = require('./transcribe');
const { LIMITS, WORST_CASE_STILL } = require('./limits');

/**
 * Worst-case request exposure for one Instagram item, built from the real prompt, the real response schema,
 * the real evidence caps and the real output allowance. Pure: nothing is fetched or submitted.
 *
 * The image token figure rests on a planning multiplier that is NOT verified for gpt-6-luna, and every input
 * token is priced as a 30-minute cache write. The result is a conservative planning bound used to refuse items
 * before any paid submission. It is not a provider-enforced billing limit.
 */

const MAX_CAPTION_CHARS = 2200; // Instagram's own caption limit
const MAX_HASHTAGS = 30;

function worstCaption() {
  const tags = Array.from({ length: MAX_HASHTAGS }, (_, index) => `#worstcasetag${index}`).join(' ');
  return `${'a'.repeat(MAX_CAPTION_CHARS - tags.length - 1)} ${tags}`;
}

function evidenceFor({ contentType, frames, slides, speech }) {
  const framePlans = Array.from({ length: frames }, (_, index) => ({ timestampSeconds: Number(((index + 1) * 11.111).toFixed(3)) }));
  const slidePlans = Array.from({ length: slides }, (_, index) => ({ id: `image:${index}`, file: null, kind: 'image' }));
  return buildEvidencePackage({
    platform: 'instagram',
    platformContentId: 'worst-case',
    caption: worstCaption(),
    contentType,
    frames: framePlans,
    slides: slidePlans,
    slidesKnown: slides,
    transcript: speech ? 'x'.repeat(5000) : null,
    transcriptionState: speech ? 'received_text' : 'not_applicable',
    audio: { present: Boolean(speech), speechLikely: Boolean(speech) },
  }).evidence;
}

function worstCaseItem({ kind, durationSeconds = 0, frames = 0, slides = 0, speech = false, maxPerContentUsd, dimensions = WORST_CASE_STILL }) {
  const contentType = kind === 'reel' ? 'reel' : kind;
  const evidence = evidenceFor({ contentType, frames, slides, speech });
  const images = Math.min(LIMITS.maxFrames, frames + slides);
  const textTokens = boundedTextTokens(evidence, { images, reserveTranscript: speech });
  const classification = classificationExposure({ images, width: dimensions.width, height: dimensions.height, textTokens });
  const transcription = speech ? estimateTranscriptionUsd(durationSeconds) : { maximumUsd: 0, billedMinutes: 0, usdPerMinute: null };
  const totalUsd = Number((classification.maximumReservationUsd + transcription.maximumUsd).toFixed(6));
  const ceiling = Number(maxPerContentUsd) || null;
  return {
    kind,
    durationSeconds: durationSeconds || null,
    images,
    imageDimensions: images ? { width: dimensions.width, height: dimensions.height } : null,
    imageInputTokens: classification.imageInputTokens,
    textInputTokens: classification.textInputTokens,
    inputTokens: classification.inputTokens,
    outputTokenAllowance: classification.outputTokens,
    classificationUsd: classification.maximumReservationUsd,
    transcriptionUsd: transcription.maximumUsd,
    transcriptionBilledMinutes: transcription.billedMinutes || 0,
    totalUsd,
    ceilingUsd: ceiling,
    fitsCeiling: ceiling == null ? null : totalUsd <= ceiling + 1e-9,
    headroomUsd: ceiling == null ? null : Number((ceiling - totalUsd).toFixed(6)),
    imageMultiplierVerified: false,
  };
}

/** The three shapes the recurring policy admits, at the policy's own bounds. */
function recurringWorstCases({ maxDurationSeconds = 60, maxFrames = 4, maxPerContentUsd } = {}) {
  return {
    speechReel: worstCaseItem({ kind: 'reel', durationSeconds: maxDurationSeconds, frames: maxFrames, speech: true, maxPerContentUsd }),
    silentReel: worstCaseItem({ kind: 'reel', durationSeconds: maxDurationSeconds, frames: maxFrames, speech: false, maxPerContentUsd }),
    singleImage: worstCaseItem({ kind: 'image', slides: 1, maxPerContentUsd }),
    carousel: worstCaseItem({ kind: 'carousel', slides: LIMITS.maxCarouselSlides, maxPerContentUsd }),
    // For contrast only: the default frame plan for a 31 to 60 second reel is six frames, which the policy's four-frame cap prevents.
    speechReelAtDefaultSixFrames: worstCaseItem({ kind: 'reel', durationSeconds: maxDurationSeconds, frames: 6, speech: true, maxPerContentUsd }),
  };
}

module.exports = { MAX_CAPTION_CHARS, worstCaseItem, recurringWorstCases };
