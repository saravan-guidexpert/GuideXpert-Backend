'use strict';

/**
 * Automatic classification of newly discovered Instagram content under the bounded recurring policy.
 *
 * Covers reels (with speech), single images, carousels, existing and human-reviewed content, collaborator
 * deduplication, ceilings, pause, ambiguous submissions, duration bounds, cleanup telemetry, historical
 * backfill restrictions and AI comparison isolation. Every provider response is a deterministic mock:
 * no OpenAI, transcription or Apify request leaves this process.
 */

process.env.ADMIN_JWT_SECRET = 'recurring-automatic-test-secret';

const assert = require('node:assert/strict');
const { after, before, beforeEach, describe, test } = require('node:test');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

const UgcContent = require('../models/UgcContent');
const UgcContentClassification = require('../models/UgcContentClassification');
const UgcClassificationAttempt = require('../models/UgcClassificationAttempt');
const UgcMultimediaAuthorization = require('../models/UgcMultimediaAuthorization');
const UgcMediaHandoff = require('../models/UgcMediaHandoff');
const UgcCreatorAccount = require('../models/UgcCreatorAccount');
const Policy = require('../models/UgcRecurringClassificationPolicy');
const Entry = require('../models/UgcClassificationSpendEntry');
const Period = require('../models/UgcClassificationUsagePeriod');
const BudgetDay = require('../models/UgcBudgetDay');
const { OUTPUT_SCHEMA_VERSION, TAXONOMY_VERSION } = require('../services/ugc/classification/taxonomy');
const { PROMPT_VERSION } = require('../services/ugc/classification/prompt');
const { noteIngestedContent } = require('../services/ugc/classification/eligibility');
const { runClassificationPass, enqueueClassification, claimAttempt, processAttempt } = require('../services/ugc/classification/lifecycle');
const { evidenceFromStoredContent } = require('../services/ugc/classification/evidence');
const { classifyLiveWithAdmission } = require('../services/ugc/classification/openai');
const { assessAutomaticEligibility, SUPPORTED_AUTOMATIC_TYPES } = require('../services/ugc/classification/automaticEligibility');
const { processDeferredMultimedia } = require('../services/ugc/media/deferred');
const { resolveClassificationAuthority } = require('../services/ugc/media/classificationAuthority');
const { categorizeContent, buildHistoricalInventory } = require('../services/ugc/classification/historicalInventory');
const { readClassificationStatus } = require('../services/ugc/operations/classificationStatus');
const { recordAccountSyncOutcome } = require('../services/ugc/ingestion/accountSyncStatus');
const { captureMediaHandoffFromRaw, resetMediaHandoffsForTests, managedRoot, peekMediaHandoff } = require('../services/ugc/media');
const { removeJobObserved, createJob } = require('../services/ugc/media/storage');
const svc = require('../services/ugc/media/recurringPolicy');

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0x00, 0x00]);
const MP4 = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom'), Buffer.alloc(32)]);
const TELUGU_TRANSCRIPT = 'ఈ రోజు మనం React hooks గురించి మాట్లాడదాం. First, useState lets a component remember a value.';
const EXEC_ID = new mongoose.Types.ObjectId();
const lookup = async () => [{ address: '157.240.0.1' }];

const ENV = {
  ADMIN_JWT_SECRET: 'recurring-automatic-test-secret',
  UGC_ENABLED: 'true',
  UGC_MULTIMEDIA_APPROVAL: 'owner-approved',
  UGC_CLASSIFICATION_ENABLED: 'true',
  UGC_MEDIA_DOWNLOAD_ENABLED: 'true',
  UGC_TRANSCRIPTION_ENABLED: 'true',
  UGC_OPENAI_API_KEY: 'sk-test-key-not-real',
};

