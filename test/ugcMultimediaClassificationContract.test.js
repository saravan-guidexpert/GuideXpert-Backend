'use strict';

/**
 * Regression coverage for the live multimedia classification failure
 * (invalid evidenceTypes, empty-transcript accounting, usage-before-validation,
 * hardcoded model attribution, reservation retention).
 *
 * Every provider response here is a deterministic mock. The Telugu/English,
 * educational, entertainment, lifestyle, and technology fixtures verify the
 * contract and persistence pipeline only. They are NOT a measurement of model
 * accuracy. No OpenAI, transcription, or Apify request is ever made.
 */

const assert = require('node:assert/strict');
const { after, before, beforeEach, describe, test } = require('node:test');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

const UgcContentClassification = require('../models/UgcContentClassification');
const UgcClassificationAttempt = require('../models/UgcClassificationAttempt');
const UgcMultimediaAuthorization = require('../models/UgcMultimediaAuthorization');
const UgcMediaHandoff = require('../models/UgcMediaHandoff');
const {
  buildEvidence,
  allowedEvidenceTypes,
  suppliedCoverage,
} = require('../services/ugc/classification/evidence');
const { validateClassification, EVIDENCE_TYPE_IDS } = require('../services/ugc/classification/validate');
const { PROMPT_VERSION, SYSTEM_PROMPT } = require('../services/ugc/classification/prompt');
const {
  MODEL_ID,
  responseSchema,
  buildResponsesRequest,
  buildMultimodalResponsesRequest,
} = require('../services/ugc/classification/openai');
const { OUTPUT_SCHEMA_VERSION, TAXONOMY_VERSION } = require('../services/ugc/classification/taxonomy');
const { claimAttempt } = require('../services/ugc/classification/lifecycle');
const {
  prepareMultimedia,
  transcribeAudio,
  captureMediaHandoffFromRaw,
  resetMediaHandoffsForTests,
  managedRoot,
  prepareProductionMultimediaAuthorization,
  activateMultimediaAuthorization,
} = require('../services/ugc/media');
const { processSameInvocationMultimedia, buildSettlement, paidSubmissionOccurred } = require('../services/ugc/media/sameInvocation');
const ledger = require('../services/ugc/classification/spendLedger');
const SpendEntry = require('../models/UgcClassificationSpendEntry');
const { seedEligibleContent, clearEligibleContent } = require('./helpers/ugcEligibleContent');

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0x00, 0x00]);
const MP4 = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom'), Buffer.alloc(32)]);
const REEL_ID = '3930219418973018757';

const ENV = {
  ADMIN_JWT_SECRET: 'test-admin-jwt-secret-for-contract-tests',
  UGC_MULTIMEDIA_APPROVAL: 'owner-approved',
  UGC_CLASSIFICATION_ENABLED: 'true',
  UGC_MEDIA_DOWNLOAD_ENABLED: 'true',
  UGC_TRANSCRIPTION_ENABLED: 'true',
  UGC_OPENAI_API_KEY: 'sk-test-key-not-real',
};

function runner(binary, args) {
  const output = args[args.length - 1];
  if (String(binary).includes('ffprobe') || args.includes('-print_format')) {
    return Promise.resolve({
      code: 0,
      stdout: JSON.stringify({
        format: { duration: '29.133' },
        streams: [
          { codec_type: 'video', codec_name: 'h264', width: 720, height: 1280 },
          { codec_type: 'audio', codec_name: 'aac' },
        ],
      }),
      stderr: '',
    });
  }
  if (args.includes('volumedetect')) return Promise.resolve({ code: 0, stdout: '', stderr: 'mean_volume: -15.8 dB' });
  if (typeof output === 'string' && output.endsWith('.jpg')) {
    fs.mkdirSync(path.dirname(output), { recursive: true });
    // Distinct bytes per frame so frame de-duplication keeps all four.
    fs.writeFileSync(output, Buffer.concat([JPEG, Buffer.from(path.basename(output))]));
  }
  if (typeof output === 'string' && output.endsWith('.mp3')) fs.writeFileSync(output, Buffer.from('ID3'));
  return Promise.resolve({ code: 0, stdout: '', stderr: '' });
}

function reelEvidence(extra = {}) {
  return buildEvidence({
    platform: 'instagram',
    platformContentId: REEL_ID,
    caption: 'Besties beyond the office #friends',
    hashtags: '#friends',
    frames: ['t=5.846s sampled', 't=11.693s sampled'],
    contentFormat: 'reel',
    source: 'test',
    ...extra,
  }).evidence;
}

function baseOutput(evidence, overrides = {}) {
  const present = evidence.items.filter((item) => item.availability === 'present');
  return {
    schemaVersion: OUTPUT_SCHEMA_VERSION,
    taxonomyVersion: TAXONOMY_VERSION,
    promptVersion: PROMPT_VERSION,
    modelId: MODEL_ID,
    status: 'classified',
    primaryGenre: 'lifestyle',
    secondaryGenres: [],
    presentationStyle: 'vlog',
    promotionalIntent: 'none',
    sponsorshipIndicators: [],
    explanation: 'Friends in a workplace setting shown through sampled frames and caption.',
    evidenceReferences: present.filter((item) => item.kind === 'caption' || item.kind === 'frame').map((item) => ({ id: item.id, kind: item.kind })),
    abstained: false,
    modelConfidence: 0.8,
    topics: ['friendship'],
    contentFormat: 'reel',
    language: 'English',
    languages: ['English'],
    keywords: ['friends'],
    evidenceTypes: ['caption', 'frame'].filter((kind) => present.some((item) => item.kind === kind)),
    confidenceIndicator: 'moderate',
    missingEvidence: [],
    reviewRequired: false,
    contentTitle: 'Friends beyond the office',
    detailedGenre: 'Workplace friendship lifestyle vlog',
    contentSummary: 'Sampled frames and the caption show colleagues spending time together outside work.',
    contentIntent: 'entertainment',
    keyTakeaways: ['Workplace friendships can extend beyond the office'],
    evidenceCoverage: { caption: true, frames: true, slides: false, transcript: false, audio: false, note: null },
    ...overrides,
  };
}

