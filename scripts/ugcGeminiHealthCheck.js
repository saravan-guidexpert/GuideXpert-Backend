'use strict';

const fs = require('fs');
const path = require('path');
const { buildEvidence } = require('../services/ugc/classification/evidence');
const { buildPrompt, SYSTEM_PROMPT } = require('../services/ugc/classification/prompt');
const { parseClassification, validateClassification } = require('../services/ugc/classification/validate');
const {
  CLASSIFICATION_OUTCOMES,
  OUTPUT_SCHEMA_VERSION,
  PRESENTATION_STYLES,
  PROMOTIONAL_INTENTS,
  TAXONOMY_VERSION,
  UNCLASSIFIED,
  genreIds,
} = require('../services/ugc/classification/taxonomy');
const { classifyProviderError } = require('../feasibility/gemini/errors');
const { reconcileUsage } = require('../feasibility/gemini/cost');
const { sanitizeError } = require('../services/ugc/execution/sanitize');

const APPROVED_MODEL = 'gemini-3.6-flash';
const APPROVED_KEY_SUFFIX = 'k7WQ';
const APPROVAL_TOKEN = 'phase-4b1-gemini-3.6-flash-text-once';
const ATTEMPT_ID = 'phase-4b1-text-once';
const ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent';
const DEADLINE_MS = 45000;
const MAX_OUTPUT_TOKENS = 512;
const CAPTION = 'A person explains how a for-loop works and writes three lines of Python on a whiteboard.';
const PRESERVED_LEDGER = {
  reservedUsd: 0.025821,
  remainingUsd: 0.974179,
  actualBilledUsd: null,
};

const EXPECTED = {
  primaryGenre: 'technology_ai',
  secondaryGenres: ['education_learning'],
  presentationStyle: 'tutorial',
  evidenceMode: 'metadata_only',
  evidenceReference: 'caption',
  modelId: APPROVED_MODEL,
};

function defaultLockPath() {
  return path.join(__dirname, '..', '.ugc-validation', 'gemini-text-health-4b1.json');
}

function readConfig(env) {
  const model = typeof env.UGC_GEMINI_MODEL === 'string' ? env.UGC_GEMINI_MODEL.trim() : '';
  const flag = typeof env.UGC_CLASSIFICATION_ENABLED === 'string' ? env.UGC_CLASSIFICATION_ENABLED.trim() : '';
  const key = typeof env.GEMINI_API_KEY === 'string' ? env.GEMINI_API_KEY.trim() : '';
  return {
    model,
    classificationEnabled: flag,
    keySuffix: key.length >= 4 ? key.slice(-4) : '',
    keyPresent: key.length > 4,
  };
}

function verifyConfiguration(env) {
  const config = readConfig(env);
  const errors = [];
  if (config.model !== APPROVED_MODEL) errors.push('model_not_approved');
  if (!config.keyPresent || config.keySuffix !== APPROVED_KEY_SUFFIX) errors.push('api_key_suffix_not_approved');
  if (config.classificationEnabled !== 'false') errors.push('classification_flag_not_disabled');
  return { ok: errors.length === 0, errors, config: { model: config.model, keySuffix: config.keySuffix, classificationEnabled: config.classificationEnabled } };
}

function healthEvidence() {
  return buildEvidence({
    platform: 'youtube',
    platformContentId: 'synthetic-health-4b1',
    caption: CAPTION,
    source: 'synthetic',
  });
}

