'use strict';

const { LIMITS } = require('./limits');

// Official OpenAI docs list gpt-6-luna text rates and image input support.
// The published vision sizing/multiplier table does not currently list gpt-6-luna.
// Closest documented family entry is gpt-5.6-luna at 1.2x. Planning uses a
// conservative 1.46x (≈ +20% over 1.2) until gpt-6-luna is measured live.
const CONSERVATIVE_IMAGE_MULTIPLIER = 1.46;
const CLOSEST_DOCUMENTED_MULTIPLIER = 1.2;
const CLOSEST_DOCUMENTED_FAMILY = 'gpt-5.6-luna';
const PATCH = 32;
const HIGH_DETAIL_PATCH_BUDGET = 2500;
const HIGH_DETAIL_MAX_EDGE = 2048;
const INPUT_USD_PER_MILLION = 0.1;
const CACHED_INPUT_USD_PER_MILLION = 0.01;
const CACHE_WRITE_30M_USD_PER_MILLION = 0.125;
const OUTPUT_USD_PER_MILLION = 0.5;
const MAX_OUTPUT_TOKENS = 1024;
// Default text-input ceiling used only when the real request has not been built yet.
// Fixed instructions plus the strict schema are about 10,000 characters, bounded at 2.4 characters per
// token (about 4,300 tokens), plus evidence text capped per item. Callers with a real request pass
// textTokens from boundedTextTokens(), which is never clamped down.
const TEXT_TOKEN_CEILING = 6500;

function resizeForHighDetail(width, height) {
  const srcW = Math.max(1, Number(width) || LIMITS.maxImageEdge);
  const srcH = Math.max(1, Number(height) || LIMITS.maxImageEdge);
  let scale = Math.min(1, HIGH_DETAIL_MAX_EDGE / Math.max(srcW, srcH));
  let resizedWidth = Math.max(1, Math.floor(srcW * scale));
  let resizedHeight = Math.max(1, Math.floor(srcH * scale));
  let patches = Math.ceil(resizedWidth / PATCH) * Math.ceil(resizedHeight / PATCH);
  if (patches > HIGH_DETAIL_PATCH_BUDGET) {
    const shrink = Math.sqrt((PATCH * PATCH * HIGH_DETAIL_PATCH_BUDGET) / (resizedWidth * resizedHeight));
    resizedWidth = Math.max(1, Math.floor(resizedWidth * shrink));
    resizedHeight = Math.max(1, Math.floor(resizedHeight * shrink));
    patches = Math.ceil(resizedWidth / PATCH) * Math.ceil(resizedHeight / PATCH);
  }
  return { resizedWidth, resizedHeight, patches };
}

function imageTokens(width, height, multiplier = CONSERVATIVE_IMAGE_MULTIPLIER) {
  const resized = resizeForHighDetail(width, height);
  return {
    ...resized,
    tokens: Math.ceil(resized.patches * multiplier),
  };
}