describe('evidenceTypes contract (prompt, strict schema, validator agree)', () => {
  test('strict schema enumerates only evidence types that are actually present', () => {
    const evidence = reelEvidence();
    const schema = responseSchema(evidence);
    const typeEnum = schema.properties.evidenceTypes.items.enum;
    assert.deepEqual(typeEnum, allowedEvidenceTypes(evidence));
    assert.equal(typeEnum.includes('frames'), false);
    assert.equal(typeEnum.includes('audio'), false);
    assert.deepEqual(schema.properties.evidenceReferences.items.properties.kind.enum.sort(), ['caption', 'frame', 'hashtag']);
    assert.ok(schema.properties.evidenceReferences.items.properties.id.enum.includes('frame:0'));
    assert.equal(schema.properties.evidenceTypes.maxItems, 16);
    // Static fallback (no evidence) still enumerates the validator vocabulary.
    assert.deepEqual(responseSchema().properties.evidenceTypes.items.enum, EVIDENCE_TYPE_IDS);
  });

  test('every enum value the schema allows is accepted by the validator', () => {
    const evidence = reelEvidence();
    for (const type of responseSchema(evidence).properties.evidenceTypes.items.enum) {
      const verdict = validateClassification(baseOutput(evidence, { evidenceTypes: [type] }), evidence);
      assert.equal(verdict.ok, true, `${type}: ${verdict.errors}`);
    }
  });

  test('prompt states the allowed evidenceTypes contract and request carries the allowed list', () => {
    assert.match(SYSTEM_PROMPT, /evidenceTypes lists which supplied evidence kinds/);
    assert.match(SYSTEM_PROMPT, /Never invent labels/);
    const evidence = reelEvidence();
    const request = buildResponsesRequest(evidence);
    const userText = request.input[1].content;
    assert.match(userText, /Allowed evidenceTypes: .*caption/);
    assert.match(userText, /Transcript: not supplied\./);
  });

  test('RECONSTRUCTED original failure: labels outside the vocabulary fail validation and the schema', () => {
    // The raw production response was not retained (store:false, no payload storage), so the exact
    // offending label is unknown. These labels reproduce the failure class: unconstrained free text.
    const evidence = reelEvidence();
    const schemaTypes = responseSchema(evidence).properties.evidenceTypes.items.enum;
    for (const label of ['frames', 'audio', 'video_frames', 'caption_text']) {
      const verdict = validateClassification(baseOutput(evidence, { evidenceTypes: [label] }), evidence);
      assert.equal(verdict.ok, false);
      assert.ok(verdict.errors.includes('evidence_types'), label);
      assert.equal(schemaTypes.includes(label), false, 'the strict schema now makes this label unreturnable');
    }
  });

  test('valid visual-only, caption-only, transcript-only, and combined multimedia responses pass', () => {
    const visual = buildEvidence({ platform: 'instagram', platformContentId: 'v1', frames: ['t=1s'], contentFormat: 'reel', source: 't' }).evidence;
    assert.equal(visual.mode, 'visual');
    assert.equal(validateClassification(baseOutput(visual, {
      evidenceReferences: [{ id: 'frame:0', kind: 'frame' }],
      evidenceTypes: ['frame', 'visual'],
      evidenceCoverage: { caption: false, frames: true, slides: false, transcript: false, audio: false, note: null },
    }), visual).ok, true);

    const caption = buildEvidence({ platform: 'instagram', platformContentId: 'c1', caption: 'A calm morning routine with tea', contentFormat: 'reel', source: 't' }).evidence;
    assert.equal(caption.mode, 'metadata_only');
    assert.equal(validateClassification(baseOutput(caption, {
      evidenceReferences: [{ id: 'caption', kind: 'caption' }],
      evidenceTypes: ['caption'],
      evidenceCoverage: { caption: true, frames: false, slides: false, transcript: false, audio: false, note: null },
    }), caption).ok, true);

    const transcriptOnly = buildEvidence({ platform: 'instagram', platformContentId: 't1', transcript: 'Today we learn how a for loop works', contentFormat: 'reel', source: 't' }).evidence;
    assert.equal(transcriptOnly.mode, 'audio_text');
    assert.equal(validateClassification(baseOutput(transcriptOnly, {
      evidenceReferences: [{ id: 'transcript', kind: 'transcript' }],
      evidenceTypes: ['transcript', 'audio_text'],
      evidenceCoverage: { caption: false, frames: false, slides: false, transcript: true, audio: true, note: null },
    }), transcriptOnly).ok, true);

    const combined = reelEvidence({ transcript: 'Hello friends welcome back' });
    assert.equal(combined.mode, 'multimodal');
    assert.equal(validateClassification(baseOutput(combined, {
      evidenceReferences: [{ id: 'caption', kind: 'caption' }, { id: 'frame:0', kind: 'frame' }, { id: 'transcript', kind: 'transcript' }],
      evidenceTypes: ['caption', 'frame', 'transcript', 'multimodal'],
      evidenceCoverage: { caption: true, frames: true, slides: false, transcript: true, audio: true, note: null },
    }), combined).ok, true);
  });

  test('invalid evidenceTypes, unsupported coverage claims, and mislabelled references are rejected', () => {
    const evidence = reelEvidence();
    assert.ok(validateClassification(baseOutput(evidence, { evidenceTypes: ['transcript'] }), evidence).errors.includes('evidence_type'));
    assert.ok(validateClassification(baseOutput(evidence, {
      evidenceCoverage: { caption: true, frames: true, slides: false, transcript: true, audio: false, note: null },
    }), evidence).errors.includes('evidence_coverage_unsupported'));
    assert.ok(validateClassification(baseOutput(evidence, {
      evidenceReferences: [{ id: 'frame:0', kind: 'caption' }],
    }), evidence).errors.includes('evidence_reference_kind'));
    assert.ok(validateClassification(baseOutput(evidence, { evidenceTypes: 'caption' }), evidence).errors.includes('evidence_types'));
  });

  test('a single image is a slide: the request states the exact coverage flags and a frames claim is still rejected', () => {
    const image = buildEvidence({ platform: 'instagram', platformContentId: 'img1', caption: 'A study desk setup', images: ['slide:0'], contentFormat: 'image', source: 't' }).evidence;
    const userText = buildResponsesRequest(image).input[1].content;
    assert.match(userText, /evidenceCoverage flags to report \(copy exactly\): caption=true, frames=false, slides=true, transcript=false, audio=false\./);
    assert.match(SYSTEM_PROMPT, /single image or a carousel image is a slide/);
    assert.match(SYSTEM_PROMPT, /frames means sampled video frames only/);
    // Validation is not relaxed: claiming frames for an image-only post is still unsupported coverage.
    const claimsFrames = validateClassification(baseOutput(image, {
      evidenceCoverage: { caption: true, frames: true, slides: false, transcript: false, audio: false, note: null },
    }), image);
    assert.ok(claimsFrames.errors.includes('evidence_coverage_unsupported'));
    const claimsSlides = validateClassification(baseOutput(image, {
      evidenceCoverage: { caption: true, frames: false, slides: true, transcript: false, audio: false, note: null },
    }), image);
    assert.equal(claimsSlides.errors.includes('evidence_coverage_unsupported'), false);
  });

  test('multimodal request labels every attached image with the evidence id it may cite', () => {
    const evidence = reelEvidence();
    const request = buildMultimodalResponsesRequest(evidence, [
      { id: 'frame:1', timestampSeconds: 5.846, bytes: JPEG, contentType: 'image/jpeg' },
      { id: 'frame:2', timestampSeconds: 11.693, bytes: JPEG, contentType: 'image/jpeg' },
    ]);
    const parts = request.input[1].content;
    assert.equal(parts.filter((part) => part.type === 'input_image').length, 2);
    const labels = parts.filter((part) => part.type === 'input_text').map((part) => part.text);
    assert.ok(labels.some((text) => text.includes('evidence id=frame:0 at 5.846s')));
    assert.ok(labels.some((text) => text.includes('evidence id=frame:1 at 11.693s')));
    assert.match(parts[0].text, /Frame or slide images attached: 2\./);
  });

  test('supplied coverage mirrors real evidence and never invents transcript or audio', () => {
    assert.deepEqual(suppliedCoverage(reelEvidence()), { caption: true, frames: true, slides: false, transcript: false, audio: false });
    assert.equal(suppliedCoverage(reelEvidence({ transcript: 'spoken words' })).transcript, true);
    assert.equal(suppliedCoverage(reelEvidence({ transcript: '   ' })).transcript, false);
  });
});