function responseSchema() {
  const genreEnum = [...genreIds(), UNCLASSIFIED.id];
  return {
    type: 'object',
    additionalProperties: false,
    required: [
      'schemaVersion',
      'taxonomyVersion',
      'promptVersion',
      'modelId',
      'status',
      'primaryGenre',
      'secondaryGenres',
      'presentationStyle',
      'promotionalIntent',
      'sponsorshipIndicators',
      'explanation',
      'evidenceReferences',
      'abstained',
    ],
    properties: {
      schemaVersion: { type: 'string', enum: [OUTPUT_SCHEMA_VERSION] },
      taxonomyVersion: { type: 'string', enum: [TAXONOMY_VERSION] },
      promptVersion: { type: 'string', enum: ['ugc-genre-prompt-1'] },
      modelId: { type: 'string', enum: [APPROVED_MODEL] },
      status: { type: 'string', enum: CLASSIFICATION_OUTCOMES },
      primaryGenre: { type: 'string', enum: genreEnum },
      secondaryGenres: { type: 'array', maxItems: 3, items: { type: 'string', enum: genreIds() } },
      presentationStyle: { type: 'string', enum: PRESENTATION_STYLES },
      promotionalIntent: { type: 'string', enum: PROMOTIONAL_INTENTS },
      sponsorshipIndicators: { type: 'array', maxItems: 8, items: { type: 'string' } },
      explanation: { type: 'string' },
      evidenceReferences: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'kind'],
          properties: {
            id: { type: 'string' },
            kind: { type: 'string' },
          },
        },
      },
      abstained: { type: 'boolean' },
      modelConfidence: { type: ['number', 'null'] },
    },
  };
}

function buildRequestBody(evidence) {
  const prompt = buildPrompt(evidence);
  return {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents: [{ role: 'user', parts: [{ text: JSON.stringify(prompt.user) }] }],
    generationConfig: {
      thinkingConfig: { thinkingLevel: 'MINIMAL' },
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      responseMimeType: 'application/json',
      responseJsonSchema: responseSchema(),
    },
  };
}

function compareExpectation(output) {
  const mismatches = [];
  const secondary = Array.isArray(output.secondaryGenres) ? output.secondaryGenres : [];
  const references = Array.isArray(output.evidenceReferences) ? output.evidenceReferences : [];
  if (output.primaryGenre !== EXPECTED.primaryGenre) mismatches.push('primaryGenre');
  if (secondary.length !== 1 || secondary[0] !== EXPECTED.secondaryGenres[0]) mismatches.push('secondaryGenres');
  if (output.presentationStyle !== EXPECTED.presentationStyle) mismatches.push('presentationStyle');
  if (output.modelId !== EXPECTED.modelId) mismatches.push('modelId');
  if (output.status !== 'classified' || output.abstained !== false) mismatches.push('status');
  if (!references.some((reference) => reference && reference.id === EXPECTED.evidenceReference)) mismatches.push('evidenceReferences');
  return { matched: mismatches.length === 0, mismatches, expected: EXPECTED, actual: output };
}

function usageReport(usage) {
  const reconciled = reconcileUsage(usage, '2026-12-02');
  return {
    inputTokens: usage && usage.promptTokenCount != null ? usage.promptTokenCount : null,
    outputTokens: usage && usage.candidatesTokenCount != null ? usage.candidatesTokenCount : null,
    thinkingTokens: usage && usage.thoughtsTokenCount != null ? usage.thoughtsTokenCount : null,
    totalTokens: usage && usage.totalTokenCount != null ? usage.totalTokenCount : null,
    usageMetadata: usage || null,
    reconciled: reconciled.ok ? {
      estimatedUsd: reconciled.estimatedUsd,
      actualBilledUsd: null,
      billingVerified: false,
    } : { ok: false, reason: reconciled.reason || 'usage_absent' },
  };
}

function financialRecord(usage) {
  const report = usageReport(usage);
  return {
    preservedLedger: PRESERVED_LEDGER,
    thisAttempt: {
      attemptId: ATTEMPT_ID,
      estimatedUsd: report.reconciled && report.reconciled.estimatedUsd != null ? report.reconciled.estimatedUsd : null,
      estimateBasis: 'paid_list_rate_if_usage_reconciles_not_a_bill',
      actualBilledUsd: null,
      billingVerified: false,
      freeTierExpectedInr: 0,
      billingEvidence: 'owner_reported_free_tier_on_2026-12-02_not_an_invoice',
    },
  };
}