function classificationExposure(input = {}) {
  const images = Math.min(LIMITS.maxFrames, Math.max(0, Number(input.images) || 0));
  const perImage = imageTokens(input.width || LIMITS.maxImageEdge, input.height || LIMITS.maxImageEdge);
  const imageInput = images * perImage.tokens;
  const provided = Number(input.textTokens);
  const textInput = Number.isFinite(provided) && provided > 0 ? Math.ceil(provided) : TEXT_TOKEN_CEILING;
  const inputTokens = imageInput + textInput;
  const expectedUncachedUsd = (inputTokens * INPUT_USD_PER_MILLION) / 1e6;
  const maximumWriteUsd = (inputTokens * CACHE_WRITE_30M_USD_PER_MILLION) / 1e6;
  const outputUsd = (MAX_OUTPUT_TOKENS * OUTPUT_USD_PER_MILLION) / 1e6;
  return {
    images,
    imageInputTokens: imageInput,
    textInputTokens: textInput,
    inputTokens,
    outputTokens: MAX_OUTPUT_TOKENS,
    expectedUsdIfUncached: Number((expectedUncachedUsd + outputUsd).toFixed(6)),
    maximumReservationUsd: Number((maximumWriteUsd + outputUsd).toFixed(6)),
    imageMultiplierVerifiedForGpt6Luna: false,
    planningMultiplier: CONSERVATIVE_IMAGE_MULTIPLIER,
    closestDocumentedMultiplier: CLOSEST_DOCUMENTED_MULTIPLIER,
    closestDocumentedFamily: CLOSEST_DOCUMENTED_FAMILY,
    uncertainty: 'gpt-6-luna is not listed in the official image multiplier table; reservation uses a conservative 1.46x multiplier and assumes every input token could be billed as a 30-minute cache write.',
    rates: {
      uncachedInputUsdPerMillion: INPUT_USD_PER_MILLION,
      cachedInputUsdPerMillion: CACHED_INPUT_USD_PER_MILLION,
      cacheWrite30mUsdPerMillion: CACHE_WRITE_30M_USD_PER_MILLION,
      outputUsdPerMillion: OUTPUT_USD_PER_MILLION,
    },
  };
}

function admitMultimedia(input = {}, env = process.env) {
  const classification = classificationExposure(input);
  const transcriptionUsd = Number(input.transcriptionUsd) || 0;
  const expectedUsd = Number((classification.expectedUsdIfUncached + transcriptionUsd).toFixed(6));
  const maximumUsd = Number((classification.maximumReservationUsd + transcriptionUsd).toFixed(6));
  const configuredCeiling = Number(env.UGC_MULTIMEDIA_MAX_USD);
  const maxExposure = Number.isFinite(configuredCeiling) && configuredCeiling > 0 ? configuredCeiling : 0.0071;
  const keyPresent = Boolean(String(env.UGC_OPENAI_API_KEY || '').trim());
  const enabled = env.UGC_CLASSIFICATION_ENABLED === 'true'
    && env.UGC_MEDIA_DOWNLOAD_ENABLED === 'true';
  const approved = env.UGC_MULTIMEDIA_APPROVAL === 'owner-approved';
  const blocked = input.blocked === true
    || env.UGC_EMERGENCY_PAUSE === 'true'
    || env.UGC_GEMINI_BATCH_ENABLED === 'true'
    || env.UGC_PROVIDER_FALLBACK_ENABLED === 'true';
  const underCeiling = maximumUsd <= maxExposure + 1e-9;
  const quota = Number(env.UGC_MULTIMEDIA_QUOTA);
  const quotaOk = !Number.isFinite(quota) || quota < 0 || quota > 0;
  const admitted = enabled && approved && keyPresent && underCeiling && !blocked && quotaOk;
  return {
    admitted,
    liveSubmission: admitted ? 'enabled' : 'disabled',
    purchases: false,
    recurring: false,
    monthlyPlanningAuthorized: false,
    classification,
    transcriptionUsd,
    expectedUsd,
    maximumUsd,
    configuredMaxExposureUsd: maxExposure,
    multimediaQuota: Number.isFinite(quota) ? quota : null,
    message: admitted
      ? 'Multimedia env admission is open under the configured ceiling. Live execution still requires an active production-bound Mongo multimedia authorization.'
      : 'Multimedia classification and transcription stay closed until UGC_MULTIMEDIA_APPROVAL=owner-approved, download/classification flags, UGC_OPENAI_API_KEY, and the ceiling are satisfied.',
    boundAuthorizationRequired: true,
  };
}

module.exports = {
  CONSERVATIVE_IMAGE_MULTIPLIER,
  CLOSEST_DOCUMENTED_MULTIPLIER,
  CLOSEST_DOCUMENTED_FAMILY,
  imageTokens,
  classificationExposure,
  admitMultimedia,
};
