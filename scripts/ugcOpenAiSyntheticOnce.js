'use strict';

const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const { buildEvidence } = require('../services/ugc/classification/evidence');
const { validateClassification } = require('../services/ugc/classification/validate');
const {
  ENDPOINT,
  INPUT_USD_PER_MILLION,
  MAX_INPUT_TOKENS,
  MAX_OUTPUT_TOKENS,
  MODEL_ID,
  OUTPUT_USD_PER_MILLION,
  SINGLE_USE_APPROVAL,
  SYNTHETIC_INPUT,
  buildResponsesRequest,
  classificationKey,
  classifyWithOpenAI,
  estimateUsd,
} = require('../services/ugc/classification/openai');

const BACKUP = '/Users/venkatesh/Library/Application Support/Cursor/Backups/0d2c6cefab4f333ea643572f44d1d9a7/file/-39d1d967';
const ENV_PATH = path.join(__dirname, '../.env');
const RECORD_PATH = path.join(__dirname, '../.ugc-validation/openai-synthetic-classification.json');

function envValue(text, name) {
  const line = text.split(/\n/).find((item) => item.startsWith(`${name}=`));
  return line ? line.slice(name.length + 1).trim() : '';
}

function persistDedicatedKey() {
  const saved = fs.readFileSync(ENV_PATH, 'utf8');
  if (saved.includes('\nUGC_OPENAI_API_KEY=') || saved.startsWith('UGC_OPENAI_API_KEY=')) {
    return { wrote: false };
  }
  const buffer = fs.readFileSync(BACKUP, 'utf8');
  const key = envValue(buffer, 'UGC_OPENAI_API_KEY');
  const model = envValue(buffer, 'UGC_OPENAI_MODEL');
  const provider = envValue(buffer, 'UGC_CLASSIFICATION_PROVIDER');
  if (!key.endsWith('booA') || model !== 'gpt-6-luna' || provider !== 'openai') {
    throw new Error('The unsaved classification settings did not match the approved key.');
  }
  const block = [
    '',
    'UGC_CLASSIFICATION_PROVIDER=openai',
    'UGC_OPENAI_MODEL=gpt-6-luna',
    `UGC_OPENAI_API_KEY=${key}`,
    '',
  ].join('\n');
  fs.appendFileSync(ENV_PATH, block);
  return { wrote: true };
}

function usageCost(usage) {
  const input = Number(usage && usage.input_tokens) || 0;
  const output = Number(usage && usage.output_tokens) || 0;
  const details = usage && usage.input_tokens_details ? usage.input_tokens_details : {};
  const cached = Number(details.cached_tokens) || 0;
  const writes = Number(details.cache_write_tokens) || 0;
  const uncached = Math.max(0, input - cached - writes);
  return Number(((uncached / 1e6) * INPUT_USD_PER_MILLION + (cached / 1e6) * 0.01 + (writes / 1e6) * 0.125 + (output / 1e6) * OUTPUT_USD_PER_MILLION).toFixed(8));
}

function outputText(body) {
  const parts = [];
  let refusal = null;
  for (const item of (body && body.output) || []) {
    for (const content of (item && item.content) || []) {
      if (content.type === 'refusal') refusal = content.refusal || 'refused';
      if (content.type === 'output_text' && content.text) parts.push(content.text);
    }
  }
  if (!parts.length && body && typeof body.output_text === 'string') parts.push(body.output_text);
  return { text: parts.join(''), refusal };
}

function publicError(body) {
  const message = body && body.error && body.error.message ? String(body.error.message) : '';
  return {
    type: body && body.error ? body.error.type || body.error.code || null : null,
    message: message.replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]').slice(0, 300),
  };
}