describe('transcription evidence handling', () => {
  function audioFile() {
    const file = path.join(managedRoot(), `test-audio-${crypto.randomBytes(4).toString('hex')}.mp3`);
    fs.mkdirSync(managedRoot(), { recursive: true });
    fs.writeFileSync(file, Buffer.from('ID3'));
    return file;
  }
  function jsonResponse(status, body) {
    return { ok: status >= 200 && status < 300, status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) };
  }

  test('a successful but empty transcription is a distinct billed state, sent with the approved model', async () => {
    const file = audioFile();
    let model = null;
    const empty = await transcribeAudio(file, {
      durationSeconds: 29.133,
      approvedTranscription: true,
      env: ENV,
      fetch: async (url, init) => { model = init.body.get('model'); return jsonResponse(200, { text: '  \n ' }); },
    });
    assert.equal(model, 'gpt-transcribe', 'the requested model must equal the approved, priced model');
    assert.equal(empty.ok, true);
    assert.equal(empty.submitted, true);
    assert.equal(empty.state, 'received_empty');
    assert.equal(empty.chars, 0);
    assert.equal(empty.estimate.maximumUsd, 0.0045);
    fs.rmSync(file, { force: true });
  });

  test('provider failures are separated into http, parse, and missing-text states', async () => {
    const file = audioFile();
    const cases = [
      [jsonResponse(500, { error: 'x' }), 'http_error'],
      [jsonResponse(200, 'not json'), 'response_not_json'],
      [jsonResponse(200, { nope: true }), 'text_field_missing'],
    ];
    for (const [response, failure] of cases) {
      const result = await transcribeAudio(file, { durationSeconds: 20, approvedTranscription: true, env: ENV, fetch: async () => response });
      assert.equal(result.ok, false);
      assert.equal(result.submitted, true);
      assert.equal(result.state, 'failed');
      assert.equal(result.failure, failure);
    }
    fs.rmSync(file, { force: true });
  });

  test('prepareMultimedia carries received text into evidence and the classification request', async () => {
    const source = path.join(managedRoot(), `prep-${crypto.randomBytes(4).toString('hex')}.mp4`);
    fs.mkdirSync(managedRoot(), { recursive: true });
    fs.writeFileSync(source, MP4);
    const spoken = 'ఈ రోజు interview tips గురించి మాట్లాడుదాం';
    const prepared = await prepareMultimedia({
      platform: 'instagram',
      platformContentId: 'prep-text',
      contentType: 'reel',
      caption: 'Interview tips',
      localSource: source,
    }, {
      runner,
      env: ENV,
      approvedTranscription: true,
      fetch: async () => jsonResponse(200, { text: spoken }),
    });
    assert.equal(prepared.transcriptState, 'received_text');
    assert.equal(prepared.evidence.mode, 'multimodal');
    assert.equal(prepared.evidence.coverage.transcript, 'present');
    assert.equal(prepared.evidence.missingEvidence.includes('transcript'), false);
    assert.equal(JSON.stringify(prepared.evidence.coverage).includes('guidexpert-ugc'), false, 'no temp path in evidence coverage');
    const request = buildMultimodalResponsesRequest(prepared.evidence, prepared.images);
    assert.ok(request.input[1].content[0].text.includes(spoken), 'the transcript is part of the real classification request');
    assert.equal(request.text.format.schema.properties.evidenceTypes.items.enum.includes('transcript'), true);
    assert.equal(prepared.report.remaining, 0);
    fs.rmSync(source, { force: true });
  });

  test('prepareMultimedia reports an empty transcript honestly and never claims audio evidence', async () => {
    const source = path.join(managedRoot(), `prep-${crypto.randomBytes(4).toString('hex')}.mp4`);
    fs.mkdirSync(managedRoot(), { recursive: true });
    fs.writeFileSync(source, MP4);
    const prepared = await prepareMultimedia({
      platform: 'instagram',
      platformContentId: 'prep-empty',
      contentType: 'reel',
      caption: 'Besties beyond the office',
      localSource: source,
    }, {
      runner,
      env: ENV,
      approvedTranscription: true,
      fetch: async () => jsonResponse(200, { text: '' }),
    });
    assert.equal(prepared.transcriptionSubmitted, true);
    assert.equal(prepared.transcriptState, 'received_empty');
    assert.equal(prepared.evidence.mode, 'visual');
    assert.equal(prepared.evidence.coverage.transcript, 'empty_no_speech_text');
    assert.equal(prepared.evidence.transcription.state, 'received_empty');
    assert.equal(prepared.evidence.missingEvidence.includes('transcript'), false);
    assert.equal(prepared.operationalState, 'ready_for_classification');
    const request = buildMultimodalResponsesRequest(prepared.evidence, prepared.images);
    assert.match(request.input[1].content[0].text, /transcription ran but returned no speech text/);
    assert.equal(suppliedCoverage(prepared.evidence).transcript, false);
    assert.equal(suppliedCoverage(prepared.evidence).audio, false);
    fs.rmSync(source, { force: true });
  });

  test('a failed transcription keeps the transcript marked missing and needs review', async () => {
    const source = path.join(managedRoot(), `prep-${crypto.randomBytes(4).toString('hex')}.mp4`);
    fs.mkdirSync(managedRoot(), { recursive: true });
    fs.writeFileSync(source, MP4);
    const prepared = await prepareMultimedia({
      platform: 'instagram',
      platformContentId: 'prep-failed',
      contentType: 'reel',
      caption: 'Besties beyond the office',
      localSource: source,
    }, { runner, env: ENV, approvedTranscription: true, fetch: async () => jsonResponse(500, {}) });
    assert.equal(prepared.transcriptState, 'failed');
    assert.equal(prepared.evidence.missingEvidence.includes('transcript'), true);
    assert.equal(prepared.operationalState, 'human_review_required');
    fs.rmSync(source, { force: true });
  });
});