function claimLock(lockPath, record) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const handle = fs.openSync(lockPath, 'wx');
  try {
    fs.writeFileSync(handle, JSON.stringify(record, null, 2));
  } finally {
    fs.closeSync(handle);
  }
}

function writeLock(lockPath, record) {
  fs.writeFileSync(lockPath, JSON.stringify(record, null, 2));
}

function providerFailure(status, bodyText, secret) {
  let message = 'The provider request failed.';
  let providerErrorType = null;
  if (bodyText) {
    try {
      const parsed = JSON.parse(bodyText);
      message = parsed && parsed.error && parsed.error.message ? String(parsed.error.message) : message;
      providerErrorType = parsed && parsed.error && (parsed.error.status || parsed.error.code) ? String(parsed.error.status || parsed.error.code) : null;
    } catch {
      message = 'The provider returned a non-JSON error body.';
    }
  }
  const classified = classifyProviderError({ status, message });
  return sanitizeError({
    code: classified.code,
    message,
    httpStatus: status,
    providerErrorType,
    retryable: false,
    submission: status ? 'rejected' : 'ambiguous',
  }, [secret]);
}

function extractCandidate(payload) {
  const candidate = payload && Array.isArray(payload.candidates) ? payload.candidates[0] : null;
  const parts = candidate && candidate.content && Array.isArray(candidate.content.parts) ? candidate.content.parts : [];
  const text = parts.map((part) => (part && typeof part.text === 'string' ? part.text : '')).join('');
  return {
    text,
    finishReason: candidate && candidate.finishReason ? candidate.finishReason : null,
    modelVersion: payload && (payload.modelVersion || payload.responseId) ? payload.modelVersion || null : null,
    usage: payload && payload.usageMetadata ? payload.usageMetadata : null,
  };
}