async function main() {
  const approvalIndex = process.argv.indexOf('--approve');
  if (approvalIndex < 0 || process.argv[approvalIndex + 1] !== SINGLE_USE_APPROVAL) {
    console.log(JSON.stringify({
      ok: false,
      executed: false,
      providerRequests: 0,
      code: 'explicit_single_use_approval_required',
      message: 'This one-shot synthetic check does not run unless --approve is its exact single-use code. It is not recurring classification authority.',
    }));
    return;
  }
  const persisted = persistDedicatedKey();
  require('dotenv').config({ path: ENV_PATH, override: true });
  const key = classificationKey();
  const keyReport = {
    dedicatedPresent: Boolean(process.env.UGC_OPENAI_API_KEY),
    length: key.length,
    suffixMatches: key.endsWith('booA'),
    model: process.env.UGC_OPENAI_MODEL || null,
    provider: process.env.UGC_CLASSIFICATION_PROVIDER || null,
    classificationEnabled: process.env.UGC_CLASSIFICATION_ENABLED || null,
    persisted: persisted.wrote,
  };
  if (!keyReport.suffixMatches || keyReport.model !== MODEL_ID) {
    console.log(JSON.stringify({ verdict: 'BLOCKED', reason: 'key_configuration', keyReport }));
    return;
  }
  if (fs.existsSync(RECORD_PATH)) {
    const existing = JSON.parse(fs.readFileSync(RECORD_PATH, 'utf8'));
    if (existing.submissionStarted) {
      console.log(JSON.stringify({
        verdict: existing.httpStatus === 200 ? 'OPENAI OPERATIONAL' : 'OPENAI FAILED',
        repeated: false,
        reason: 'already_submitted',
        httpStatus: existing.httpStatus,
        latencyMs: existing.latencyMs,
        responseModel: existing.responseModel,
        responseId: existing.responseId,
        validation: existing.validation,
        classification: existing.classification,
        usage: existing.usage,
        usageDerivedCostUsd: existing.usageDerivedCostUsd,
      }));
      return;
    }
  }
  const eligibility = await fetch(`https://api.openai.com/v1/models/${MODEL_ID}`, {
    headers: { Authorization: `Bearer ${key}` },
  });
  const eligibilityBody = await eligibility.json().catch(() => null);
  const eligibilityError = publicError(eligibilityBody);
  if (eligibility.status === 401 || eligibility.status === 403) {
    console.log(JSON.stringify({ verdict: 'BLOCKED', reason: 'key_rejected', httpStatus: eligibility.status, eligibilityError, keyReport }));
    return;
  }
  const built = buildEvidence({
    platform: 'instagram',
    platformContentId: 'synthetic-for-loop',
    caption: SYNTHETIC_INPUT,
    contentFormat: 'unknown',
    language: 'en',
  });
  const prepared = buildResponsesRequest(built.evidence);
  const preparedChars = JSON.stringify(prepared.input).length;
  const approximateInputTokens = Math.ceil(preparedChars / 4);
  const ceiling = estimateUsd(MAX_INPUT_TOKENS, MAX_OUTPUT_TOKENS);
  if (approximateInputTokens > MAX_INPUT_TOKENS || ceiling > 0.000712 || prepared.max_output_tokens !== MAX_OUTPUT_TOKENS) {
    console.log(JSON.stringify({ verdict: 'BLOCKED', reason: 'exposure_cap', approximateInputTokens, ceiling }));
    return;
  }
  const record = {
    id: SINGLE_USE_APPROVAL,
    provider: 'openai',
    endpoint: ENDPOINT,
    model: MODEL_ID,
    synthetic: true,
    influencerContent: false,
    submissionStarted: true,
    status: 'submitting',
    requestCount: 1,
    retries: 0,
    store: false,
    maxInputTokens: MAX_INPUT_TOKENS,
    maxOutputTokens: MAX_OUTPUT_TOKENS,
    maxEstimatedExposureUsd: ceiling,
    approximateInputTokens,
    eligibilityHttpStatus: eligibility.status,
    createdAt: new Date().toISOString(),
  };
  fs.writeFileSync(RECORD_PATH, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  let result;
  try {
    result = await classifyWithOpenAI(built.evidence, {
      singleUseApproval: SINGLE_USE_APPROVAL,
      recordPath: RECORD_PATH,
      deadlineMs: 45000,
    });
  } catch (err) {
    const failed = {
      ...record,
      status: 'submission_unknown',
      ambiguous: true,
      error: { code: err.code || 'submission_unknown', message: err.message },
      finishedAt: new Date().toISOString(),
    };
    fs.writeFileSync(RECORD_PATH, `${JSON.stringify(failed, null, 2)}\n`);
    console.log(JSON.stringify({ verdict: 'OPENAI FAILED', httpStatus: null, error: failed.error }));
    return;
  }
  const extracted = outputText(result.body);
  let parsed = null;
  let validation = { ok: false, errors: ['response_not_json'] };
  if (extracted.text) {
    try {
      parsed = JSON.parse(extracted.text);
      validation = validateClassification(parsed, built.evidence);
    } catch {
      validation = { ok: false, errors: ['invalid_json'] };
    }
  }
  const usage = result.body && result.body.usage ? result.body.usage : null;
  const finished = {
    ...JSON.parse(fs.readFileSync(RECORD_PATH, 'utf8')),
    status: result.httpStatus === 200 && validation.ok ? 'classified' : 'provider_failed',
    httpStatus: result.httpStatus,
    latencyMs: result.latencyMs,
    responseId: result.body && (result.body.id || result.body.response_id) || null,
    responseModel: result.body && result.body.model || null,
    responseStatus: result.body && result.body.status || null,
    refusal: extracted.refusal,
    providerError: result.httpStatus === 200 ? null : publicError(result.body),
    usage,
    usageDerivedCostUsd: usage ? usageCost(usage) : null,
    validation,
    classification: parsed,
    finishedAt: new Date().toISOString(),
  };
  fs.writeFileSync(RECORD_PATH, `${JSON.stringify(finished, null, 2)}\n`);
  const succeeded = result.httpStatus === 200 && validation.ok && parsed;
  console.log(JSON.stringify({
    verdict: succeeded ? 'OPENAI OPERATIONAL' : 'OPENAI FAILED',
    keyReport,
    eligibilityHttpStatus: eligibility.status,
    eligibilityModel: eligibilityBody && eligibilityBody.id ? eligibilityBody.id : null,
    httpStatus: result.httpStatus,
    latencyMs: result.latencyMs,
    responseModel: finished.responseModel,
    responseId: finished.responseId,
    responseStatus: finished.responseStatus,
    refusal: extracted.refusal,
    providerError: finished.providerError,
    validation,
    classification: parsed,
    usage,
    usageDerivedCostUsd: finished.usageDerivedCostUsd,
    ceilingUsd: ceiling,
    record: RECORD_PATH,
  }));
}

main().catch((err) => {
  console.log(JSON.stringify({ verdict: 'BLOCKED', reason: 'runner_failed', message: String(err.message || err).replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]') }));
  process.exitCode = 1;
});