describe('bounded exposure for the real request', () => {
  const { boundedTextTokens } = require('../services/ugc/classification/openai');
  const { classificationExposure, admitMultimedia } = require('../services/ugc/media/cost');

  test('the text bound covers the real serialized request and is not clamped by the cost model', () => {
    const evidence = reelEvidence();
    const images = 2;
    const bound = boundedTextTokens(evidence, { images });
    const request = buildMultimodalResponsesRequest(evidence, [
      { bytes: JPEG, timestampSeconds: 1 }, { bytes: JPEG, timestampSeconds: 2 },
    ]);
    const realChars = JSON.stringify(request, (key, value) => (key === 'image_url' ? '' : value)).length;
    // Even at an optimistic 4 characters per token the real text must fit inside the bound.
    assert.ok(bound >= Math.ceil(realChars / 4), `${bound} vs ${realChars / 4}`);
    assert.ok(bound > 1600, 'instructions plus strict schema exceed the old 1,600-token planning figure');
    const exposure = classificationExposure({ images, width: 720, height: 1280, textTokens: bound });
    assert.equal(exposure.textInputTokens, bound, 'the bound is used as given, never clamped down');
  });

  test('a reserved transcript raises the bound before transcription runs, and evidence items are capped', () => {
    const evidence = reelEvidence();
    const without = boundedTextTokens(evidence, { images: 2 });
    const reserved = boundedTextTokens(evidence, { images: 2, reserveTranscript: true });
    assert.ok(reserved > without);
    const huge = reelEvidence({ transcript: 'ఈ'.repeat(9000), caption: 'క'.repeat(2000) });
    const capped = boundedTextTokens(huge, { images: 2, reserveTranscript: true });
    assert.ok(capped < without + 2500, 'per-item truncation keeps even non-Latin text bounded');
  });

  test('the full multimedia ceiling for this reel fits the authorization with the verified rates', () => {
    const text = boundedTextTokens(reelEvidence({ transcript: 'x' }), { images: 4, reserveTranscript: true });
    const admission = admitMultimedia({ images: 4, width: 720, height: 1280, textTokens: text, transcriptionUsd: 0.0045 }, {
      UGC_CLASSIFICATION_ENABLED: 'true', UGC_MEDIA_DOWNLOAD_ENABLED: 'true', UGC_MULTIMEDIA_APPROVAL: 'owner-approved', UGC_OPENAI_API_KEY: 'k',
    });
    assert.equal(admission.classification.rates.uncachedInputUsdPerMillion, 0.1);
    assert.equal(admission.classification.rates.cacheWrite30mUsdPerMillion, 0.125);
    assert.equal(admission.classification.rates.outputUsdPerMillion, 0.5);
    assert.ok(admission.maximumUsd <= 0.0071, String(admission.maximumUsd));
    assert.equal(admission.admitted, true);
  });
});

describe('financial settlement helpers', () => {
  const prepared = (extra = {}) => ({
    transcriptionSubmitted: true,
    transcriptState: 'received_empty',
    transcription: { model: 'gpt-transcribe', estimate: { maximumUsd: 0.0045 } },
    admission: { classification: { maximumReservationUsd: 0.001384 } },
    ...extra,
  });

  test('confirmed usage, estimated transcription, and unresolved exposure are never conflated', () => {
    const confirmed = buildSettlement(prepared(), { submitted: true, usage: { usageDerivedCostUsd: 0.00045 } }, { modelId: MODEL_ID });
    assert.equal(confirmed.classification.state, 'confirmed_usage');
    assert.equal(confirmed.transcription.state, 'estimated_upper_bound');
    assert.equal(confirmed.confirmedUsd, 0.00045);
    assert.equal(confirmed.estimatedUsd, 0.0045);
    assert.equal(confirmed.unresolvedExposureUsd, 0);
    assert.equal(confirmed.spentUsd, 0.00495);

    const unknown = buildSettlement(prepared(), { submitted: true, usage: null }, { modelId: MODEL_ID });
    assert.equal(unknown.classification.state, 'unknown');
    assert.equal(unknown.classification.usd, null, 'no invented charge');
    assert.equal(unknown.classification.usage, null, 'no invented tokens');
    assert.equal(unknown.unresolvedExposureUsd, 0.001384);
    assert.equal(unknown.spentUsd, 0.0045, 'unresolved exposure is not counted as spend');

    const none = buildSettlement(prepared({ transcriptionSubmitted: false }), null, { modelId: MODEL_ID });
    assert.equal(none.classification.state, 'none');
    assert.equal(none.spentUsd, 0);
  });

  test('any paid or ambiguous submission keeps the reservation consumed', () => {
    assert.equal(paidSubmissionOccurred({ transcriptionSubmitted: false }, null), false);
    assert.equal(paidSubmissionOccurred({ transcriptionSubmitted: false }, { submitted: true, attempt: { status: 'submission_unknown' } }), true);
    assert.equal(paidSubmissionOccurred({ transcriptionSubmitted: false }, { modelCalled: true }), true);
    assert.equal(paidSubmissionOccurred({ transcriptionSubmitted: true }, null), true);
    assert.equal(paidSubmissionOccurred({ transcription: { code: 'timeout' } }, null), true);
  });
});