describe('automatic classification under the recurring policy', { timeout: 240000 }, () => {
  let mongo;
  let calls;
  let openaiRequests;
  let audio;
  let durationSeconds;
  let transcriptText;
  let openaiMode;
  let sequence = 0;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_recurring_automatic_test' });
    await Promise.all([
      UgcContent.createIndexes(),
      UgcContentClassification.createIndexes(),
      UgcClassificationAttempt.createIndexes(),
      UgcMultimediaAuthorization.createIndexes(),
      UgcMediaHandoff.createIndexes(),
      Policy.createIndexes(),
      Entry.createIndexes(),
      Period.createIndexes(),
      BudgetDay.createIndexes(),
    ]);
    Object.assign(process.env, ENV);
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  beforeEach(async () => {
    await Promise.all([
      UgcContent.deleteMany({}),
      UgcContentClassification.deleteMany({}),
      UgcClassificationAttempt.deleteMany({}),
      UgcMultimediaAuthorization.deleteMany({}),
      UgcCreatorAccount.deleteMany({}),
      Policy.deleteMany({}),
      Entry.deleteMany({}),
      Period.deleteMany({}),
      BudgetDay.deleteMany({}),
    ]);
    await resetMediaHandoffsForTests();
    await UgcMediaHandoff.deleteMany({});
    // Isolation from other test files that share the temp root: only this test's directories are asserted on.
    for (const name of jobDirectories()) fs.rmSync(path.join(managedRoot(), name), { recursive: true, force: true });
    calls = { media: 0, transcription: 0, openai: 0 };
    openaiRequests = [];
    audio = 'speech';
    durationSeconds = 29.133;
    transcriptText = TELUGU_TRANSCRIPT;
    openaiMode = 'ok';
  });

  function runner(binary, args) {
    const output = args[args.length - 1];
    if (String(binary).includes('ffprobe') || args.includes('-print_format')) {
      return Promise.resolve({
        code: 0,
        stdout: JSON.stringify({
          format: { duration: String(durationSeconds) },
          streams: [
            { codec_type: 'video', codec_name: 'h264', width: 720, height: 1280 },
            { codec_type: 'audio', codec_name: 'aac' },
          ],
        }),
        stderr: '',
      });
    }
    if (args.includes('volumedetect') && !args.some((arg) => String(arg).includes('highpass'))) {
      return Promise.resolve({ code: 0, stdout: '', stderr: audio === 'speech' ? 'mean_volume: -17.2 dB\nmax_volume: -2.0 dB' : 'mean_volume: -91.0 dB\nmax_volume: -91.0 dB' });
    }
    if (args.includes('volumedetect')) return Promise.resolve({ code: 0, stdout: '', stderr: audio === 'speech' ? 'mean_volume: -19.0 dB' : 'mean_volume: -91.0 dB' });
    if (typeof output === 'string' && output.endsWith('.jpg')) {
      fs.mkdirSync(path.dirname(output), { recursive: true });
      fs.writeFileSync(output, Buffer.concat([JPEG, Buffer.from(path.basename(output))]));
    }
    if (typeof output === 'string' && output.endsWith('.mp3')) fs.writeFileSync(output, Buffer.from('ID3'));
    return Promise.resolve({ code: 0, stdout: '', stderr: '' });
  }

  function modelReply(request, overrides = {}) {
    const userContent = request.input[1].content;
    const text = typeof userContent === 'string' ? userContent : userContent[0].text;
    const schema = request.text.format.schema;
    const ids = [...text.matchAll(/^id=(\S+) kind=(\S+)/gm)].map((match) => ({ id: match[1], kind: match[2] }));
    const has = (kind) => ids.some((entry) => entry.kind === kind);
    const spoken = has('transcript');
    const output = {
      schemaVersion: OUTPUT_SCHEMA_VERSION,
      taxonomyVersion: TAXONOMY_VERSION,
      promptVersion: PROMPT_VERSION,
      modelId: 'gemini-3.8-flash',
      status: 'classified',
      primaryGenre: spoken ? 'technology_ai' : 'lifestyle',
      secondaryGenres: spoken ? ['education_learning'] : [],
      presentationStyle: spoken ? 'tutorial' : 'vlog',
      promotionalIntent: 'none',
      sponsorshipIndicators: [],
      explanation: spoken ? 'The speaker explains React hooks in Telugu and English.' : 'Grounded in the caption and sampled visuals.',
      evidenceReferences: ids.filter((entry) => ['caption', 'frame', 'transcript', 'image'].includes(entry.kind)),
      abstained: false,
      modelConfidence: 0.9,
      topics: spoken ? ['react hooks', 'useState'] : ['friends'],
      contentFormat: has('frame') ? 'reel' : 'image',
      language: spoken ? 'Telugu' : 'English',
      languages: spoken ? ['Telugu', 'English'] : ['English'],
      keywords: spoken ? ['react', 'hooks', 'useState'] : ['friends'],
      evidenceTypes: schema.properties.evidenceTypes.items.enum.filter((type) => ids.some((entry) => entry.kind === type)),
      confidenceIndicator: 'moderate',
      missingEvidence: [],
      reviewRequired: false,
      contentTitle: spoken ? 'Learning React hooks in Telugu and English' : 'A day with friends',
      detailedGenre: spoken ? 'Bilingual React programming tutorial' : 'Friends lifestyle vlog',
      contentSummary: spoken ? 'A creator explains how useState lets a React component remember a value.' : 'Friends spend time together.',
      contentIntent: spoken ? 'educational' : 'entertainment',
      keyTakeaways: spoken ? ['useState stores component state'] : ['Friends spend time together'],
      evidenceCoverage: { caption: has('caption'), frames: has('frame'), slides: has('image'), transcript: spoken, audio: spoken, note: null },
      ...overrides,
    };
    return {
      status: 200,
      body: {
        id: 'resp_mock',
        status: 'completed',
        output: [{ content: [{ type: 'output_text', text: JSON.stringify(output) }] }],
        usage: { input_tokens: 6780, output_tokens: 425, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 6777 } },
      },
    };
  }

  function providerFetch() {
    return async (url, init) => {
      const href = String(url);
      if (href.includes('scontent.cdninstagram.com')) {
        calls.media += 1;
        if (openaiMode === 'media_404') return { ok: false, status: 404, headers: { get: () => null }, body: null };
        const image = href.includes('image') || href.includes('slide');
        return { ok: true, status: 200, headers: { get: () => (image ? 'image/jpeg' : 'video/mp4') }, body: Readable.from([image ? JPEG : MP4]) };
      }
      if (href.includes('/audio/transcriptions')) {
        calls.transcription += 1;
        return { ok: true, status: 200, text: async () => JSON.stringify({ text: transcriptText }) };
      }
      if (href.includes('/v1/responses')) {
        calls.openai += 1;
        const request = JSON.parse(init.body);
        openaiRequests.push(request);
        if (openaiMode === 'throw') throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        const reply = modelReply(request);
        return { ok: true, status: 200, text: async () => JSON.stringify(reply.body) };
      }
      throw new Error(`unexpected request ${href}`);
    };
  }

  function options(extra = {}) {
    return { env: ENV, runner, lookup, fetch: providerFetch(), ...extra };
  }

  async function activatePolicy(overrides = {}) {
    await Policy.create({
      code: svc.DEFAULT_CODE,
      status: 'prepared_inactive',
      promptVersion: PROMPT_VERSION,
      taxonomyVersion: TAXONOMY_VERSION,
      monthlyCeilingUsd: 1.54,
      dailyCeilingUsd: 0.0528,
      maxPerContentUsd: 0.0066,
      maxClassificationRequestsPerDay: 8,
      maxTranscriptionRequestsPerDay: 8,
      maxConcurrentJobs: 1,
      maxDurationSeconds: 60,
      ...overrides,
    });
    const activated = await svc.activatePolicy({ explicitOwnerApproval: true });
    assert.equal(activated.ok, true, activated.code);
  }

  async function seedContent({ type = 'reel', caption = 'Learn React hooks #react', platformContentId } = {}) {
    sequence += 1;
    const id = platformContentId || `auto-${type}-${sequence}`;
    const _id = new mongoose.Types.ObjectId();
    await UgcContent.collection.insertOne({
      _id,
      schemaVersion: 1,
      platform: 'instagram',
      platformContentId: id,
      contentType: type,
      contentTypeAvailability: 'present',
      shortsClassification: { value: null, availability: 'unsupported' },
      title: { value: null, availability: 'unsupported' },
      caption: { value: caption, availability: 'present' },
      description: { value: null, availability: 'missing' },
      permalink: { value: `https://www.instagram.com/p/${id}/`, availability: 'present' },
      publishedAt: new Date(),
      publishedAtAvailability: 'present',
      durationSeconds: { value: type === 'reel' ? durationSeconds : null, availability: type === 'reel' ? 'present' : 'missing' },
      firstDiscoveredAt: new Date(),
      lastObservedAt: new Date(),
      provider: 'apify',
      firstSourceExecutionId: EXEC_ID,
      lastSourceExecutionId: EXEC_ID,
      fieldAvailability: {},
      ownerPlatformAccountId: '80086680755',
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    return UgcContent.findById(_id).lean();
  }

  async function captureHandoff(content, { expectDurable = true } = {}) {
    const raw = { id: content.platformContentId, mediaUrlsExpireAt: '2031-06-01T12:00:00.000Z' };
    if (content.contentType === 'reel') raw.videoUrl = `https://scontent.cdninstagram.com/v/t50-${content.platformContentId}.mp4?oh=1`;
    else if (content.contentType === 'image') raw.displayUrl = `https://scontent.cdninstagram.com/v/image-${content.platformContentId}.jpg?oh=1`;
    else if (content.contentType === 'carousel') {
      raw.childPosts = [0, 1, 2].map((index) => ({ displayUrl: `https://scontent.cdninstagram.com/v/slide-${index}-${content.platformContentId}.jpg?oh=1` }));
    }
    const captured = await captureMediaHandoffFromRaw(raw, { platform: 'instagram', platformContentId: content.platformContentId, contentType: content.contentType, contentId: content._id }, { env: ENV, lookup });
    assert.equal(captured.ok, true, JSON.stringify(captured.code));
    if (expectDurable) assert.equal(captured.receipt.durable, true, `durable handoff: ${captured.receipt.durableCode}`);
    return captured;
  }

  function jobDirectories() {
    try {
      return fs.readdirSync(managedRoot()).filter((name) => name.startsWith('job-'));
    } catch {
      return [];
    }
  }

  async function seedClassification(content, overrides = {}, attemptOverrides = {}) {
    const attempt = await UgcClassificationAttempt.create({
      idempotencyKey: `content:${content._id}`,
      contentId: content._id,
      platform: 'instagram',
      platformContentId: content.platformContentId,
      evidenceFingerprint: 'fp-existing',
      taxonomyVersion: TAXONOMY_VERSION,
      promptVersion: PROMPT_VERSION,
      modelId: 'gpt-6-luna',
      status: 'classified',
      attemptCount: 1,
      maxAttempts: 1,
      ...attemptOverrides,
    });
    const row = await UgcContentClassification.create({
      contentId: content._id,
      platform: 'instagram',
      platformContentId: content.platformContentId,
      version: 1,
      active: true,
      locked: false,
      primaryGenre: 'lifestyle',
      secondaryGenres: [],
      presentationStyle: 'vlog',
      promotionalIntent: 'none',
      sponsorshipIndicators: [],
      evidenceMode: 'visual',
      evidenceFingerprint: 'fp-existing',
      modelId: 'gpt-6-luna',
      taxonomyVersion: TAXONOMY_VERSION,
      promptVersion: PROMPT_VERSION,
      classifiedAt: new Date(),
      confidenceMeaning: 'model_reported_uncalibrated',
      explanation: 'existing',
      status: 'classified',
      reviewStatus: 'unreviewed',
      modelOutput: { status: 'classified' },
      sourceAttemptId: attempt._id,
      ...overrides,
    });
    return { attempt, row };
  }

  describe('a new reel with clearly audible mixed-language speech', () => {
    test('is classified automatically with the transcript as evidence, and every record is written', async () => {
      await activatePolicy();
      const content = await seedContent();
      await captureHandoff(content);
      const before = jobDirectories().length;

      const result = await noteIngestedContent(content, options());

      assert.equal(result.reason, 'multimedia_same_invocation');
      assert.equal(result.processed, true);
      assert.deepEqual(calls, { media: 1, transcription: 1, openai: 1 }, 'one download, one transcription, one classification');
      // Transcript inclusion: the spoken text reached the classification request, with a referenceable id.
      const prompt = openaiRequests[0].input[1].content[0].text;
      assert.match(prompt, /kind=transcript/);
      assert.ok(prompt.includes('useState lets a component remember a value'), 'the transcript text is part of the request');
      assert.equal(openaiRequests[0].store, false);
      assert.equal(JSON.parse(JSON.stringify(openaiRequests[0].input[1].content)).filter((part) => part.type === 'input_image').length, 4, 'four frames');

      const rows = await UgcContentClassification.find({ contentId: content._id }).lean();
      assert.equal(rows.length, 1);
      const [stored] = rows;
      assert.equal(stored.active, true);
      assert.equal(stored.status, 'classified');
      assert.equal(stored.evidenceMode, 'multimodal');
      assert.equal(stored.primaryGenre, 'technology_ai');
      assert.deepEqual(stored.languages, ['Telugu', 'English']);
      assert.equal(stored.language, 'Telugu');
      assert.match(stored.detailedGenre, /React/);
      assert.match(stored.contentSummary, /useState/);
      assert.equal(stored.evidenceSupplied.transcript.state, 'received_text');
      assert.equal(stored.evidenceSupplied.transcript.supplied, true);
      assert.equal(stored.evidenceCoverage.transcript, true);
      assert.equal(stored.evidenceCoverage.audio, true);
      const transcriptRefs = stored.modelOutput.evidenceReferences.filter((ref) => ref.kind === 'transcript');
      assert.equal(transcriptRefs.length, 1, 'a valid transcript evidence reference is stored');
      assert.ok(prompt.includes(`id=${transcriptRefs[0].id} kind=transcript`));
      assert.ok(stored.evidenceTypes.includes('transcript') || stored.evidenceTypes.includes('audio'));
      // The transcript text itself is never persisted, only its state and length.
      assert.equal(JSON.stringify(stored).includes('useState lets a component'), false);

      const attempt = await UgcClassificationAttempt.findOne({ contentId: content._id }).lean();
      assert.equal(attempt.status, 'classified');
      assert.equal(attempt.chargeState, 'confirmed_usage');
      assert.equal(attempt.usage.inputTokens, 6780);

      // Financial accounting: confirmed classification usage plus the estimated transcription bound.
      const entry = await Entry.findOne({ platformContentId: content.platformContentId }).lean();
      assert.equal(entry.state, 'settled');
      assert.equal(entry.confirmedUnits, svc.toUnits(0.00105992));
      assert.equal(entry.estimatedUnits, svc.toUnits(0.0045));
      assert.equal(entry.unresolvedUnits, 0);
      assert.equal(entry.transcription.transcriptState, 'received_text');
      const status = await svc.readRecurringStatus({});
      assert.equal(status.usage.month.committedUsd, 0.00555992);
      assert.equal(status.usage.day.settledUsd, 0.00555992);
      assert.equal(status.usage.inFlight, 0);
      assert.equal((await svc.verifyRecurringLedger({})).ok, true);

      // Cleanup: no job directory is left, and the sanitized telemetry says so without exposing a path.
      assert.equal(jobDirectories().length, before);
      assert.equal(entry.cleanup.state, 'cleanup_completed');
      assert.equal(entry.cleanup.remainingEntries, 0);
      assert.equal(JSON.stringify(entry.cleanup).includes('/'), false);
      // The handoff is consumed and its ciphertext cleared.
      const handoff = await UgcMediaHandoff.findOne({ platformContentId: content.platformContentId }).lean();
      assert.equal(handoff.status, 'consumed');
      assert.equal(handoff.ciphertext, '');

      // Administrators see the speech contribution.
      const view = await readClassificationStatus({ env: ENV, includeFinancials: true });
      assert.equal(view.automatic.authority, 'recurring');
      assert.equal(view.pipeline.successful, 1);
      assert.equal(view.audioEvidence.withSpokenText, 1);
      assert.equal(view.expenditure.month.confirmedUsd, 0.00105992);
      assert.equal(view.cleanup.find((row) => row.state === 'cleanup_completed').count, 1);
      const limited = await readClassificationStatus({ env: ENV, includeFinancials: false });
      assert.equal(limited.expenditure, undefined, 'amounts are withheld without the financial grant');
      assert.equal(limited.policy.limits.monthlyCeilingUsd, undefined);
    });

    test('the deferred dispatcher path processes the durable handoff and reports sanitized cleanup', async () => {
      await activatePolicy();
      const content = await seedContent();
      await captureHandoff(content);
      const outcome = await processDeferredMultimedia({ ...options(), remainingMs: 55000, limit: 1 });
      assert.equal(outcome.code, 'deferred_multimedia_processed');
      assert.equal(outcome.processed, 1);
      assert.equal(outcome.authorityKind, 'recurring');
      assert.deepEqual(outcome.cleanup, { jobsCleaned: 1, jobsCleanupFailed: 0, abandonedJobsReclaimed: 0, jobDirectoriesRemaining: outcome.cleanup.jobDirectoriesRemaining });
      assert.equal(JSON.stringify(outcome.cleanup).includes('/tmp'), false);
      assert.equal(calls.openai, 1);
      assert.equal(await UgcContentClassification.countDocuments({ contentId: content._id, active: true }), 1);
    });
  });

  describe('other Instagram formats', () => {
    test('a single image and a carousel use the visual assets and caption, with no transcription', async () => {
      await activatePolicy({ maxConcurrentJobs: 1 });
      for (const type of ['image', 'carousel']) {
        const content = await seedContent({ type, caption: `A ${type} post about friends` });
        await captureHandoff(content);
        const result = await noteIngestedContent(content, options());
        assert.equal(result.processed, true, type);
        const entry = await Entry.findOne({ platformContentId: content.platformContentId }).lean();
        assert.equal(entry.state, 'settled', type);
        assert.equal(entry.transcription.submitted, false, type);
        assert.equal(entry.estimatedUnits, 0, type);
        const stored = await UgcContentClassification.findOne({ contentId: content._id, active: true }).lean();
        assert.equal(stored.evidenceSupplied.transcript.supplied, false, type);
      }
      assert.equal(calls.transcription, 0, 'no unnecessary transcription');
      assert.equal(calls.openai, 2);
      const images = openaiRequests.map((request) => request.input[1].content.filter((part) => part.type === 'input_image').length);
      assert.equal(images[0], 1, 'one image');
      assert.equal(images[1], 3, 'every carousel slide within the limit');
      const status = await svc.readRecurringStatus({});
      assert.equal(status.usage.day.transcriptionRequests, 0, 'unused transcription slots were returned');
    });

    test('content that is not a supported format is never admitted to paid automatic work', async () => {
      await activatePolicy();
      const unknown = await seedContent({ type: 'story' });
      assert.equal((await assessAutomaticEligibility(unknown)).code, 'unsupported_content_type');
      const youtube = { ...unknown, platform: 'youtube', contentType: 'video' };
      assert.equal((await assessAutomaticEligibility(youtube)).code, 'not_instagram_content');
      for (const type of ['reel', 'video', 'carousel', 'image']) assert.ok(SUPPORTED_AUTOMATIC_TYPES.has(type), type);
      await noteIngestedContent(unknown, options());
      await noteIngestedContent(youtube, options());
      assert.equal(await Entry.countDocuments({ state: { $ne: 'released' } }), 0, 'nothing was reserved');
      assert.equal(await UgcContentClassification.countDocuments({}), 0, 'nothing was marked classified');
      assert.deepEqual(calls, { media: 0, transcription: 0, openai: 0 });
    });

    test('media longer than the policy duration is left unclassified rather than classified on partial evidence', async () => {
      await activatePolicy();
      durationSeconds = 95;
      const content = await seedContent();
      await captureHandoff(content);
      const result = await noteIngestedContent(content, options());
      assert.equal(result.processed === true, false);
      assert.equal(calls.openai, 0);
      assert.equal(calls.transcription, 0, 'no transcription is bought for media the policy will not classify');
      assert.equal(await UgcContentClassification.countDocuments({ contentId: content._id }), 0);
      const entry = await Entry.findOne({ platformContentId: content.platformContentId }).lean();
      assert.equal(entry.state, 'released');
      assert.equal(entry.outcomeCode, 'duration_exceeds_policy');
      assert.equal((await svc.readRecurringStatus({})).usage.month.committedUsd, 0);
      assert.equal(jobDirectories().length, 0);
    });

    test('unavailable media releases the reservation and records no attempt', async () => {
      await activatePolicy();
      openaiMode = 'media_404';
      const content = await seedContent();
      await captureHandoff(content);
      await noteIngestedContent(content, options());
      assert.equal(calls.openai, 0);
      assert.equal(await UgcClassificationAttempt.countDocuments({}), 0, 'no attempt consumed the permanent slot');
      const entry = await Entry.findOne({ platformContentId: content.platformContentId }).lean();
      assert.equal(entry.state, 'released');
      assert.equal((await svc.readRecurringStatus({})).usage.month.committedUsd, 0);
    });
  });

  describe('existing content never triggers another paid inference during synchronization', () => {
    test('a classified reel that is re-synchronized with new metrics and a new caption costs nothing', async () => {
      await activatePolicy();
      const content = await seedContent();
      await captureHandoff(content);
      await noteIngestedContent(content, options());
      assert.equal(calls.openai, 1);
      const spentBefore = (await svc.readRecurringStatus({})).usage.month.committedUsd;

      // The next synchronization carries a fresh media reference, a new caption and larger counts.
      await UgcContent.updateOne({ _id: content._id }, { $set: { 'caption.value': 'A completely different caption', lastObservedAt: new Date() } });
      const changed = await UgcContent.findById(content._id).lean();
      await captureHandoff(changed, { expectDurable: false });
      const again = await noteIngestedContent(changed, options());
      assert.equal(again.reason, 'already_classified');
      assert.equal(again.duplicate, true);
      assert.deepEqual(calls, { media: 1, transcription: 1, openai: 1 }, 'no download, no transcription, no inference');
      assert.equal((await svc.readRecurringStatus({})).usage.month.committedUsd, spentBefore);
      assert.equal(await UgcContentClassification.countDocuments({ contentId: content._id }), 1);
      assert.equal(await Entry.countDocuments({}), 1);
      // The dispatcher also leaves it alone even though a fresh handoff is waiting.
      const deferred = await processDeferredMultimedia({ ...options(), remainingMs: 55000 });
      assert.equal(deferred.processed, 0);
      assert.equal(calls.openai, 1);
    });

    test('human-reviewed and locked classifications are permanently protected', async () => {
      await activatePolicy();
      const reviewed = await seedContent();
      await seedClassification(reviewed, { reviewStatus: 'corrected', locked: true });
      await captureHandoff(reviewed);
      const result = await noteIngestedContent(reviewed, options());
      assert.equal(result.reason, 'human_reviewed_or_locked');
      const locked = await seedContent();
      await seedClassification(locked, { locked: true });
      await captureHandoff(locked);
      assert.equal((await noteIngestedContent(locked, options())).reason, 'human_reviewed_or_locked');
      assert.deepEqual(calls, { media: 0, transcription: 0, openai: 0 });
      assert.equal(await Entry.countDocuments({}), 0);
    });

    test('a failed, insufficient or ambiguous earlier attempt is never retried automatically', async () => {
      await activatePolicy();
      const failed = await seedContent();
      await UgcClassificationAttempt.create({
        idempotencyKey: `content:${failed._id}`, contentId: failed._id, platform: 'instagram', platformContentId: failed.platformContentId,
        evidenceFingerprint: 'fp', taxonomyVersion: TAXONOMY_VERSION, promptVersion: PROMPT_VERSION, modelId: 'gpt-6-luna', status: 'provider_failed', attemptCount: 1, maxAttempts: 1,
      });
      const ambiguous = await seedContent();
      await UgcClassificationAttempt.create({
        idempotencyKey: `content:${ambiguous._id}`, contentId: ambiguous._id, platform: 'instagram', platformContentId: ambiguous.platformContentId,
        evidenceFingerprint: 'fp', taxonomyVersion: TAXONOMY_VERSION, promptVersion: PROMPT_VERSION, modelId: 'gpt-6-luna', status: 'submission_unknown', attemptCount: 1, maxAttempts: 1, ambiguous: true, submissionStarted: true,
      });
      for (const item of [failed, ambiguous]) await captureHandoff(item);
      assert.equal((await noteIngestedContent(failed, options())).reason, 'attempt_already_recorded');
      assert.equal((await noteIngestedContent(ambiguous, options())).reason, 'ambiguous_submission_retained');
      assert.deepEqual(calls, { media: 0, transcription: 0, openai: 0 });
    });

    test('a collaborator post seen through two accounts has one canonical content id and one classification', async () => {
      await activatePolicy({ maxConcurrentJobs: 2 });
      const content = await seedContent({ platformContentId: 'collab-canonical-1' });
      // A second account observing the same post cannot create a second content row.
      await assert.rejects(seedContent({ platformContentId: 'collab-canonical-1' }), /E11000|duplicate key/);
      assert.equal(await UgcContent.countDocuments({ platformContentId: 'collab-canonical-1' }), 1);
      await captureHandoff(content);
      // Both accounts' synchronizations reach the pipeline at the same moment.
      const [first, second] = await Promise.all([noteIngestedContent(content, options()), noteIngestedContent(content, options())]);
      assert.equal(calls.openai, 1, 'exactly one paid inference');
      assert.equal(calls.transcription, 1);
      assert.equal(await UgcContentClassification.countDocuments({ contentId: content._id }), 1);
      assert.equal(await UgcClassificationAttempt.countDocuments({ contentId: content._id }), 1);
      assert.equal(await Entry.countDocuments({ platformContentId: 'collab-canonical-1' }), 1);
      assert.equal([first, second].filter((row) => row.processed === true).length, 1);
    });
  });

  describe('ceilings, pause and ambiguous submissions', () => {
    test('a reached ceiling leaves the media untouched, charges nothing and reports budget-blocked content', async () => {
      await activatePolicy({ dailyCeilingUsd: 0.0066 });
      const first = await seedContent();
      await captureHandoff(first);
      await noteIngestedContent(first, options());
      assert.equal(calls.openai, 1);
      const second = await seedContent();
      await captureHandoff(second);
      const blocked = await noteIngestedContent(second, options());
      assert.equal(blocked.reason, 'awaiting_multimedia_evidence');
      assert.equal(blocked.budgetBlocked, true);
      assert.deepEqual(calls, { media: 1, transcription: 1, openai: 1 }, 'nothing was downloaded or bought for the blocked item');
      const handoff = await peekMediaHandoff('instagram', second.platformContentId);
      assert.equal(handoff.readyCount, 1, 'the handoff survives so a later window can still process it');
      const view = await readClassificationStatus({ env: ENV, includeFinancials: true });
      assert.equal(view.pipeline.budgetBlocked, 1);
      assert.equal(view.pipeline.pendingMediaHandoffs, 1);
    });

    test('emergency pause and revocation stop automatic spending immediately', async () => {
      await activatePolicy();
      await svc.pausePolicy({ reason: 'test pause' });
      const paused = await seedContent();
      await captureHandoff(paused);
      const result = await noteIngestedContent(paused, options());
      assert.equal(result.authorization.executable, false);
      assert.equal(result.authorization.code, 'recurring_policy_paused');
      assert.deepEqual(calls, { media: 0, transcription: 0, openai: 0 });
      assert.equal((await processDeferredMultimedia({ ...options(), remainingMs: 55000 })).code, 'recurring_policy_paused');
      await svc.resumePolicy({ explicitOwnerApproval: true });
      await svc.revokePolicy({ reason: 'test revoke' });
      assert.equal((await processDeferredMultimedia({ ...options(), remainingMs: 55000 })).code, 'recurring_policy_revoked');
      assert.equal(calls.openai, 0);
      const view = await readClassificationStatus({ env: ENV });
      assert.equal(view.automatic.spendable, false);
    });

    test('an expired activation does nothing', async () => {
      await activatePolicy();
      await Policy.updateOne({}, { $set: { expiresAt: new Date(Date.now() - 1000) } });
      const content = await seedContent();
      await captureHandoff(content);
      const result = await noteIngestedContent(content, options());
      assert.equal(result.authorization.code, 'recurring_policy_expired');
      assert.equal(calls.openai, 0);
    });

    test('an ambiguous provider submission retains its reservation and is never retried or fallen back', async () => {
      await activatePolicy();
      openaiMode = 'throw';
      const content = await seedContent();
      await captureHandoff(content);
      const result = await noteIngestedContent(content, options());
      assert.equal(calls.openai, 1, 'one request, no automatic retry');
      assert.equal(result.processed === true && result.state === 'classified', false);
      const entry = await Entry.findOne({ platformContentId: content.platformContentId }).lean();
      assert.equal(entry.state, 'settled');
      assert.equal(entry.unresolvedUnits > 0, true, 'the reservation is retained as unresolved exposure');
      assert.equal(entry.confirmedUnits, 0, 'no charge is invented as confirmed');
      const status = await svc.readRecurringStatus({});
      assert.equal(status.usage.month.unresolvedUsd > 0, true);
      assert.equal(status.usage.day.unsettledCharges, 1);
      // Another synchronization tick, and the dispatcher, add no spend.
      openaiMode = 'ok';
      await captureHandoff(await UgcContent.findById(content._id).lean(), { expectDurable: false });
      await noteIngestedContent(await UgcContent.findById(content._id).lean(), options());
      await processDeferredMultimedia({ ...options(), remainingMs: 55000 });
      assert.equal(calls.openai, 1);
      assert.equal(await Entry.countDocuments({}), 1);
      assert.equal(jobDirectories().length, 0);
    });
  });

  describe('historical content stays closed to the recurring policy', () => {
    test('the recurring policy can never authorize a historical upgrade or reopen a recorded attempt', async () => {
      await activatePolicy();
      const upgrade = await resolveClassificationAuthority({ env: ENV, multimediaUpgrade: true });
      assert.equal(upgrade.ok, false, 'an upgrade needs its own single-use authorization');
      const named = await resolveClassificationAuthority({ env: ENV, authorizationCode: 'ugc-production-multimedia-9' });
      assert.equal(named.ok, false);
      const automatic = await resolveClassificationAuthority({ env: ENV });
      assert.equal(automatic.ok, true);
      assert.equal(automatic.kind, 'recurring');
      const policy = await Policy.findOne({}).lean();
      assert.equal(policy.historicalBackfill, false);
      assert.equal(policy.reclassifyExisting, false);
    });

    test('the inventory separates every historical state and only never-submitted content is backfill-eligible', async () => {
      const unsupported = { platform: 'youtube', contentType: 'video', platformContentId: 'yt' };
      const base = { platform: 'instagram', contentType: 'reel', platformContentId: 'ig' };
      const closed = (category, extra = {}) => categorizeContent({ content: base, handoffReady: false, ...extra }).category === category;
      assert.equal(categorizeContent({ content: unsupported }).category, 'unsupported');
      assert.equal(categorizeContent({ content: { ...base, contentType: 'story' } }).category, 'unsupported');
      assert.ok(closed('classified', { classification: { status: 'classified', reviewStatus: 'unreviewed' } }));
      assert.ok(closed('human_reviewed', { classification: { status: 'classified', reviewStatus: 'approved', locked: true } }));
      assert.ok(closed('metadata_only_insufficient', { classification: { status: 'insufficient_evidence', reviewStatus: 'unreviewed', modelCalled: false }, attempt: { status: 'insufficient_evidence' } }));
      assert.ok(closed('paid_insufficient', { classification: { status: 'insufficient_evidence', reviewStatus: 'unreviewed', modelCalled: true } }));
      assert.ok(closed('failed', { attempt: { status: 'provider_failed' } }));
      assert.ok(closed('failed', { attempt: { status: 'submission_unknown', ambiguous: true } }));
      assert.ok(closed('unclassified_missing_media', {}));
      assert.equal(categorizeContent({ content: base, handoffReady: true }).category, 'unclassified_media_ready');
      assert.equal(categorizeContent({ content: base, handoffReady: true }).backfillEligible, true);
      const paid = categorizeContent({ content: base, classification: { status: 'insufficient_evidence', modelCalled: true }, attempt: { modelCalled: true, status: 'review_required' } });
      assert.equal(paid.backfillEligible, false);
      assert.equal(paid.requiresSeparateUpgrade, true, 'a prior paid attempt needs its own authorized upgrade');

      const eligible = await seedContent();
      const classified = await seedContent();
      await seedClassification(classified);
      const insufficient = await seedContent({ type: 'carousel' });
      await seedClassification(insufficient, { status: 'insufficient_evidence', evidenceMode: 'metadata_only', modelCalled: false }, { status: 'insufficient_evidence' });
      await captureHandoff(eligible);
      const inventory = await buildHistoricalInventory();
      assert.equal(inventory.total, 3);
      assert.equal(inventory.categories.unclassified_media_ready, 1);
      assert.equal(inventory.categories.classified, 1);
      assert.equal(inventory.categories.metadata_only_insufficient, 1);
      assert.equal(inventory.backfill.eligibleNow, 1);
      assert.equal(inventory.backfill.reclassifiesExisting, false);
      assert.equal(inventory.writes, false);
      assert.equal(inventory.providerRequests, 0);
    });
  });

  describe('account synchronization status', () => {
    async function account() {
      sequence += 1;
      return UgcCreatorAccount.create({
        creatorId: new mongoose.Types.ObjectId(),
        platform: 'instagram',
        handle: `account_${sequence}`,
        canonicalProfileUrl: `https://www.instagram.com/account_${sequence}/`,
        normalizedAccountKey: `instagram:account_${sequence}`,
        createdBy: new mongoose.Types.ObjectId(),
        updatedBy: new mongoose.Types.ObjectId(),
        platformAccountId: `id-${sequence}`,
        status: 'active',
        identityStatus: 'verified',
        syncStatus: 'never_synced',
      });
    }

    test('a completed ingestion records synced and moves lastSyncedAt only forward', async () => {
      const row = await account();
      const early = new Date('2026-12-03T10:00:00.000Z');
      const late = new Date('2026-12-04T10:00:00.000Z');
      await recordAccountSyncOutcome(row._id, 'completed', late);
      let stored = await UgcCreatorAccount.findById(row._id).lean();
      assert.equal(stored.syncStatus, 'synced');
      assert.equal(stored.lastSyncedAt.toISOString(), late.toISOString());
      // An older replay never moves it backward.
      await recordAccountSyncOutcome(row._id, 'completed', early);
      stored = await UgcCreatorAccount.findById(row._id).lean();
      assert.equal(stored.lastSyncedAt.toISOString(), late.toISOString());
      // A later failure is recorded, but never erases the time of the last successful sync.
      await recordAccountSyncOutcome(row._id, 'failed', new Date('2026-12-05T10:00:00.000Z'));
      stored = await UgcCreatorAccount.findById(row._id).lean();
      assert.equal(stored.syncStatus, 'sync_failed');
      assert.equal(stored.lastSyncedAt.toISOString(), late.toISOString());
      // A partial ingestion that persisted data is a sync, and is distinguishable from a full one.
      await recordAccountSyncOutcome(row._id, 'partially_completed', new Date('2026-12-06T10:00:00.000Z'));
      stored = await UgcCreatorAccount.findById(row._id).lean();
      assert.equal(stored.syncStatus, 'partially_synced');
      assert.equal(stored.lastSyncedAt.toISOString(), '2026-12-06T10:00:00.000Z');
      // Unknown ingestion states record nothing.
      assert.equal((await recordAccountSyncOutcome(row._id, 'skipped', new Date())).ok, false);
    });

    test('a failed first attempt never invents a sync time', async () => {
      const row = await account();
      await recordAccountSyncOutcome(row._id, 'failed', new Date());
      const stored = await UgcCreatorAccount.findById(row._id).lean();
      assert.equal(stored.syncStatus, 'sync_failed');
      assert.equal(stored.lastSyncedAt, null);
    });
  });

  describe('temporary media cleanup telemetry', () => {
    test('reports only a state and a count, for a removed directory and for a failed one', () => {
      const job = createJob();
      const ok = removeJobObserved(job.directory);
      assert.deepEqual(ok, { state: 'cleanup_completed', remainingEntries: 0 });
      const missing = removeJobObserved(path.join(managedRoot(), 'job-ffffffffffffffffffffffffffffffff'));
      assert.equal(missing.state, 'cleanup_failed');
      assert.deepEqual(Object.keys(missing).sort(), ['remainingEntries', 'state']);
      assert.equal(JSON.stringify([ok, missing]).includes(managedRoot()), false);
    });
  });

  describe('request exposure is bounded before any paid submission', () => {
    test('a 60 second speech reel is limited to the policy frame cap, so the whole request fits the per-content ceiling', async () => {
      await activatePolicy();
      durationSeconds = 60;
      const content = await seedContent();
      await captureHandoff(content);
      const result = await noteIngestedContent(content, options());
      assert.equal(result.reason, 'multimedia_same_invocation');
      assert.deepEqual(calls, { media: 1, transcription: 1, openai: 1 });
      const parts = openaiRequests[0].input[1].content.filter((part) => part.type === 'input_image');
      assert.equal(parts.length, 4, 'the default plan would send six frames; the policy cap sends four');
      const entry = await Entry.findOne({ platformContentId: content.platformContentId }).lean();
      assert.equal(entry.reservedUnits, svc.toUnits(0.0066));
      assert.ok(entry.confirmedUnits + entry.estimatedUnits <= entry.reservedUnits);
    });

    test('media longer than 60 seconds is refused before frames, audio or transcription are produced', async () => {
      await activatePolicy();
      durationSeconds = 60.5;
      const content = await seedContent();
      await captureHandoff(content);
      await noteIngestedContent(content, options());
      assert.equal(calls.transcription, 0);
      assert.equal(calls.openai, 0);
      const entry = await Entry.findOne({ platformContentId: content.platformContentId }).lean();
      assert.equal(entry.state, 'released');
      assert.equal(entry.outcomeCode, 'duration_exceeds_policy');
    });

    test('an item whose worst-case request cannot fit the per-content ceiling is blocked before the classification is submitted', async () => {
      await activatePolicy({ maxPerContentUsd: 0.0010 });
      const content = await seedContent({ type: 'carousel' });
      await captureHandoff(content);
      await noteIngestedContent(content, options());
      assert.equal(calls.openai, 0, 'nothing is classified');
      assert.equal(calls.transcription, 0);
      assert.equal(await UgcContentClassification.countDocuments({ contentId: content._id }), 0);
      const entry = await Entry.findOne({ platformContentId: content.platformContentId }).lean();
      assert.equal(entry.state, 'released');
      assert.equal((await svc.readRecurringStatus({})).usage.month.committedUsd, 0);
    });

    test('a speech reel that cannot afford its transcription inside the ceiling is never transcribed', async () => {
      await activatePolicy({ maxPerContentUsd: 0.0030 });
      const content = await seedContent();
      await captureHandoff(content);
      await noteIngestedContent(content, options());
      assert.equal(calls.transcription, 0, 'the paid transcription is not started when the full request cannot fit');
      const status = await svc.readRecurringStatus({});
      assert.ok(status.usage.month.committedUsd <= 0.0030);
    });
  });

  describe('delayed classification stays visible under an explicit status', () => {
    async function delayed() {
      return (await readClassificationStatus({ env: ENV, includeFinancials: false })).delayed;
    }

    test('content blocked by budget waits visibly, keeps its media, and becomes media expired after the handoff lapses without any retrieval', async () => {
      await activatePolicy({ monthlyCeilingUsd: 0.001 });
      const content = await seedContent();
      await captureHandoff(content);
      const result = await noteIngestedContent(content, options());
      assert.equal(result.reason, 'awaiting_multimedia_evidence');
      assert.equal(result.budgetBlocked, true);
      assert.equal(calls.media + calls.transcription + calls.openai, 0, 'nothing is downloaded or sent while blocked');
      let view = await delayed();
      assert.equal(view.counts.waiting_for_budget, 1);
      assert.equal(view.statuses.find((row) => row.code === 'waiting_for_budget').label, 'Waiting for budget');
      assert.equal((await peekMediaHandoff('instagram', content.platformContentId, { env: ENV })).readyCount, 1, 'the handoff is untouched');
      // The 30 minute handoff lapses. The status follows; no Apify run is started to recover it.
      await UgcMediaHandoff.updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1000) } });
      await svc.markExpiredWaiting({ now: new Date() });
      view = await delayed();
      assert.equal(view.counts.waiting_for_budget, 0);
      assert.equal(view.counts.media_expired, 1);
      assert.equal(view.startsRetrieval, false);
      assert.equal(calls.media + calls.transcription + calls.openai, 0);
      assert.match(view.mediaRecovery, /never recovered automatically/);
    });

    test('content blocked by the one-job concurrency limit waits visibly', async () => {
      await activatePolicy();
      const running = await svc.reserveRecurringClassification({ env: ENV, contentId: new mongoose.Types.ObjectId(), platformContentId: 'holding-the-slot' });
      assert.equal(running.ok, true);
      const content = await seedContent();
      await captureHandoff(content);
      const result = await noteIngestedContent(content, options());
      assert.equal(result.reason, 'awaiting_multimedia_evidence');
      assert.equal((await delayed()).counts.waiting_for_concurrency, 1);
      await svc.releaseRecurringReservation({ reservationToken: running.reservationToken });
    });

    test('unsupported duration, insufficient evidence and awaiting authorized retrieval are each reported', async () => {
      await activatePolicy();
      durationSeconds = 75;
      const long = await seedContent();
      await captureHandoff(long);
      await noteIngestedContent(long, options());
      const unretrieved = await seedContent({ type: 'image' });
      await seedClassification(await seedContent({ type: 'carousel' }), { status: 'insufficient_evidence', evidenceMode: 'metadata_only' }, { status: 'review_required' });
      const view = await delayed();
      assert.equal(view.counts.unsupported_duration, 1);
      assert.equal(view.counts.insufficient_evidence, 1);
      assert.equal(view.counts.awaiting_authorized_media_retrieval, 1, `the image with no media reference (${unretrieved.platformContentId}) needs an authorized retrieval`);
      assert.deepEqual(view.statuses.map((row) => row.label), ['Waiting for budget', 'Waiting for concurrency', 'Media expired', 'Unsupported duration', 'Insufficient evidence', 'Awaiting authorized media retrieval']);
      assert.equal(calls.media > 0, true, 'only the approved handoff media was fetched, for the duration check');
    });
  });

  describe('no legacy paid path outside the recurring policy', () => {
    const PASS_ENV = { ...ENV };

    async function seedPending({ type = 'post', caption = 'Five quick tips for learning React hooks' } = {}) {
      const content = await seedContent({ type, caption });
      const built = evidenceFromStoredContent(content);
      assert.equal(built.ok, true);
      const queued = await enqueueClassification({ contentId: content._id, platform: 'instagram', platformContentId: content.platformContentId }, built.evidence, { approvedValidationWrite: true });
      assert.equal(queued.attempt.status, 'pending');
      return content;
    }

    function pass(extra = {}) {
      return runClassificationPass({ limit: 4, owner: 'test-dispatch', env: PASS_ENV, approvedValidationWrite: true, fetch: providerFetch(), ...extra });
    }

    async function attemptStatus(content) {
      return (await UgcClassificationAttempt.findOne({ contentId: content._id }).lean()).status;
    }

    const INACTIVE = {
      'no policy exists': async () => {},
      'the policy is prepared but not activated': async () => {
        await Policy.create({ code: svc.DEFAULT_CODE, status: 'prepared_inactive', promptVersion: PROMPT_VERSION, taxonomyVersion: TAXONOMY_VERSION, monthlyCeilingUsd: 1.54, dailyCeilingUsd: 0.0528, maxPerContentUsd: 0.0066, maxClassificationRequestsPerDay: 8, maxTranscriptionRequestsPerDay: 8, maxConcurrentJobs: 1 });
      },
      'the policy is paused': async () => { await activatePolicy(); assert.equal((await svc.pausePolicy({})).ok, true); },
      'the policy is revoked': async () => { await activatePolicy(); assert.equal((await svc.revokePolicy({})).ok, true); },
      'the policy has expired': async () => { await activatePolicy(); await Policy.updateOne({}, { $set: { expiresAt: new Date(Date.now() - 1000) } }); },
    };

    for (const [name, arrange] of Object.entries(INACTIVE)) {
      test(`a pending caption-only attempt sends nothing when ${name}`, async () => {
        const content = await seedPending();
        await arrange();
        const result = await pass();
        assert.equal(calls.openai, 0, 'no provider request');
        assert.equal(calls.transcription, 0);
        assert.equal(result.providerCalls, 0);
        assert.equal(await UgcContentClassification.countDocuments({ contentId: content._id }), 0);
        assert.equal(await attemptStatus(content), 'pending', 'the attempt keeps its place in the queue');
        assert.equal(await Entry.countDocuments({ state: { $ne: 'released' } }), 0, 'nothing was reserved');
      });
    }

    test('a pending caption-only attempt sends nothing when the monthly budget is exhausted, and stays visible as budget blocked', async () => {
      const content = await seedPending();
      await activatePolicy({ monthlyCeilingUsd: 0.001 });
      const result = await pass();
      assert.equal(calls.openai, 0);
      assert.equal(result.providerCalls, 0);
      assert.equal(await attemptStatus(content), 'budget_blocked');
      const waiting = await Entry.findOne({ platformContentId: content.platformContentId }).lean();
      assert.equal(waiting.state, 'released', 'a refused reservation is recorded as released, with no spend');
      assert.equal(waiting.outcomeCode, 'recurring_monthly_ceiling');
      assert.equal((await svc.readRecurringStatus({})).usage.month.committedUsd, 0);
    });

    test('a pending caption-only attempt sends nothing when the daily ceiling is exhausted', async () => {
      const content = await seedPending();
      await activatePolicy({ dailyCeilingUsd: 0.001 });
      await pass();
      assert.equal(calls.openai, 0);
      assert.equal(await attemptStatus(content), 'budget_blocked');
    });

    test('with an active policy a caption-only classification is reserved, sent once, settled from confirmed usage and never repeated', async () => {
      await activatePolicy();
      const content = await seedPending();
      const first = await pass();
      assert.equal(calls.openai, 1);
      assert.equal(first.providerCalls, 1);
      assert.equal(first.authority, 'recurring_policy');
      assert.equal(calls.transcription, 0, 'caption-only content is never transcribed');
      const entry = await Entry.findOne({ platformContentId: content.platformContentId }).lean();
      assert.equal(entry.state, 'settled');
      assert.equal(entry.confirmedUnits, svc.toUnits(0.00105992));
      assert.equal(entry.estimatedUnits, 0);
      assert.equal(entry.unresolvedUnits, 0);
      const status = await svc.readRecurringStatus({});
      assert.equal(status.usage.month.committedUsd, 0.00105992);
      assert.equal(status.usage.inFlight, 0);
      assert.equal((await svc.verifyRecurringLedger({})).ok, true);
      assert.ok(['classified', 'review_required'].includes(await attemptStatus(content)));
      assert.equal(await UgcContentClassification.countDocuments({ contentId: content._id, active: true }), 1);
      // The permanent classification lock: a second pass finds nothing to send.
      const second = await pass();
      assert.equal(second.providerCalls, 0);
      assert.equal(calls.openai, 1);
      assert.equal(await Entry.countDocuments({}), 1);
    });

    test('the pass spends only within the daily request limit and the one-job concurrency', async () => {
      await activatePolicy({ maxClassificationRequestsPerDay: 2 });
      for (let index = 0; index < 4; index += 1) await seedPending({ caption: `Caption number ${index} about learning` });
      await pass({ limit: 4 });
      assert.equal(calls.openai, 2, 'only two requests fit today');
      const statuses = (await UgcClassificationAttempt.find({}).lean()).map((row) => row.status).sort();
      assert.equal(statuses.filter((value) => value === 'classified' || value === 'review_required').length, 2);
      assert.equal(statuses.filter((value) => value === 'budget_blocked').length, 1, 'the next item waits visibly');
      assert.equal((await svc.verifyRecurringLedger({})).ok, true);
    });

    test('visual content with a legacy caption-only attempt is never sent on its caption alone', async () => {
      await activatePolicy();
      const reel = await seedPending({ type: 'reel' });
      const image = await seedPending({ type: 'image' });
      const carousel = await seedPending({ type: 'carousel' });
      const result = await pass();
      assert.equal(calls.openai, 0);
      assert.equal(result.providerCalls, 0);
      for (const item of [reel, image, carousel]) assert.equal(await attemptStatus(item), 'awaiting_evidence');
      assert.equal(await Entry.countDocuments({}), 0);
    });

    test('non-Instagram attempts are never sent by the automatic pass', async () => {
      await activatePolicy();
      const content = await seedContent({ type: 'post' });
      await UgcContent.collection.updateOne({ _id: content._id }, { $set: { platform: 'youtube' } });
      const attempt = await UgcClassificationAttempt.create({
        idempotencyKey: `content:${content._id}`, contentId: content._id, platform: 'youtube', platformContentId: content.platformContentId,
        evidenceFingerprint: 'fp', taxonomyVersion: TAXONOMY_VERSION, promptVersion: PROMPT_VERSION, modelId: 'gpt-6-luna', status: 'pending',
        attemptCount: 0, maxAttempts: 1,
      });
      await pass();
      assert.equal(calls.openai, 0);
      assert.equal((await UgcClassificationAttempt.findById(attempt._id).lean()).status, 'pending');
    });

    test('an ambiguous, failed or human-locked earlier attempt is never claimed by the pass', async () => {
      await activatePolicy();
      const ambiguous = await seedContent({ type: 'post' });
      await UgcClassificationAttempt.create({
        idempotencyKey: `content:${ambiguous._id}`, contentId: ambiguous._id, platform: 'instagram', platformContentId: ambiguous.platformContentId,
        evidenceFingerprint: 'fp', taxonomyVersion: TAXONOMY_VERSION, promptVersion: PROMPT_VERSION, modelId: 'gpt-6-luna', status: 'submission_unknown',
        ambiguous: true, submissionStarted: true, attemptCount: 1, maxAttempts: 1,
      });
      const failed = await seedContent({ type: 'post' });
      await UgcClassificationAttempt.create({
        idempotencyKey: `content:${failed._id}`, contentId: failed._id, platform: 'instagram', platformContentId: failed.platformContentId,
        evidenceFingerprint: 'fp', taxonomyVersion: TAXONOMY_VERSION, promptVersion: PROMPT_VERSION, modelId: 'gpt-6-luna', status: 'failed',
        attemptCount: 1, maxAttempts: 1,
      });
      const locked = await seedPending();
      await UgcContentClassification.create({
        contentId: locked._id, platform: 'instagram', platformContentId: locked.platformContentId, version: 1, active: true, locked: true,
        primaryGenre: 'lifestyle', secondaryGenres: [], presentationStyle: 'vlog', promotionalIntent: 'none', sponsorshipIndicators: [],
        sourceAttemptId: new mongoose.Types.ObjectId(), evidenceMode: 'metadata_only', evidenceFingerprint: 'fp-locked', modelId: 'gpt-6-luna', taxonomyVersion: TAXONOMY_VERSION,
        promptVersion: PROMPT_VERSION, classifiedAt: new Date(), confidenceMeaning: 'model_reported_uncalibrated', explanation: 'human',
        status: 'classified', reviewStatus: 'approved', modelOutput: { status: 'classified' },
      });
      await pass();
      assert.equal(calls.openai, 0, 'the human lock holds even when a pending attempt exists');
      assert.equal(await attemptStatus(ambiguous), 'submission_unknown');
      assert.equal(await attemptStatus(failed), 'failed');
      assert.equal((await UgcContentClassification.countDocuments({ contentId: locked._id })), 1);
    });

    test('an ambiguous provider failure keeps the full reservation committed and is not retried', async () => {
      await activatePolicy();
      const content = await seedPending();
      openaiMode = 'throw';
      await pass();
      assert.equal(calls.openai, 1);
      const entry = await Entry.findOne({ platformContentId: content.platformContentId }).lean();
      assert.equal(entry.state, 'settled');
      assert.equal(entry.unresolvedUnits, svc.toUnits(0.0066));
      assert.equal(await attemptStatus(content), 'submission_unknown');
      openaiMode = 'ok';
      await pass();
      assert.equal(calls.openai, 1, 'no second request');
    });

    test('a single-use authorization is never consumed by the pass, and the pass never falls back to one', async () => {
      const content = await seedPending();
      await UgcMultimediaAuthorization.create({
        code: 'ugc-production-multimedia-9', status: 'active', reservationUsd: 0.0066, remainingQuota: 1, maxQuota: 1, maxDurationSeconds: 30, maxFrames: 4,
        maxOutputTokens: 1024, promptVersion: PROMPT_VERSION, taxonomyVersion: TAXONOMY_VERSION, classificationModel: 'gpt-6-luna', transcriptionModel: 'gpt-transcribe',
        expiresAt: new Date(Date.now() + 3600 * 1000),
      });
      await pass();
      assert.equal(calls.openai, 0);
      const doc = await UgcMultimediaAuthorization.findOne({ code: 'ugc-production-multimedia-9' }).lean();
      assert.equal(doc.status, 'active');
      assert.equal(doc.remainingQuota, 1);
      assert.equal(await attemptStatus(content), 'pending');
    });

    test('the network call itself refuses any caller that does not hold a reserved financial authority', async () => {
      let fetched = 0;
      const evidence = evidenceFromStoredContent(await seedContent({ type: 'post' })).evidence;
      const admission = { admitted: true };
      await assert.rejects(
        classifyLiveWithAdmission(evidence, { env: ENV, allowLive: true, admission, fetch: async () => { fetched += 1; throw new Error('must not be reached'); } }),
        (error) => error.code === 'financial_authority_required' && error.submission === null
      );
      assert.equal(fetched, 0);
      // processAttempt refuses before the attempt is marked as submitted, so the content is not locked out.
      const content = await seedPending();
      const claimed = await claimAttempt({ owner: 'guard-test' });
      const refused = await processAttempt(claimed, evidenceFromStoredContent(content).evidence, { provider: 'openai', env: ENV, admission, allowLive: true, fetch: async () => { fetched += 1; throw new Error('must not be reached'); } });
      assert.equal(refused.ok, false);
      assert.equal(refused.code, 'financial_authority_required');
      assert.equal(fetched, 0);
      const stored = await UgcClassificationAttempt.findOne({ contentId: content._id }).lean();
      assert.equal(stored.submissionStarted, false);
      assert.equal(stored.attemptCount, 0);
    });

    test('the dispatcher, the deferred path and the historical upgrade reach paid inference only through a reservation', () => {
      const root = path.join(__dirname, '..', 'services', 'ugc');
      const sources = ['classification/lifecycle.js', 'media/sameInvocation.js'].map((file) => fs.readFileSync(path.join(root, file), 'utf8'));
      // Every call into the network classifier states its financial authority explicitly.
      for (const source of sources) {
        const calls = source.match(/classifyLiveWithAdmission\(/g) || [];
        const processCalls = source.match(/processAttempt\(/g) || [];
        assert.ok(calls.length + processCalls.length > 0);
      }
      assert.match(sources[0], /financialAuthority: options\.financialAuthority === true/);
      assert.match(sources[1], /financialAuthority: reservation !== null && reservation\.ok === true/);
      const dispatch = fs.readFileSync(path.join(root, 'sync/scheduledHttp.js'), 'utf8');
      assert.equal(/classifyLiveWithAdmission|classifyWithOpenAI/.test(dispatch), false, 'the dispatcher never calls the provider directly');
      // Inside the service tree, paid provider work is started from exactly these places: the reserved same-invocation
      // path, the governed pass, and the modules that define the calls. Anything new must be added here deliberately.
      const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (
        entry.isDirectory() ? walk(path.join(dir, entry.name)) : (entry.name.endsWith('.js') ? [path.join(dir, entry.name)] : [])
      ));
      const callers = (pattern) => walk(root).filter((file) => pattern.test(fs.readFileSync(file, 'utf8'))).map((file) => path.relative(root, file)).sort();
      assert.deepEqual(callers(/\bprepareMultimedia\(/), ['media/prepare.js', 'media/sameInvocation.js']);
      assert.deepEqual(callers(/\btranscribeAudio\(/), ['media/prepare.js', 'media/transcribe.js']);
      assert.deepEqual(callers(/\bclassifyLiveWithAdmission\(/), ['classification/lifecycle.js', 'classification/openai.js']);
      assert.deepEqual(callers(/\bprocessAttempt\(/), ['classification/lifecycle.js', 'media/sameInvocation.js']);
    });
  });

  describe('AI comparison stays isolated from classification', () => {
    test('classification never reads, writes or authorizes a comparison, and the policy cannot grant one', async () => {
      await activatePolicy();
      const content = await seedContent();
      await captureHandoff(content);
      await noteIngestedContent(content, options());
      const collections = (await mongoose.connection.db.listCollections().toArray()).map((row) => row.name);
      assert.equal(collections.some((name) => /comparison/i.test(name) && name !== 'ugc_ai_comparisons' && name !== 'ugc_ai_comparison_attempts'), false);
      assert.equal(await mongoose.connection.collection('ugc_ai_comparisons').countDocuments({}), 0);
      assert.equal(await mongoose.connection.collection('ugc_ai_comparison_attempts').countDocuments({}), 0);
      assert.equal(await BudgetDay.countDocuments({ provider: 'openai-comparison' }), 0);
      assert.equal(openaiRequests.every((request) => !JSON.stringify(request).toLowerCase().includes('compare')), true);
      const policy = await Policy.findOne({}).lean();
      assert.equal(policy.aiComparisonAuthorized, false);
      await assert.rejects(Policy.updateOne({ _id: policy._id }, { $set: { aiComparisonAuthorized: true } }, { runValidators: true }), { name: 'ValidationError' });
      const view = await readClassificationStatus({ env: ENV });
      assert.deepEqual(view.automatic.aiComparison, { runsAutomatically: false, authorizedByClassificationPolicy: false });
      // Structural guard: none of the automatic classification modules can reach the comparison code.
      const root = path.join(__dirname, '..', 'services', 'ugc');
      for (const file of ['media/sameInvocation.js', 'media/deferred.js', 'media/recurringPolicy.js', 'media/classificationAuthority.js', 'classification/eligibility.js', 'classification/automaticEligibility.js', 'operations/classificationStatus.js']) {
        const source = fs.readFileSync(path.join(root, file), 'utf8');
        assert.equal(/require\([^)]*comparison/i.test(source), false, file);
      }
      const dispatch = fs.readFileSync(path.join(root, 'sync/scheduledHttp.js'), 'utf8');
      assert.equal(/require\([^)]*comparison/i.test(dispatch), false, 'the dispatcher never starts a comparison');
    });
  });
});
