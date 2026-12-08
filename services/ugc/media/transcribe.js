'use strict';

const { hostedSideEffectsBlocked } = require('../../../config/deploymentRuntime');

const fs = require('fs');
const { transcriptionEnabled } = require('../classification/switches');
const path = require('path');
const { LIMITS } = require('./limits');

const MODEL_ID = 'gpt-transcribe';
const ENDPOINT = 'https://api.openai.com/v1/audio/transcriptions';
const USD_PER_MINUTE = 0.0045;
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

function estimateTranscriptionUsd(durationSeconds) {
  const seconds = Math.max(0, Number(durationSeconds) || 0);
  if (seconds > LIMITS.maxDurationSeconds) return { ok: false, code: 'duration_exceeds_limit' };
  const billedMinutes = Math.ceil(seconds / 60);
  return {
    ok: true,
    model: MODEL_ID,
    usdPerMinute: USD_PER_MINUTE,
    billedMinutes,
    maximumUsd: Number((billedMinutes * USD_PER_MINUTE).toFixed(6)),
    pricingVerified: true,
    partialMinuteMayBillAsWholeMinute: true,
  };
}

/** Keeps only numeric usage fields the provider reported; never persists content. */
function sanitizeProviderUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const out = {};
  for (const key of ['seconds', 'input_tokens', 'output_tokens', 'total_tokens']) {
    if (Number.isFinite(Number(usage[key]))) out[key] = Number(usage[key]);
  }
  if (typeof usage.type === 'string') out.type = usage.type.slice(0, 20);
  return Object.keys(out).length ? out : null;
}

async function transcribeAudio(file, options = {}) {
  const env = options.env || process.env;
  const estimate = estimateTranscriptionUsd(options.durationSeconds);
  if (!estimate.ok) return { ...estimate, submitted: false };
  if (!file || !fs.existsSync(file)) return { ok: false, code: 'audio_missing', submitted: false };
  const size = fs.statSync(file).size;
  if (size > MAX_AUDIO_BYTES) return { ok: false, code: 'audio_too_large', submitted: false };
  if (hostedSideEffectsBlocked(env) || !transcriptionEnabled() || options.approvedTranscription !== true) {
    return {
      ok: false,
      code: 'transcription_disabled',
      submitted: false,
      model: MODEL_ID,
      endpoint: ENDPOINT,
      estimate,
      credential: String(env.UGC_OPENAI_API_KEY || '').trim() ? 'UGC_OPENAI_API_KEY' : 'missing',
    };
  }
  const key = String(env.UGC_OPENAI_API_KEY || '').trim();
  if (!key) {
    return { ok: false, code: 'openai_key_missing', submitted: false, model: MODEL_ID, estimate };
  }
  if (typeof options.transcribe === 'function') {
    return options.transcribe(file, { ...options, estimate, model: MODEL_ID, endpoint: ENDPOINT });
  }
  const fetchImpl = options.fetch || globalThis.fetch;
  if (typeof fetchImpl !== 'function' || typeof FormData === 'undefined' || typeof Blob === 'undefined') {
    return { ok: false, code: 'transcription_runtime_unavailable', submitted: false, model: MODEL_ID, estimate };
  }
  const bytes = fs.readFileSync(file);
  const form = new FormData();
  form.append('file', new Blob([bytes]), path.basename(file) || 'audio.mp3');
  // The requested model must be the approved and priced model recorded in the ledger.
  form.append('model', MODEL_ID);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.deadlineMs || 45000);
  try {
    const response = await fetchImpl(ENDPOINT, {
      method: 'POST',
      signal: controller.signal,
      headers: { Authorization: `Bearer ${key}` },
      body: form,
    });
    const raw = await response.text();
    let body = null;
    try { body = JSON.parse(raw); } catch { body = null; }
    const base = { submitted: true, model: MODEL_ID, estimate, httpStatus: response.status };
    if (!response.ok) {
      // The provider answered before processing (rate limit or brief outage). Nothing was billed and nothing was
      // transcribed, so the caller defers the post instead of classifying it without its audio.
      if ([429, 502, 503].includes(response.status)) {
        const seconds = Number(response.headers && typeof response.headers.get === 'function' ? response.headers.get('retry-after') : null);
        return {
          ...base,
          submitted: false,
          ok: false,
          code: response.status === 429 ? 'rate_limited' : 'provider_unavailable',
          state: 'failed',
          failure: 'http_error',
          transient: true,
          retryAfterMs: Number.isFinite(seconds) && seconds > 0 ? Math.min(60 * 60 * 1000, Math.ceil(seconds * 1000)) : 60 * 1000,
        };
      }
      return { ...base, ok: false, code: 'provider_failure', state: 'failed', failure: 'http_error' };
    }
    if (!body) return { ...base, ok: false, code: 'provider_failure', state: 'failed', failure: 'response_not_json' };
    if (typeof body.text !== 'string') return { ...base, ok: false, code: 'provider_failure', state: 'failed', failure: 'text_field_missing' };
    const text = body.text.replace(/\s+/g, ' ').trim().slice(0, 8000);
    return {
      ...base,
      ok: true,
      endpoint: ENDPOINT,
      // A successful but empty result is a distinct, billed outcome: no speech text was returned.
      state: text ? 'received_text' : 'received_empty',
      text,
      chars: text.length,
      providerUsage: sanitizeProviderUsage(body.usage),
    };
  } catch (err) {
    const aborted = err && (err.name === 'AbortError' || err.code === 'ABORT_ERR');
    return {
      ok: false,
      code: aborted ? 'timeout' : 'submission_unknown',
      state: 'failed',
      failure: aborted ? 'timeout' : 'submission_unknown',
      submitted: true,
      model: MODEL_ID,
      estimate,
    };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  MODEL_ID,
  ENDPOINT,
  USD_PER_MINUTE,
  MAX_AUDIO_BYTES,
  estimateTranscriptionUsd,
  transcribeAudio,
};