async function defaultTransport(request, deadlineMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deadlineMs);
  const started = Date.now();
  try {
    const response = await fetch(request.url, {
      method: 'POST',
      headers: request.headers,
      body: request.body,
      signal: controller.signal,
    });
    const bodyText = await response.text();
    return { status: response.status, bodyText, latencyMs: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

function baseReport(config, evidence, body) {
  return {
    phase: '4b1',
    attemptId: ATTEMPT_ID,
    mode: 'dry-run',
    executed: false,
    model: APPROVED_MODEL,
    endpoint: ENDPOINT,
    deadlineMs: DEADLINE_MS,
    maxOutputTokens: MAX_OUTPUT_TOKENS,
    thinkingLevel: 'MINIMAL',
    tools: null,
    grounding: null,
    keySuffix: config.keySuffix,
    classificationEnabled: config.classificationEnabled,
    evidenceMode: evidence.mode,
    caption: CAPTION,
    expected: EXPECTED,
    request: body,
    preservedLedger: PRESERVED_LEDGER,
    approvalToken: APPROVAL_TOKEN,
  };
}

async function runHealthCheck(options = {}) {
  const env = options.env || {};
  const verified = verifyConfiguration(env);
  if (!verified.ok) {
    return { ok: false, executed: false, code: 'configuration_rejected', errors: verified.errors, config: verified.config };
  }
  const built = healthEvidence();
  if (!built.ok || built.evidence.mode !== EXPECTED.evidenceMode) {
    return { ok: false, executed: false, code: 'evidence_rejected', errors: [built.code || 'evidence_mode'] };
  }
  const body = buildRequestBody(built.evidence);
  const report = baseReport(verified.config, built.evidence, body);
  if (options.execute !== true) return { ok: true, ...report };

  if (options.approval !== APPROVAL_TOKEN) {
    return { ok: false, executed: false, code: 'approval_required', errors: ['missing_or_incorrect_approval'] };
  }
  const secret = String(env.GEMINI_API_KEY || '');
  const lockPath = options.lockPath || defaultLockPath();
  const startedAt = (options.now ? options.now() : new Date()).toISOString();
  try {
    claimLock(lockPath, {
      attemptId: ATTEMPT_ID,
      model: APPROVED_MODEL,
      status: 'submitted',
      startedAt,
      actualBilledUsd: null,
      preservedLedger: PRESERVED_LEDGER,
    });
  } catch (error) {
    if (error && error.code === 'EEXIST') {
      return { ok: false, executed: false, code: 'duplicate_execution', errors: ['attempt_already_submitted'] };
    }
    throw error;
  }

  const transport = options.transport || defaultTransport;
  const deadlineMs = options.deadlineMs == null ? DEADLINE_MS : options.deadlineMs;
  let http;
  let timer;
  try {
    http = await new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        const error = new Error('The classification deadline elapsed.');
        error.name = 'AbortError';
        error.code = 'timeout';
        reject(error);
      }, deadlineMs);
      Promise.resolve(transport({
        url: ENDPOINT,
        headers: { 'content-type': 'application/json', 'x-goog-api-key': secret },
        body: JSON.stringify(body),
      }, deadlineMs)).then((result) => {
        clearTimeout(timer);
        resolve(result);
      }, (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
  } catch (error) {
    if (timer) clearTimeout(timer);
    const timedOut = error && (error.name === 'AbortError' || error.code === 'timeout');
    const ambiguous = sanitizeError({
      code: timedOut ? 'timeout' : 'ambiguous_completion',
      message: timedOut ? 'The classification deadline elapsed.' : (error && error.message) || 'The request ended without an HTTP status.',
      retryable: false,
      submission: 'ambiguous',
    }, [secret]);
    writeLock(lockPath, { attemptId: ATTEMPT_ID, model: APPROVED_MODEL, status: 'ambiguous', startedAt, error: ambiguous, actualBilledUsd: null, preservedLedger: PRESERVED_LEDGER });
    return { ok: false, executed: true, repeated: false, code: ambiguous.code, submission: 'ambiguous', error: ambiguous, financial: financialRecord(null) };
  }

  const status = Number(http && http.status);
  const bodyText = http && typeof http.bodyText === 'string' ? http.bodyText : '';
  const latencyMs = http && Number.isFinite(http.latencyMs) ? http.latencyMs : null;
  if (!status || !bodyText.trim()) {
    const error = providerFailure(status || null, bodyText, secret);
    error.submission = status ? 'rejected' : 'ambiguous';
    const lockStatus = error.submission === 'ambiguous' ? 'ambiguous' : 'stopped';
    writeLock(lockPath, { attemptId: ATTEMPT_ID, model: APPROVED_MODEL, status: lockStatus, startedAt, httpStatus: status || null, latencyMs, error, actualBilledUsd: null, preservedLedger: PRESERVED_LEDGER });
    return { ok: false, executed: true, repeated: false, code: status ? 'empty_response' : 'ambiguous_submission', httpStatus: status || null, latencyMs, submission: error.submission, error, financial: financialRecord(null) };
  }
  if (status === 503 || status === 429 || status < 200 || status >= 300) {
    const error = providerFailure(status, bodyText, secret);
    writeLock(lockPath, { attemptId: ATTEMPT_ID, model: APPROVED_MODEL, status: 'stopped', startedAt, httpStatus: status, latencyMs, error, actualBilledUsd: null, preservedLedger: PRESERVED_LEDGER });
    return { ok: false, executed: true, repeated: false, code: error.code, httpStatus: status, latencyMs, submission: 'rejected', error, financial: financialRecord(null) };
  }

  let payload;
  try {
    payload = JSON.parse(bodyText);
  } catch {
    const error = sanitizeError({ code: 'invalid_json', message: 'The provider response was not JSON.', httpStatus: status, retryable: false, submission: 'rejected' }, [secret]);
    writeLock(lockPath, { attemptId: ATTEMPT_ID, model: APPROVED_MODEL, status: 'stopped', startedAt, httpStatus: status, latencyMs, error, actualBilledUsd: null, preservedLedger: PRESERVED_LEDGER });
    return { ok: false, executed: true, repeated: false, code: 'invalid_json', httpStatus: status, latencyMs, error, financial: financialRecord(null) };
  }
  const candidate = extractCandidate(payload);
  const parsed = candidate.text.trim() ? parseClassification(candidate.text) : { ok: false, errors: ['empty_response'] };
  const validated = parsed.ok ? validateClassification(JSON.parse(candidate.text), built.evidence) : parsed;
  if (!validated.ok) {
    const code = !candidate.text.trim() || validated.errors.includes('empty_response')
      ? 'empty_response'
      : (validated.errors.includes('invalid_json') ? 'invalid_json' : 'invalid_classification');
    const error = sanitizeError({
      code,
      message: code === 'empty_response'
        ? 'The provider returned no classification text.'
        : `Classification validation failed: ${(validated.errors || []).join(', ')}`,
      httpStatus: status,
      retryable: false,
      submission: 'rejected',
    }, [secret]);
    writeLock(lockPath, { attemptId: ATTEMPT_ID, model: APPROVED_MODEL, status: 'stopped', startedAt, httpStatus: status, latencyMs, error, actualBilledUsd: null, preservedLedger: PRESERVED_LEDGER });
    return {
      ok: false,
      executed: true,
      repeated: false,
      code: error.code,
      httpStatus: status,
      latencyMs,
      finishReason: candidate.finishReason,
      modelVersion: candidate.modelVersion,
      usage: usageReport(candidate.usage),
      validation: validated,
      error,
      financial: financialRecord(candidate.usage),
    };
  }
  const output = JSON.parse(candidate.text);
  const expectation = compareExpectation(output);
  writeLock(lockPath, {
    attemptId: ATTEMPT_ID,
    model: APPROVED_MODEL,
    status: 'completed',
    startedAt,
    httpStatus: status,
    latencyMs,
    finishReason: candidate.finishReason,
    modelVersion: candidate.modelVersion,
    expectationMatched: expectation.matched,
    actualBilledUsd: null,
    preservedLedger: PRESERVED_LEDGER,
  });
  return {
    ok: true,
    executed: true,
    repeated: false,
    mode: 'execute',
    httpStatus: status,
    latencyMs,
    modelVersion: candidate.modelVersion,
    finishReason: candidate.finishReason,
    usage: usageReport(candidate.usage),
    classification: output,
    validation: { ok: true, errors: [] },
    expectation,
    financial: financialRecord(candidate.usage),
  };
}

function redact(report, secret) {
  let text = JSON.stringify(report, null, 2);
  if (typeof secret === 'string' && secret.length >= 8) text = text.split(secret).join('[redacted]');
  return text;
}

function parseArgs(argv) {
  const args = { execute: false, approval: null };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--execute') args.execute = true;
    else if (token === '--approve') args.approval = argv[index + 1] || '';
    else if (token.startsWith('--approve=')) args.approval = token.slice('--approve='.length);
  }
  return args;
}

async function main(argv = process.argv.slice(2)) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
  const args = parseArgs(argv);
  const report = await runHealthCheck({ env: process.env, execute: args.execute, approval: args.approval });
  process.stdout.write(`${redact(report, process.env.GEMINI_API_KEY)}\n`);
  if (!report.ok) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((error) => {
    const sanitized = sanitizeError(error, [process.env.GEMINI_API_KEY]);
    process.stdout.write(`${JSON.stringify({ ok: false, code: 'health_check_failed', error: sanitized }, null, 2)}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  APPROVAL_TOKEN,
  APPROVED_KEY_SUFFIX,
  APPROVED_MODEL,
  ATTEMPT_ID,
  CAPTION,
  EXPECTED,
  PRESERVED_LEDGER,
  buildRequestBody,
  compareExpectation,
  healthEvidence,
  parseArgs,
  runHealthCheck,
  verifyConfiguration,
};
