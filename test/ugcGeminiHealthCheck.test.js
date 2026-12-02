'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  APPROVAL_TOKEN,
  APPROVED_MODEL,
  CAPTION,
  EXPECTED,
  PRESERVED_LEDGER,
  parseArgs,
  runHealthCheck,
  verifyConfiguration,
} = require('../scripts/ugcGeminiHealthCheck');
const { OUTPUT_SCHEMA_VERSION, TAXONOMY_VERSION } = require('../services/ugc/classification/taxonomy');
const { PROMPT_VERSION } = require('../services/ugc/classification/prompt');

function env(overrides = {}) {
  return {
    UGC_GEMINI_MODEL: APPROVED_MODEL,
    UGC_CLASSIFICATION_ENABLED: 'false',
    GEMINI_API_KEY: 'synthetic-test-key-k7WQ',
    ...overrides,
  };
}

function lockPath() {
  return path.join(os.tmpdir(), `ugc-health-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
}

function classification(overrides = {}) {
  return {
    schemaVersion: OUTPUT_SCHEMA_VERSION,
    taxonomyVersion: TAXONOMY_VERSION,
    promptVersion: PROMPT_VERSION,
    modelId: APPROVED_MODEL,
    status: 'classified',
    primaryGenre: 'technology_ai',
    secondaryGenres: ['education_learning'],
    presentationStyle: 'tutorial',
    promotionalIntent: 'none',
    sponsorshipIndicators: [],
    explanation: 'The caption describes a Python for-loop lesson.',
    evidenceReferences: [{ id: 'caption', kind: 'caption' }],
    abstained: false,
    ...overrides,
  };
}

function providerResponse(payload, status = 200) {
  return {
    status,
    latencyMs: 25,
    bodyText: JSON.stringify({
      modelVersion: APPROVED_MODEL,
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(payload) }] } }],
      usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 80, thoughtsTokenCount: 10, totalTokenCount: 210 },
    }),
  };
}

describe('Gemini text health check', () => {
  test('dry-run prepares the approved request and does not call the provider', async () => {
    let calls = 0;
    const file = lockPath();
    const report = await runHealthCheck({
      env: env(),
      lockPath: file,
      transport() {
        calls += 1;
        return providerResponse(classification());
      },
    });
    assert.equal(report.ok, true);
    assert.equal(report.executed, false);
    assert.equal(report.mode, 'dry-run');
    assert.equal(calls, 0);
    assert.equal(fs.existsSync(file), false);
    assert.equal(report.request.generationConfig.maxOutputTokens, 512);
    assert.equal(report.request.generationConfig.thinkingConfig.thinkingLevel, 'MINIMAL');
    assert.equal(report.request.generationConfig.responseMimeType, 'application/json');
    assert.equal(report.request.tools, undefined);
    assert.equal(report.evidenceMode, 'metadata_only');
    assert.equal(report.caption, CAPTION);
    assert.equal(JSON.stringify(report.request).includes('http'), false);
    assert.deepEqual(report.preservedLedger, PRESERVED_LEDGER);
  });

  test('rejects a model outside the approved scope', async () => {
    const report = await runHealthCheck({ env: env({ UGC_GEMINI_MODEL: 'gemini-4-hydrogen' }), execute: true, approval: APPROVAL_TOKEN });
    assert.equal(report.ok, false);
    assert.equal(report.executed, false);
    assert.deepEqual(report.errors, ['model_not_approved']);
  });

  test('rejects an API key suffix outside the approved scope', async () => {
    const report = await runHealthCheck({ env: env({ GEMINI_API_KEY: 'synthetic-test-key-XXXX' }), execute: true, approval: APPROVAL_TOKEN });
    assert.equal(report.ok, false);
    assert.deepEqual(report.errors, ['api_key_suffix_not_approved']);
    assert.equal(JSON.stringify(report).includes('synthetic-test-key'), false);
  });

  test('rejects live execution without the approval token', async () => {
    let calls = 0;
    const report = await runHealthCheck({
      env: env(),
      execute: true,
      lockPath: lockPath(),
      transport() {
        calls += 1;
      },
    });
    assert.equal(report.code, 'approval_required');
    assert.equal(calls, 0);
    assert.equal(parseArgs(['--execute']).execute, true);
    assert.equal(parseArgs(['--execute']).approval, null);
  });

  test('refuses a second live execution of the same attempt', async () => {
    const file = lockPath();
    let calls = 0;
    const transport = async () => {
      calls += 1;
      return providerResponse(classification());
    };
    const first = await runHealthCheck({ env: env(), execute: true, approval: APPROVAL_TOKEN, lockPath: file, transport });
    const second = await runHealthCheck({ env: env(), execute: true, approval: APPROVAL_TOKEN, lockPath: file, transport });
    assert.equal(first.ok, true);
    assert.equal(first.expectation.matched, true);
    assert.equal(second.code, 'duplicate_execution');
    assert.equal(second.executed, false);
    assert.equal(calls, 1);
  });

  test('a timeout is ambiguous and is not repeated by the script', async () => {
    const file = lockPath();
    let calls = 0;
    const report = await runHealthCheck({
      env: env(),
      execute: true,
      approval: APPROVAL_TOKEN,
      lockPath: file,
      deadlineMs: 20,
      transport() {
        calls += 1;
        return new Promise(() => {});
      },
    });
    assert.equal(report.ok, false);
    assert.equal(report.submission, 'ambiguous');
    assert.equal(report.code, 'timeout');
    assert.equal(calls, 1);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).status, 'ambiguous');
    const again = await runHealthCheck({
      env: env(),
      execute: true,
      approval: APPROVAL_TOKEN,
      lockPath: file,
      transport() {
        calls += 1;
        return providerResponse(classification());
      },
    });
    assert.equal(again.code, 'duplicate_execution');
    assert.equal(calls, 1);
  });

  test('validates a mocked classification and reports an unexpected genre', async () => {
    const valid = await runHealthCheck({
      env: env(),
      execute: true,
      approval: APPROVAL_TOKEN,
      lockPath: lockPath(),
      transport: async () => providerResponse(classification()),
    });
    assert.equal(valid.validation.ok, true);
    assert.equal(valid.expectation.matched, true);
    assert.equal(valid.usage.inputTokens, 120);
    assert.equal(valid.usage.thinkingTokens, 10);
    assert.equal(valid.usage.totalTokens, 210);
    assert.equal(valid.financial.thisAttempt.actualBilledUsd, null);
    assert.equal(valid.financial.preservedLedger.reservedUsd, 0.025821);

    const unexpected = await runHealthCheck({
      env: env(),
      execute: true,
      approval: APPROVAL_TOKEN,
      lockPath: lockPath(),
      transport: async () => providerResponse(classification({ primaryGenre: 'food_cooking', secondaryGenres: [] })),
    });
    assert.equal(unexpected.validation.ok, true);
    assert.equal(unexpected.expectation.matched, false);
    assert.equal(unexpected.classification.primaryGenre, 'food_cooking');
    assert.ok(unexpected.expectation.mismatches.includes('primaryGenre'));
  });

  test('stops on HTTP 503, HTTP 429, empty text, and invalid JSON', async () => {
    async function once(http) {
      let calls = 0;
      const report = await runHealthCheck({
        env: env(),
        execute: true,
        approval: APPROVAL_TOKEN,
        lockPath: lockPath(),
        transport() {
          calls += 1;
          return http;
        },
      });
      return { report, calls };
    }
    const unavailable = await once({ status: 503, latencyMs: 8, bodyText: JSON.stringify({ error: { message: 'high demand', status: 'UNAVAILABLE' } }) });
    assert.equal(unavailable.report.httpStatus, 503);
    assert.equal(unavailable.report.code, 'temporary_failure');
    assert.equal(unavailable.calls, 1);
    const limited = await once({ status: 429, latencyMs: 8, bodyText: JSON.stringify({ error: { message: 'rate limit', status: 'RESOURCE_EXHAUSTED' } }) });
    assert.equal(limited.report.code, 'rate_limit');
    const empty = await once({ status: 200, latencyMs: 8, bodyText: JSON.stringify({ candidates: [{ content: { parts: [{ text: '' }] } }] }) });
    assert.equal(empty.report.code, 'empty_response');
    const invalid = await once({ status: 200, latencyMs: 8, bodyText: '{"candidates":[{"content":{"parts":[{"text":"not-json"}]}}]}' });
    assert.equal(invalid.report.code, 'invalid_json');
  });

  test('refuses execution when classification is enabled', () => {
    const verified = verifyConfiguration(env({ UGC_CLASSIFICATION_ENABLED: 'true' }));
    assert.equal(verified.ok, false);
    assert.ok(verified.errors.includes('classification_flag_not_disabled'));
    assert.deepEqual(EXPECTED.secondaryGenres, ['education_learning']);
  });
});