describe('same-invocation multimedia pipeline (mocked providers, Vercel-compatible /tmp execution)', { timeout: 180000 }, () => {
  let mongo;
  const saved = {};
  let calls;
  let openaiRequests;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_multimedia_contract_test' });
    await Promise.all([
      UgcContentClassification.createIndexes(),
      UgcClassificationAttempt.createIndexes(),
      UgcMultimediaAuthorization.createIndexes(),
      SpendEntry.createIndexes(),
      UgcMediaHandoff.createIndexes(),
    ]);
    for (const key of Object.keys(ENV)) saved[key] = process.env[key];
    Object.assign(process.env, ENV);
  });

  after(async () => {
    for (const key of Object.keys(ENV)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  beforeEach(async () => {
    calls = { media: 0, transcription: 0, openai: 0 };
    openaiRequests = [];
    await Promise.all([
      UgcContentClassification.deleteMany({}),
      UgcClassificationAttempt.deleteMany({}),
      clearEligibleContent(),
      UgcMultimediaAuthorization.deleteMany({}),
      SpendEntry.deleteMany({}),
    ]);
    await resetMediaHandoffsForTests();
    await prepareProductionMultimediaAuthorization({ retireLocal: false });
    await activateMultimediaAuthorization({ explicitOwnerApproval: true, note: 'contract test' });
  });

  function jobDirectories() {
    const root = managedRoot();
    return fs.existsSync(root) ? fs.readdirSync(root).filter((name) => name.startsWith('job-')) : [];
  }

  async function seedHandoff(platformContentId) {
    const captured = await captureMediaHandoffFromRaw({
      id: platformContentId,
      videoUrl: 'https://scontent.cdninstagram.com/v/t50.mp4?oe=7FFFFFFF&oh=1',
      mediaUrlsExpireAt: '2031-01-01T00:00:00.000Z',
    }, { platform: 'instagram', platformContentId, contentType: 'reel' }, {
      env: ENV,
      lookup: async () => [{ address: '157.240.0.1' }],
    });
    assert.equal(captured.ok, true);
  }

  /**
   * Routes all provider traffic. openai: (request) => ({ status, body }) where body is an object or string.
   * transcription: { status, body }.
   */
  function makeFetch({ openai, transcription }) {
    return async (url, init) => {
      const href = String(url);
      if (href.includes('scontent.cdninstagram.com')) {
        calls.media += 1;
        return { ok: true, status: 200, headers: { get: () => 'video/mp4' }, body: Readable.from([MP4]) };
      }
      if (href.includes('/audio/transcriptions')) {
        calls.transcription += 1;
        const reply = transcription || { status: 200, body: { text: '' } };
        return { ok: reply.status < 300, status: reply.status, text: async () => JSON.stringify(reply.body) };
      }
      if (href.includes('/v1/responses')) {
        calls.openai += 1;
        const request = JSON.parse(init.body);
        openaiRequests.push(request);
        const reply = openai(request);
        const payload = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body);
        return { ok: reply.status < 300, status: reply.status, text: async () => payload };
      }
      throw new Error(`unexpected request ${href}`);
    };
  }

  /** Builds a schema-valid mock response from the request itself, so the sent schema is exercised. */
  function modelReply(request, intelligence = {}, usage) {
    const text = request.input[1].content[0].text;
    const schema = request.text.format.schema;
    const ids = [...text.matchAll(/^id=(\S+) kind=(\S+)/gm)].map((match) => ({ id: match[1], kind: match[2] }));
    const has = (kind) => ids.some((entry) => entry.kind === kind);
    const types = schema.properties.evidenceTypes.items.enum.filter((type) => ids.some((entry) => entry.kind === type));
    const output = {
      schemaVersion: OUTPUT_SCHEMA_VERSION,
      taxonomyVersion: TAXONOMY_VERSION,
      promptVersion: PROMPT_VERSION,
      modelId: 'gemini-3.8-flash', // a model that echoes the wrong id must never become attribution
      status: 'classified',
      primaryGenre: 'lifestyle',
      secondaryGenres: [],
      presentationStyle: 'vlog',
      promotionalIntent: 'none',
      sponsorshipIndicators: [],
      explanation: 'Grounded in the supplied caption and sampled frames.',
      evidenceReferences: ids.filter((entry) => ['caption', 'frame', 'transcript'].includes(entry.kind)),
      abstained: false,
      modelConfidence: 0.9,
      topics: ['friendship'],
      contentFormat: 'reel',
      language: 'English',
      languages: ['English'],
      keywords: ['friends'],
      evidenceTypes: types,
      confidenceIndicator: 'moderate',
      missingEvidence: [],
      reviewRequired: false,
      contentTitle: 'Mock title',
      detailedGenre: 'Mock subgenre',
      contentSummary: 'Mock summary from supplied evidence.',
      contentIntent: 'entertainment',
      keyTakeaways: ['Mock takeaway'],
      evidenceCoverage: { caption: has('caption'), frames: has('frame'), slides: false, transcript: has('transcript'), audio: has('transcript'), note: null },
      ...intelligence,
    };
    return {
      status: 200,
      body: {
        id: 'resp_mock_1',
        status: 'completed',
        output: [{ content: [{ type: 'output_text', text: JSON.stringify(output) }] }],
        usage: usage === undefined
          ? { input_tokens: 2400, output_tokens: 300, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 2400 } }
          : usage,
      },
    };
  }

  async function run({ caption = 'Besties beyond the office', openai, transcription, platformContentId = REEL_ID, seed = true }) {
    const contentId = new mongoose.Types.ObjectId();
    await seedEligibleContent({ contentId, platformContentId });
    if (seed) await seedHandoff(platformContentId);
    const before = jobDirectories().length;
    const result = await processSameInvocationMultimedia({
      _id: contentId,
      contentId,
      platform: 'instagram',
      platformContentId,
      contentType: 'reel',
      caption,
    }, {
      env: ENV,
      fetch: makeFetch({ openai, transcription }),
      lookup: async () => [{ address: '157.240.0.1' }],
      runner,
      allowTranscription: true,
      requireBudgetCheck: false,
      approvedValidationWrite: true,
    });
    return {
      contentId,
      result,
      leftoverJobs: jobDirectories().length - before,
      classification: await UgcContentClassification.findOne({ contentId, active: true }).lean(),
      attempt: await UgcClassificationAttempt.findOne({ contentId }).lean(),
      entry: await SpendEntry.findOne({ platformContentId }).lean(),
    };
  }

  test('an over-claimed coverage flag is recorded by name only, is not retried and is still rejected', async () => {
    const outcome = await run({
      transcription: { status: 200, body: { text: '' } },
      openai: (request) => modelReply(request, { evidenceCoverage: { caption: true, frames: true, slides: false, transcript: false, audio: true, note: 'x' } }),
    });
    assert.equal(calls.openai, 1);
    assert.equal(outcome.result.code, 'invalid_model_response');
    assert.equal(outcome.attempt.invalidResponseSummary.validationErrors.includes('evidence_coverage_unsupported'), true);
    assert.deepEqual(outcome.attempt.invalidResponseSummary.overclaimedCoverage, ['audio']);
  });

  test('original failure class: invalid evidenceTypes still records usage, spend, and the real model', async () => {
    const outcome = await run({
      transcription: { status: 200, body: { text: '' } },
      openai: (request) => modelReply(request, { evidenceTypes: ['frames', 'audio'] }),
    });
    // Exactly one provider request each; nothing retried; temp media removed.
    assert.deepEqual(calls, { media: 1, transcription: 1, openai: 1 });
    assert.equal(outcome.leftoverJobs, 0);
    assert.equal(outcome.result.ok, false);
    assert.equal(outcome.result.code, 'invalid_model_response');
    assert.equal(outcome.result.processed, true);

    // Usage recorded even though validation failed.
    assert.equal(outcome.attempt.status, 'review_required');
    assert.equal(outcome.attempt.usage.inputTokens, 2400);
    assert.equal(outcome.attempt.usage.outputTokens, 300);
    assert.equal(outcome.attempt.usage.usageDerivedCostUsd, 0.00045);
    assert.equal(outcome.attempt.usageState, 'reported');
    assert.equal(outcome.attempt.chargeState, 'confirmed_usage');
    assert.equal(outcome.attempt.provider, 'openai');
    assert.equal(outcome.attempt.modelCalled, true);
    assert.equal(outcome.attempt.modelId, 'gpt-6-luna');
    assert.equal(outcome.attempt.invalidResponseSummary.validationErrors.includes('evidence_types'), true);
    assert.deepEqual(outcome.attempt.invalidResponseSummary.rejectedValues.evidenceTypes, ['frames', 'audio']);
    assert.equal(outcome.attempt.providerResponse.responseId, 'resp_mock_1');
    assert.equal(outcome.attempt.evidenceSupplied.transcript.state, 'received_empty');

    // Attribution is the model that was actually used, never the Gemini helper.
    assert.equal(outcome.classification.modelId, 'gpt-6-luna');
    assert.equal(outcome.classification.provider, 'openai');
    assert.equal(outcome.classification.modelCalled, true);
    assert.equal(outcome.classification.promptVersion, PROMPT_VERSION);
    assert.equal(outcome.classification.status, 'insufficient_evidence');
    assert.ok(outcome.classification.failureReason);
    assert.equal(outcome.classification.evidenceSupplied.imagesSupplied, 4);
    assert.equal(outcome.classification.evidenceCoverage.frames, true);
    assert.equal(outcome.classification.evidenceCoverage.transcript, false);
    assert.equal(outcome.classification.modelOutput.modelId, 'gpt-6-luna');

    // Ledger: transcription is an estimate, classification is confirmed usage, nothing unresolved.
    assert.equal(outcome.entry.state, 'settled');
    assert.equal(outcome.entry.transcription.transcriptState, 'received_empty');
    assert.equal(outcome.entry.classification.state, 'confirmed_usage');
    assert.equal(outcome.entry.unresolvedUnits, 0);
    assert.equal(outcome.entry.confirmedUnits, ledger.toUnits(0.00045));
    assert.equal(outcome.entry.estimatedUnits, ledger.toUnits(0.0045));
  });

  test('the real request carries frames, labels, allowed types, and the empty-transcript status', async () => {
    await run({
      transcription: { status: 200, body: { text: '' } },
      openai: (request) => modelReply(request),
    });
    const request = openaiRequests[0];
    const parts = request.input[1].content;
    assert.equal(parts.filter((part) => part.type === 'input_image').length, 4);
    assert.match(parts[0].text, /Transcript: transcription ran but returned no speech text/);
    assert.match(parts[0].text, /Allowed evidenceTypes: .*frame/);
    assert.equal(request.store, false);
    assert.equal(request.max_output_tokens, 1024);
    assert.equal(request.model, 'gpt-6-luna');
    assert.equal(request.text.format.strict, true);
    assert.equal(request.text.format.schema.properties.evidenceTypes.items.enum.includes('transcript'), false);
  });

  test('a received transcript is part of the classification request and persisted coverage', async () => {
    const spoken = 'ఈ రోజు interview tips గురించి మాట్లాడుదాం. Keep your resume clear.';
    const outcome = await run({
      caption: 'Interview tips in Telugu and English #career',
      transcription: { status: 200, body: { text: spoken } },
      openai: (request) => modelReply(request, {
        primaryGenre: 'career_placements',
        secondaryGenres: ['education_learning'],
        presentationStyle: 'tutorial',
        contentIntent: 'educational',
        languages: ['Telugu', 'English'],
        language: 'Telugu',
        detailedGenre: 'Interview preparation tips',
        topics: ['interview tips', 'resume'],
        keywords: ['interview', 'resume'],
        contentTitle: 'Interview tips in Telugu and English',
        contentSummary: 'A presenter shares resume and interview advice, mixing Telugu and English, with sampled frames and the transcript supporting the points.',
        keyTakeaways: ['Keep the resume clear'],
      }),
    });
    assert.ok(openaiRequests[0].input[1].content[0].text.includes(spoken), 'transcript text reached the classification request');
    assert.equal(outcome.result.ok, true);
    assert.equal(outcome.result.code, 'multimedia_classified');
    assert.equal(outcome.classification.evidenceMode, 'multimodal');
    assert.equal(outcome.classification.evidenceCoverage.transcript, true);
    assert.equal(outcome.classification.evidenceCoverage.audio, true);
    assert.equal(outcome.classification.evidenceSupplied.transcript.supplied, true);
    assert.equal(outcome.classification.evidenceSupplied.transcript.chars, spoken.length);
    assert.equal(JSON.stringify(outcome.classification).includes(spoken), false, 'transcript text is not retained');
    assert.deepEqual(outcome.classification.languages, ['Telugu', 'English']);
    assert.equal(outcome.classification.modelId, 'gpt-6-luna', 'echoed wrong model id is not trusted');
    assert.equal(outcome.leftoverJobs, 0);
  });

  const FIXTURES = [
    {
      name: 'educational',
      caption: 'How compound interest works in 60 seconds #learn #money',
      intelligence: {
        primaryGenre: 'education_learning', secondaryGenres: ['business_finance'], presentationStyle: 'tutorial', contentIntent: 'educational',
        detailedGenre: 'Personal finance explainer', topics: ['compound interest', 'saving'], keywords: ['interest', 'savings'],
        contentTitle: 'Compound interest in a minute', contentSummary: 'A short explainer on how compound interest grows savings over time, supported by the caption and sampled frames.',
        keyTakeaways: ['Interest earns interest'],
      },
    },
    {
      name: 'entertainment',
      caption: 'POV: your friend says five minutes #comedy #skit',
      intelligence: {
        primaryGenre: 'entertainment_comedy', secondaryGenres: [], presentationStyle: 'skit', contentIntent: 'entertainment',
        detailedGenre: 'Relatable friendship skit', topics: ['friends', 'humour'], keywords: ['skit', 'comedy'],
        contentTitle: 'Five minutes, sure', contentSummary: 'A comedic skit about a friend running late, shown across sampled frames with a humorous caption.',
        keyTakeaways: ['Running late is a shared joke'],
      },
    },
    {
      name: 'lifestyle',
      caption: 'My slow Sunday morning routine #lifestyle',
      intelligence: {
        primaryGenre: 'lifestyle', secondaryGenres: ['food_cooking'], presentationStyle: 'vlog', contentIntent: 'informational',
        detailedGenre: 'Slow-living morning routine vlog', topics: ['morning routine', 'breakfast'], keywords: ['routine', 'sunday'],
        contentTitle: 'A slow Sunday morning', contentSummary: 'A vlog-style look at a relaxed Sunday morning routine including breakfast, based on the caption and sampled frames.',
        keyTakeaways: ['Slow mornings reset the week'],
      },
    },
    {
      name: 'technology',
      caption: 'Python for loop explained with a whiteboard #coding',
      intelligence: {
        primaryGenre: 'technology_ai', secondaryGenres: ['education_learning'], presentationStyle: 'tutorial', contentIntent: 'educational',
        detailedGenre: 'Python programming basics tutorial', topics: ['python', 'loops'], keywords: ['python', 'for loop'],
        contentTitle: 'Python for loops on a whiteboard', contentSummary: 'A tutorial that explains how a Python for loop works using a whiteboard, supported by the caption and sampled frames.',
        keyTakeaways: ['A for loop repeats a block'],
      },
    },
    {
      name: 'mixed Telugu and English',
      caption: 'Campus placements tips తెలుగులో #placements',
      transcript: 'మీ resume లో projects ముందు రాయండి. Practice mock interviews daily.',
      intelligence: {
        primaryGenre: 'career_placements', secondaryGenres: ['college_campus', 'education_learning'], presentationStyle: 'commentary', contentIntent: 'educational',
        languages: ['Telugu', 'English'], language: 'Telugu',
        detailedGenre: 'Campus placement preparation advice', topics: ['placements', 'resume', 'mock interviews'], keywords: ['placements', 'resume'],
        contentTitle: 'Campus placement tips in Telugu', contentSummary: 'A speaker shares campus placement advice mixing Telugu and English, covering resume project order and daily mock interview practice.',
        keyTakeaways: ['Lead the resume with projects', 'Practise mock interviews daily'],
      },
    },
  ];

  for (const fixture of FIXTURES) {
    test(`deterministic ${fixture.name} fixture persists complete content intelligence (mock, not measured accuracy)`, async () => {
      const outcome = await run({
        caption: fixture.caption,
        transcription: fixture.transcript ? { status: 200, body: { text: fixture.transcript } } : { status: 200, body: { text: '' } },
        openai: (request) => modelReply(request, fixture.intelligence),
      });
      assert.equal(outcome.result.ok, true, JSON.stringify(outcome.result.code));
      const row = outcome.classification;
      assert.equal(row.primaryGenre, fixture.intelligence.primaryGenre);
      assert.deepEqual(row.secondaryGenres, fixture.intelligence.secondaryGenres);
      assert.equal(row.detailedGenre, fixture.intelligence.detailedGenre);
      assert.equal(row.contentTitle, fixture.intelligence.contentTitle);
      assert.equal(row.contentSummary, fixture.intelligence.contentSummary);
      assert.deepEqual(row.topics, fixture.intelligence.topics);
      assert.deepEqual(row.keywords, fixture.intelligence.keywords);
      assert.equal(row.contentIntent, fixture.intelligence.contentIntent);
      assert.deepEqual(row.keyTakeaways, fixture.intelligence.keyTakeaways);
      assert.deepEqual(row.languages, fixture.intelligence.languages || ['English']);
      assert.ok(['moderate', 'high', 'low'].includes(row.confidenceIndicator));
      assert.deepEqual(row.missingEvidence, []);
      assert.equal(row.evidenceCoverage.frames, true);
      assert.equal(row.evidenceCoverage.transcript, Boolean(fixture.transcript));
      assert.equal(row.evidenceCoverage.caption, true);
      assert.equal(row.provider, 'openai');
      assert.equal(row.modelId, 'gpt-6-luna');
      assert.equal(row.evidenceMode, fixture.transcript ? 'multimodal' : 'visual');
    });
  }

  test('usage is unreported on an invalid body: charge stays unknown with unresolved exposure, reservation retained', async () => {
    const outcome = await run({
      openai: () => ({
        status: 200,
        body: { id: 'resp_no_usage', status: 'completed', output: [{ content: [{ type: 'output_text', text: '{"truncated":' }] }] },
      }),
    });
    assert.equal(outcome.result.code, 'invalid_model_response');
    assert.equal(outcome.attempt.usageState, 'unreported');
    assert.equal(outcome.attempt.chargeState, 'unknown');
    assert.equal(outcome.attempt.usage.inputTokens, null, 'no invented tokens');
    assert.equal(outcome.attempt.usage.usageDerivedCostUsd, null, 'no invented charge');
    assert.equal(outcome.attempt.invalidResponseSummary.outputState, 'invalid_json');
    assert.equal(outcome.classification.modelId, 'gpt-6-luna');
    assert.equal(outcome.entry.state, 'settled');
    assert.equal(outcome.entry.classification.state, 'unknown');
    assert.ok(outcome.entry.unresolvedUnits > 0, 'the estimate stays visible as unresolved exposure');
    assert.equal(outcome.entry.confirmedUnits, 0);
  });

  test('an incomplete (truncated) response is classified as such and still accounts for reported usage', async () => {
    const outcome = await run({
      openai: () => ({
        status: 200,
        body: {
          id: 'resp_incomplete',
          status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' },
          output: [{ content: [{ type: 'output_text', text: '{"schemaVersion":' }] }],
          usage: { input_tokens: 2000, output_tokens: 1024, input_tokens_details: { cached_tokens: 0 } },
        },
      }),
    });
    assert.equal(outcome.attempt.invalidResponseSummary.outputState, 'incomplete');
    assert.equal(outcome.attempt.providerResponse.incompleteReason, 'max_output_tokens');
    assert.equal(outcome.attempt.chargeState, 'confirmed_usage');
    assert.equal(outcome.attempt.usage.outputTokens, 1024);
  });

  test('an ambiguous provider failure never releases the reservation and blocks any second submission', async () => {
    const outcome = await run({
      transcription: { status: 200, body: { text: '' } },
      openai: () => ({ status: 500, body: { error: { message: 'upstream' } } }),
    });
    assert.equal(outcome.result.ok, false);
    assert.equal(outcome.attempt.status, 'submission_unknown');
    assert.equal(outcome.attempt.ambiguous, true);
    assert.equal(outcome.attempt.modelCalled, true);
    assert.equal(outcome.attempt.chargeState, 'unknown');
    assert.equal(outcome.attempt.failureReason, 'provider_failure');
    assert.equal(outcome.entry.state, 'settled', 'the estimate is retained after an ambiguous paid submission');
    assert.equal(outcome.entry.classification.state, 'unknown');
    assert.ok(outcome.entry.unresolvedUnits > 0);
    assert.equal(outcome.entry.transcription.submitted, true);

    // Duplicate execution prevention.
    assert.equal(await claimAttempt({ owner: 'second-worker' }), null);
    assert.equal(calls.openai, 1);
    assert.equal(calls.transcription, 1);
  });

  test('a failure before any paid path releases the reservation and spends nothing', async () => {
    const outcome = await run({ seed: false, openai: () => { throw new Error('must not be called'); } });
    assert.equal(outcome.result.ok, false);
    assert.equal(outcome.result.code, 'media_handoff_missing');
    assert.equal(outcome.entry.state, 'released');
    assert.equal(outcome.entry.confirmedUnits + outcome.entry.estimatedUnits, 0);
    assert.deepEqual(calls, { media: 0, transcription: 0, openai: 0 });
  });

  test('a legacy spend ceiling variable no longer blocks transcription or classification', async () => {
    const savedMax = process.env.UGC_MULTIMEDIA_MAX_USD;
    const limited = { ...ENV, UGC_MULTIMEDIA_MAX_USD: '0.0015' };
    process.env.UGC_MULTIMEDIA_MAX_USD = '0.0015';
    try {
      const contentId = new mongoose.Types.ObjectId();
      await seedEligibleContent({ contentId, platformContentId: REEL_ID });
      await seedHandoff(REEL_ID);
      const jobsBefore = jobDirectories().length;
      const result = await processSameInvocationMultimedia({
        _id: contentId, contentId, platform: 'instagram', platformContentId: REEL_ID, contentType: 'reel', caption: 'Besties beyond the office',
      }, {
        env: limited,
        fetch: makeFetch({ openai: (request) => modelReply(request) }),
        lookup: async () => [{ address: '157.240.0.1' }],
        runner,
        allowTranscription: true,
        requireBudgetCheck: false,
        approvedValidationWrite: true,
      });
      assert.notEqual(result.code, 'exposure_ceiling_exceeded');
      assert.equal(result.prepare.transcriptionSubmitted, true, 'the old ceiling variable is not read');
      assert.equal(calls.transcription, 1);
      assert.equal(calls.openai, 1);
      assert.equal(jobDirectories().length, jobsBefore);
    } finally {
      if (savedMax === undefined) delete process.env.UGC_MULTIMEDIA_MAX_USD;
      else process.env.UGC_MULTIMEDIA_MAX_USD = savedMax;
    }
  });

  test('Vercel execution keeps all temporary media under the OS temp directory and removes it', async () => {
    const savedVercel = process.env.VERCEL;
    const savedVercelEnv = process.env.VERCEL_ENV;
    process.env.VERCEL = '1';
    // Hosted side effects are only allowed on a production deployment, so simulate one precisely.
    process.env.VERCEL_ENV = 'production';
    try {
      assert.equal(managedRoot().startsWith(require('os').tmpdir()), true);
      const outcome = await run({ openai: (request) => modelReply(request) });
      assert.equal(outcome.result.ok, true);
      assert.equal(outcome.leftoverJobs, 0);
      assert.equal(outcome.result.tempStorage.cleanedInFinally, true);
      assert.equal(JSON.stringify(outcome.result).includes(managedRoot()), false, 'no temp path leaks into the result');
    } finally {
      if (savedVercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = savedVercel;
      if (savedVercelEnv === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = savedVercelEnv;
    }
  });
});
