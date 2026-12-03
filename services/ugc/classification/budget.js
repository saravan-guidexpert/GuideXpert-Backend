'use strict';

// Preserved internal planning reservation from the stopped Phase 4B.1 text check.
// This is not a confirmed Google charge. actualBilledUsd stays null.
const PRESERVED_INTERNAL_RESERVATION_USD = 0.025821;

const LIVE_APPROVAL_REQUEST = [
  'Approve one live Gemini text classification request. Do not execute this text.',
  'Model: gemini-3.6-flash.',
  'Request count: 1.',
  'Endpoint: POST https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent.',
  'Input: one stored text evidence bundle (caption, title, description, hashtags already stored). No video. No image download. No audio. No transcript fetch. No YouTube URL. No retry.',
  'Maximum output tokens: 512. Thinking level: MINIMAL. Deadline: 45 seconds.',
  'Bounded tokens: input is the stored text only; output is capped at 512 tokens.',
  'UGC_CLASSIFICATION_ENABLED stays false except for this single approved call, and a non-200 response is not repeated.',
  'The preserved internal reservation of $0.025821 is not a confirmed provider charge. actualBilledUsd is null. No additional paid expenditure is authorized by this request.',
].join(' ');

const { estimateUsd, MAX_INPUT_TOKENS, MAX_OUTPUT_TOKENS, syntheticApproval } = require('./openai');

const MONTHLY_PLANNING_INR = 150;
const DEFAULT_MAX_EXPOSURE_USD = 0.000712;

function admitClassification(input = {}, env = process.env) {
  const ceiling = estimateUsd(MAX_INPUT_TOKENS, MAX_OUTPUT_TOKENS);
  const configuredCeiling = Number(env.UGC_CLASSIFICATION_MAX_USD);
  const maxExposure = Number.isFinite(configuredCeiling) && configuredCeiling > 0
    ? configuredCeiling
    : DEFAULT_MAX_EXPOSURE_USD;
  const keyPresent = Boolean(String(env.UGC_OPENAI_API_KEY || '').trim());
  const enabled = env.UGC_CLASSIFICATION_ENABLED === 'true';
  const approved = env.UGC_CLASSIFICATION_APPROVAL === 'owner-approved'
    || env.UGC_MULTIMEDIA_APPROVAL === 'owner-approved';
  const blocked = input.blocked === true
    || env.UGC_EMERGENCY_PAUSE === 'true'
    || env.UGC_GEMINI_BATCH_ENABLED === 'true'
    || env.UGC_PROVIDER_FALLBACK_ENABLED === 'true';
  const underCeiling = ceiling <= maxExposure + 1e-9;
  const admitted = enabled && approved && keyPresent && underCeiling && !blocked;

  return {
    admitted,
    liveSubmission: admitted ? 'enabled' : 'disabled',
    provider: 'openai',
    model: env.UGC_OPENAI_MODEL || 'gpt-6-luna',
    keyVariable: 'UGC_OPENAI_API_KEY',
    fallbackToSharedKey: false,
    estimateUsd: ceiling,
    maxAuthorizedExposureUsd: admitted ? maxExposure : null,
    actualUsageUsd: null,
    actualBilledUsd: null,
    freeTierQuota: 'unknown',
    pendingReservationsUsd: PRESERVED_INTERNAL_RESERVATION_USD,
    unknownCharge: true,
    confirmedProviderCharge: false,
    providerSpendingGuarantee: false,
    monthlyPlanningInr: MONTHLY_PLANNING_INR,
    monthlyPlanningAuthorized: false,
    blocked,
    message: admitted
      ? 'Live OpenAI classification is admitted under the configured ceiling. Gemini stays inactive. Automatic reclassification stays off.'
      : 'Live OpenAI classification is disabled until UGC_CLASSIFICATION_ENABLED=true, an owner approval ack, UGC_OPENAI_API_KEY, and the exposure ceiling are satisfied. Gemini stays inactive.',
  };
}

function versionBumpPlan() {
  return {
    reclassifyExisting: false,
    scanned: 0,
    reason: 'A taxonomy, prompt, or model version change applies only when a new attempt is enqueued. Stored classifications stay in place.',
  };
}

module.exports = {
  PRESERVED_INTERNAL_RESERVATION_USD,
  LIVE_APPROVAL_REQUEST,
  MONTHLY_PLANNING_INR,
  DEFAULT_MAX_EXPOSURE_USD,
  admitClassification,
  versionBumpPlan,
  syntheticApproval,
};
