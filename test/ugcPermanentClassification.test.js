'use strict';

/**
 * Permanent automatic classification. Every eligible new post is queued, then classified by the worker with no
 * financial approval, ceiling or policy. Covers reels (with speech), images, carousels, existing and human-reviewed
 * content, collaborator deduplication, provider rate limits, ambiguous submissions, media that cannot be recovered,
 * duration bounds, the record-only spend ledger, cleanup telemetry and AI comparison isolation. Every provider
 * response is a deterministic mock: no OpenAI, transcription or Apify request leaves this process.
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
const Entry = require('../models/UgcClassificationSpendEntry');
const BudgetDay = require('../models/UgcBudgetDay');
const { OUTPUT_SCHEMA_VERSION, TAXONOMY_VERSION } = require('../services/ugc/classification/taxonomy');
const { PROMPT_VERSION } = require('../services/ugc/classification/prompt');
const { noteIngestedContent } = require('../services/ugc/classification/eligibility');
const { runClassificationPass, enqueueClassification, claimAttempt, processAttempt } = require('../services/ugc/classification/lifecycle');
const { evidenceFromStoredContent } = require('../services/ugc/classification/evidence');
const { classifyLiveWithAdmission } = require('../services/ugc/classification/openai');
const { assessAutomaticEligibility, SUPPORTED_AUTOMATIC_TYPES } = require('../services/ugc/classification/automaticEligibility');
const { processClassificationQueue } = require('../services/ugc/classification/historicalQueue');
const ledger = require('../services/ugc/classification/spendLedger');
const { LIMITS } = require('../services/ugc/media/limits');
const { resolveClassificationAuthority } = require('../services/ugc/media/classificationAuthority');
const { categorizeContent, buildHistoricalInventory } = require('../services/ugc/classification/historicalInventory');
const { readClassificationStatus } = require('../services/ugc/operations/classificationStatus');
const { recordAccountSyncOutcome } = require('../services/ugc/ingestion/accountSyncStatus');
const { captureMediaHandoffFromRaw, resetMediaHandoffsForTests, managedRoot, peekMediaHandoff } = require('../services/ugc/media');
const { removeJobObserved, createJob } = require('../services/ugc/media/storage');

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

describe('permanent automatic classification', { timeout: 240000 }, () => {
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
      Entry.createIndexes(),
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
      Entry.deleteMany({}),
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
      subgenre: spoken ? 'Web frontend programming' : 'Friendship vlogs',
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
        if (openaiMode === 'rate_limit') return { ok: false, status: 429, headers: { get: (name) => (name === 'retry-after' ? '45' : null) }, text: async () => JSON.stringify({ error: { code: 'rate_limit_exceeded' } }) };
        const reply = modelReply(request);
        return { ok: true, status: 200, text: async () => JSON.stringify(reply.body) };
      }
      throw new Error(`unexpected request ${href}`);
    };
  }

  function options(extra = {}) {
    return { env: ENV, runner, lookup, fetch: providerFetch(), ...extra };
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


  async function queued(content, { handoff = true } = {}) {
    if (handoff) await captureHandoff(content);
    return noteIngestedContent(content, options());
  }

  function drain(extra = {}) {
    return processClassificationQueue({ ...options(), maxPosts: 5, ...extra });
  }

  describe('a new reel with clearly audible mixed-language speech', () => {
    test('is queued with no provider call, then classified by the worker with the transcript as evidence', async () => {
      const content = await seedContent();
      await captureHandoff(content);
      const before = jobDirectories().length;

      const noted = await noteIngestedContent(content, options());
      assert.equal(noted.reason, 'new_post_queued');
      assert.equal(noted.processed, false);
      assert.deepEqual(calls, { media: 0, transcription: 0, openai: 0 }, 'queueing never calls a provider');
      const waiting = await UgcClassificationAttempt.findOne({ contentId: content._id }).lean();
      assert.equal(waiting.status, 'awaiting_evidence');
      assert.equal(waiting.queueSource, 'new_post');
      assert.equal(waiting.submissionStarted, false);

      const result = await drain();
      console.log('DRAIN', JSON.stringify(result));
      assert.equal(result.processed, 1);
      assert.deepEqual(calls, { media: 1, transcription: 1, openai: 1 }, 'one download, one transcription, one classification');
      const prompt = openaiRequests[0].input[1].content[0].text;
      assert.match(prompt, /kind=transcript/);
      assert.ok(prompt.includes('useState lets a component remember a value'), 'the transcript text is part of the request');
      assert.equal(openaiRequests[0].store, false);
      assert.equal(openaiRequests[0].input[1].content.filter((part) => part.type === 'input_image').length, 4, 'four frames');

      const rows = await UgcContentClassification.find({ contentId: content._id }).lean();
      assert.equal(rows.length, 1);
      const [stored] = rows;
      assert.equal(stored.active, true);
      assert.equal(stored.status, 'classified');
      assert.equal(stored.evidenceMode, 'multimodal');
      assert.equal(stored.primaryGenre, 'technology_ai');
      assert.deepEqual(stored.languages, ['Telugu', 'English']);
      assert.match(stored.detailedGenre, /React/);
      assert.equal(stored.subgenre, 'Web frontend programming');
      assert.match(stored.contentSummary, /useState/);
      assert.equal(stored.evidenceSupplied.transcript.state, 'received_text');
      assert.equal(stored.evidenceCoverage.transcript, true);
      const transcriptRefs = stored.modelOutput.evidenceReferences.filter((ref) => ref.kind === 'transcript');
      assert.equal(transcriptRefs.length, 1);
      // The transcript text itself is never persisted, only its state and length.
      assert.equal(JSON.stringify(stored).includes('useState lets a component'), false);

      const attempt = await UgcClassificationAttempt.findOne({ contentId: content._id }).lean();
      assert.equal(attempt.status, 'classified');
      assert.equal(attempt.chargeState, 'confirmed_usage');

      // The ledger records what happened. It does not decide anything.
      const entry = await Entry.findOne({ platformContentId: content.platformContentId }).lean();
      assert.equal(entry.state, 'settled');
      assert.equal(entry.policyCode, 'unrestricted');
      assert.equal(entry.confirmedUnits, ledger.toUnits(0.00105992));
      assert.equal(entry.estimatedUnits, ledger.toUnits(0.0045));
      assert.equal(entry.unresolvedUnits, 0);
      assert.equal(entry.transcription.transcriptState, 'received_text');
      const summary = await ledger.readSpendSummary({});
      assert.equal(summary.month.confirmedUsd, 0.00105992);
      assert.equal(summary.month.totalUsd, 0.00555992);
      assert.equal(summary.month.unresolvedUsd, 0);

      assert.equal(jobDirectories().length, before);
      assert.equal(entry.cleanup.state, 'cleanup_completed');
      assert.equal(JSON.stringify(entry.cleanup).includes('/'), false);
      const handoff = await UgcMediaHandoff.findOne({ platformContentId: content.platformContentId }).lean();
      assert.equal(handoff.status, 'consumed');
      assert.equal(handoff.ciphertext, '');

      const view = await readClassificationStatus({ env: ENV, includeFinancials: true });
      assert.equal(view.automatic.authority, 'unrestricted');
      assert.equal(view.pipeline.successful, 1);
      assert.equal(view.audioEvidence.withSpokenText, 1);
      assert.equal(view.expenditure.month.confirmedUsd, 0.00105992);
      const limited = await readClassificationStatus({ env: ENV, includeFinancials: false });
      assert.equal(limited.expenditure, undefined, 'amounts are withheld without the financial grant');
    });

    test('a spent daily ledger, a large month total and a huge unresolved balance never hold the post back', async () => {
      const dayKey = new Date().toISOString().slice(0, 10);
      await BudgetDay.create({ dayKey, provider: 'openai-multimedia-classification', limitUsd: 0.01, limitQuota: 1, settledUsd: 500, consumedQuota: 9999 });
      await Entry.create({
        policyCode: 'unrestricted', contentId: new mongoose.Types.ObjectId(), platformContentId: 'old-heavy', dayKey, monthKey: dayKey.slice(0, 7),
        state: 'settled', reservedUnits: ledger.toUnits(100), confirmedUnits: ledger.toUnits(100), unresolvedUnits: ledger.toUnits(200),
      });
      const content = await seedContent();
      await queued(content);
      const result = await drain();
      assert.equal(result.processed, 1);
      assert.equal(await UgcContentClassification.countDocuments({ contentId: content._id, active: true }), 1);
      const summary = await ledger.readSpendSummary({});
      assert.equal(summary.month.unresolvedUsd, 200, 'unresolved exposure stays visible and separate');
    });

    test('several queued posts are classified in one run, newest discovery first', async () => {
      const posts = [];
      for (let index = 0; index < 3; index += 1) {
        const content = await seedContent();
        await queued(content);
        posts.push(content);
      }
      const result = await drain();
      assert.equal(result.processed, 3);
      assert.equal(calls.openai, 3);
      assert.equal(await UgcContentClassification.countDocuments({ active: true }), 3);
    });
  });

  describe('other Instagram formats', () => {
    test('a single image and a carousel use the visual assets and caption, with no transcription', async () => {
      for (const type of ['image', 'carousel']) {
        const content = await seedContent({ type, caption: `A ${type} post about friends` });
        await queued(content);
      }
      const result = await drain();
      assert.equal(result.processed, 2);
      assert.equal(calls.transcription, 0, 'no unnecessary transcription');
      assert.equal(calls.openai, 2);
      const images = openaiRequests.map((request) => request.input[1].content.filter((part) => part.type === 'input_image').length).sort();
      assert.deepEqual(images, [1, 3]);
      const entries = await Entry.find({}).lean();
      assert.equal(entries.length, 2);
      for (const entry of entries) {
        assert.equal(entry.state, 'settled');
        assert.equal(entry.transcription.submitted, false);
        assert.equal(entry.estimatedUnits, 0);
      }
    });

    test('content that is not a supported format is never classified or recorded as spend', async () => {
      const unknown = await seedContent({ type: 'story' });
      assert.equal((await assessAutomaticEligibility(unknown)).code, 'unsupported_content_type');
      const youtube = { ...unknown, platform: 'youtube', contentType: 'video' };
      assert.equal((await assessAutomaticEligibility(youtube)).code, 'not_instagram_content');
      for (const type of ['reel', 'video', 'carousel', 'image']) assert.ok(SUPPORTED_AUTOMATIC_TYPES.has(type), type);
      await noteIngestedContent(unknown, options());
      await noteIngestedContent(youtube, options());
      assert.equal(await UgcContentClassification.countDocuments({}), 0, 'nothing was classified');
      assert.equal(await Entry.countDocuments({}), 0, 'nothing was recorded as spend');
      assert.deepEqual(calls, { media: 0, transcription: 0, openai: 0 });
    });

    test('a long reel is classified within the supported duration, and media beyond the decoder limit is left unclassified', async () => {
      durationSeconds = 95;
      const long = await seedContent();
      await queued(long);
      assert.equal((await drain()).processed, 1, 'there is no money-based duration limit');
      const frames = openaiRequests[0].input[1].content.filter((part) => part.type === 'input_image').length;
      assert.ok(frames >= 1 && frames <= LIMITS.maxFrames, 'the frame count stays technically bounded');

      calls = { media: 0, transcription: 0, openai: 0 };
      durationSeconds = 400;
      const tooLong = await seedContent();
      await queued(tooLong);
      const result = await drain();
      assert.equal(result.processed, 0);
      assert.equal(calls.openai, 0);
      assert.equal(calls.transcription, 0, 'no transcription is bought for media that will not be classified');
      assert.equal(await UgcContentClassification.countDocuments({ contentId: tooLong._id }), 0);
      const entry = await Entry.findOne({ platformContentId: tooLong.platformContentId }).lean();
      assert.equal(entry.state, 'released');
      assert.equal(entry.confirmedUnits + entry.estimatedUnits, 0);
      assert.equal(jobDirectories().length, 0);
    });

    test('a reel is never classified from its caption alone when no media can be obtained', async () => {
      const content = await seedContent();
      await queued(content, { handoff: false });
      const result = await drain();
      assert.equal(result.processed, 0);
      assert.deepEqual(calls, { media: 0, transcription: 0, openai: 0 });
      assert.equal(await UgcContentClassification.countDocuments({ contentId: content._id }), 0);
      const attempt = await UgcClassificationAttempt.findOne({ contentId: content._id }).lean();
      assert.notEqual(attempt.status, 'classified');
      assert.notEqual(attempt.modelCalled, true);
    });

    test('media that downloads as unavailable never reaches the model and is not recorded as spend', async () => {
      openaiMode = 'media_404';
      const content = await seedContent();
      await queued(content);
      await drain();
      assert.equal(calls.openai, 0);
      assert.equal(await UgcContentClassification.countDocuments({}), 0);
      const summary = await ledger.readSpendSummary({});
      assert.equal(summary.allTime.confirmedUsd + summary.allTime.estimatedUsd, 0);
    });
  });

  describe('existing content never triggers another paid inference during synchronization', () => {
    test('a classified reel that is re-synchronized with new metrics and a new caption costs nothing', async () => {
      const content = await seedContent();
      await queued(content);
      await drain();
      assert.equal(calls.openai, 1);
      const spentBefore = (await ledger.readSpendSummary({})).month.totalUsd;

      await UgcContent.updateOne({ _id: content._id }, { $set: { 'caption.value': 'A completely different caption', lastObservedAt: new Date() } });
      const changed = await UgcContent.findById(content._id).lean();
      await captureHandoff(changed, { expectDurable: false });
      const again = await noteIngestedContent(changed, options());
      assert.equal(again.reason, 'already_classified');
      assert.equal(again.duplicate, true);
      const second = await drain();
      assert.equal(second.processed, 0);
      assert.deepEqual(calls, { media: 1, transcription: 1, openai: 1 }, 'no download, no transcription, no inference');
      assert.equal((await ledger.readSpendSummary({})).month.totalUsd, spentBefore);
      assert.equal(await UgcContentClassification.countDocuments({ contentId: content._id }), 1);
      assert.equal(await Entry.countDocuments({}), 1);
    });

    test('human-reviewed and locked classifications are permanently protected', async () => {
      const reviewed = await seedContent();
      await seedClassification(reviewed, { reviewStatus: 'corrected', locked: true });
      await captureHandoff(reviewed);
      assert.equal((await noteIngestedContent(reviewed, options())).reason, 'human_reviewed_or_locked');
      const locked = await seedContent();
      await seedClassification(locked, { locked: true });
      await captureHandoff(locked);
      assert.equal((await noteIngestedContent(locked, options())).reason, 'human_reviewed_or_locked');
      assert.equal((await drain()).processed, 0);
      assert.deepEqual(calls, { media: 0, transcription: 0, openai: 0 });
      assert.equal(await Entry.countDocuments({}), 0);
    });

    test('a failed, insufficient or ambiguous earlier attempt is never retried automatically', async () => {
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
      assert.equal((await drain()).processed, 0);
      assert.deepEqual(calls, { media: 0, transcription: 0, openai: 0 });
    });

    test('a collaborator post seen through two accounts has one canonical content id and one classification', async () => {
      const content = await seedContent({ platformContentId: 'collab-canonical-1' });
      await assert.rejects(seedContent({ platformContentId: 'collab-canonical-1' }), /E11000|duplicate key/);
      assert.equal(await UgcContent.countDocuments({ platformContentId: 'collab-canonical-1' }), 1);
      await captureHandoff(content);
      await Promise.all([noteIngestedContent(content, options()), noteIngestedContent(content, options())]);
      assert.equal(await UgcClassificationAttempt.countDocuments({ contentId: content._id }), 1);
      await Promise.all([drain(), drain()]);
      assert.equal(calls.openai, 1, 'exactly one paid inference');
      assert.equal(calls.transcription, 1);
      assert.equal(await UgcContentClassification.countDocuments({ contentId: content._id }), 1);
      assert.equal(await Entry.countDocuments({ platformContentId: 'collab-canonical-1' }), 1);
    });
  });

  describe('provider rate limits and ambiguous submissions', () => {
    test('an OpenAI 429 keeps the post queued, records no failure and no unresolved charge, and waits for the retry time', async () => {
      openaiMode = 'rate_limit';
      const content = await seedContent();
      await queued(content);
      const now = new Date();
      const result = await drain({ now });
      assert.equal(result.processed, 0);
      assert.equal(calls.openai, 1, 'the loop does not hammer a limited provider');
      const attempt = await UgcClassificationAttempt.findOne({ contentId: content._id }).lean();
      assert.equal(attempt.status, 'awaiting_evidence');
      assert.equal(attempt.ambiguous, false);
      assert.equal(attempt.queueAttempts, 0, 'a rate limit is not a failure');
      assert.ok(attempt.queueNextAt.getTime() >= now.getTime() + 40 * 1000, 'the Retry-After wait is honoured');
      const entry = await Entry.findOne({ platformContentId: content.platformContentId }).lean();
      assert.equal(entry.unresolvedUnits, 0);
      assert.equal(entry.confirmedUnits, 0, 'the classification was never charged');
      assert.equal(entry.classification.submitted, false);

      // Before the retry time nothing is sent; afterwards the same post is classified.
      openaiMode = 'ok';
      assert.equal((await drain({ now: new Date(now.getTime() + 10 * 1000) })).processed, 0);
      assert.equal(calls.openai, 1);
      const later = await drain({ now: new Date(now.getTime() + 5 * 60 * 1000) });
      assert.equal(later.processed, 1);
      assert.equal(await UgcContentClassification.countDocuments({ contentId: content._id, active: true }), 1);
    });

    test('an ambiguous provider submission retains its estimate as unresolved and is never retried or fallen back', async () => {
      openaiMode = 'throw';
      const content = await seedContent();
      await queued(content);
      const first = await drain();
      assert.equal(first.processed, 0);
      assert.equal(calls.openai, 1, 'one request, no automatic retry');
      const entry = await Entry.findOne({ platformContentId: content.platformContentId }).lean();
      assert.equal(entry.state, 'settled');
      assert.equal(entry.unresolvedUnits > 0, true, 'the estimate is retained as unresolved exposure');
      assert.equal(entry.confirmedUnits, 0, 'no charge is invented as confirmed');
      const summary = await ledger.readSpendSummary({});
      assert.equal(summary.month.unresolvedUsd > 0, true);
      openaiMode = 'ok';
      await drain();
      await captureHandoff(await UgcContent.findById(content._id).lean(), { expectDurable: false });
      await noteIngestedContent(await UgcContent.findById(content._id).lean(), options());
      await drain();
      assert.equal(calls.openai, 1);
      assert.equal(await Entry.countDocuments({}), 1);
      assert.equal(jobDirectories().length, 0);
    });
  });

  describe('historical content and the inventory', () => {
    test('a historical collection post is queued only by the administrator’s choice and keeps its source', async () => {
      const historical = await seedContent();
      await UgcContent.updateOne({ _id: historical._id }, { $set: { collectionSource: 'historical_backfill' } });
      const noted = await noteIngestedContent(await UgcContent.findById(historical._id).lean(), options());
      assert.equal(noted.reason, 'historical_import', 'the recurring path never enrols a historical import by itself');
      assert.equal(await UgcClassificationAttempt.countDocuments({}), 0);
    });

    test('the inventory separates every historical state and only never-submitted content is backfill-eligible', async () => {
      const unsupported = { platform: 'youtube', contentType: 'video', platformContentId: 'yt' };
      const base = { platform: 'instagram', contentType: 'reel', platformContentId: 'ig' };
      const closed = (category, extra = {}) => categorizeContent({ content: base, handoffReady: false, ...extra }).category === category;
      assert.equal(categorizeContent({ content: unsupported }).category, 'unsupported');
      assert.equal(categorizeContent({ content: { ...base, contentType: 'story' } }).category, 'unsupported');
      assert.ok(closed('classified', { classification: { status: 'classified', reviewStatus: 'unreviewed' } }));
      assert.ok(closed('human_reviewed', { classification: { status: 'classified', reviewStatus: 'approved', locked: true } }));
      assert.ok(closed('failed', { attempt: { status: 'provider_failed' } }));
      assert.ok(closed('failed', { attempt: { status: 'submission_unknown', ambiguous: true } }));
      assert.ok(closed('unclassified_missing_media', {}));
      assert.equal(categorizeContent({ content: base, handoffReady: true }).category, 'unclassified_media_ready');
      assert.equal(categorizeContent({ content: base, handoffReady: true }).backfillEligible, true);
      const eligible = await seedContent();
      const classified = await seedContent();
      await seedClassification(classified);
      await captureHandoff(eligible);
      const inventory = await buildHistoricalInventory();
      assert.equal(inventory.total, 2);
      assert.equal(inventory.categories.unclassified_media_ready, 1);
      assert.equal(inventory.categories.classified, 1);
      assert.equal(inventory.backfill.reclassifiesExisting, false);
      assert.equal(inventory.writes, false);
      assert.equal(inventory.providerRequests, 0);
    });
  });

  describe('every paid call needs a reserved authority, which is never refused for money', () => {
    test('the network call itself refuses any caller that does not hold a reserved authority', async () => {
      let fetched = 0;
      const evidence = evidenceFromStoredContent(await seedContent({ type: 'image' })).evidence;
      await assert.rejects(
        classifyLiveWithAdmission(evidence, { env: ENV, allowLive: true, admission: { admitted: true }, fetch: async () => { fetched += 1; throw new Error('must not be reached'); } }),
        (error) => error.code === 'financial_authority_required' && error.submission === null
      );
      assert.equal(fetched, 0);
      const content = await seedContent({ type: 'image' });
      const queuedAttempt = await enqueueClassification({ contentId: content._id, platform: 'instagram', platformContentId: content.platformContentId }, evidenceFromStoredContent(content).evidence, { env: ENV });
      assert.ok(queuedAttempt.attempt);
      const claimed = await claimAttempt({ owner: 'guard-test' });
      const refused = await processAttempt(claimed, evidenceFromStoredContent(content).evidence, { provider: 'openai', env: ENV, admission: { admitted: true }, allowLive: true, fetch: async () => { fetched += 1; throw new Error('must not be reached'); } });
      assert.equal(refused.ok, false);
      assert.equal(refused.code, 'financial_authority_required');
      assert.equal(fetched, 0);
      const stored = await UgcClassificationAttempt.findOne({ contentId: content._id }).lean();
      assert.equal(stored.submissionStarted, false);
    });

    test('the unrestricted authority reserves without any amount, quota or expiry', async () => {
      const authority = await resolveClassificationAuthority({ env: ENV });
      assert.equal(authority.ok, true);
      assert.equal(authority.kind, 'unrestricted');
      assert.equal(authority.authorizedUsd, null);
      const content = await seedContent();
      const reservation = await authority.reserve({ contentId: content._id, platformContentId: content.platformContentId });
      assert.equal(reservation.ok, true);
      assert.equal(reservation.authorization.kind, 'unrestricted');
      const duplicate = await authority.reserve({ contentId: content._id, platformContentId: content.platformContentId });
      assert.equal(duplicate.ok, false, 'the one concurrency rule: a post is never processed twice at once');
      assert.equal(duplicate.code, 'content_in_progress');
    });

    test('the single-use authorization is used only for an explicit multimedia upgrade', async () => {
      const upgrade = await resolveClassificationAuthority({ env: ENV, multimediaUpgrade: true });
      assert.equal(upgrade.ok, false, 'an upgrade still needs its own grant');
      const named = await resolveClassificationAuthority({ env: ENV, authorizationCode: 'ugc-production-multimedia-9' });
      assert.equal(named.ok, false);
    });

    test('the dispatcher reaches paid inference only through the reserved paths', () => {
      const root = path.join(__dirname, '..', 'services', 'ugc');
      const dispatch = fs.readFileSync(path.join(root, 'sync/scheduledHttp.js'), 'utf8');
      assert.equal(/classifyLiveWithAdmission|classifyWithOpenAI/.test(dispatch), false, 'the dispatcher never calls the provider directly');
      const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (
        entry.isDirectory() ? walk(path.join(dir, entry.name)) : (entry.name.endsWith('.js') ? [path.join(dir, entry.name)] : [])
      ));
      const callers = (pattern) => walk(root).filter((file) => pattern.test(fs.readFileSync(file, 'utf8'))).map((file) => path.relative(root, file)).sort();
      assert.deepEqual(callers(/\bprepareMultimedia\(/), ['media/prepare.js', 'media/sameInvocation.js']);
      assert.deepEqual(callers(/\bclassifyLiveWithAdmission\(/), ['classification/lifecycle.js', 'classification/openai.js']);
      assert.deepEqual(callers(/\bprocessAttempt\(/), ['classification/lifecycle.js', 'media/sameInvocation.js']);
    });
  });

  describe('AI comparison stays manual and isolated from classification', () => {
    test('classification never reads, writes or authorizes a comparison', async () => {
      const content = await seedContent();
      await queued(content);
      await drain();
      assert.equal(await mongoose.connection.collection('ugc_ai_comparisons').countDocuments({}), 0);
      assert.equal(await mongoose.connection.collection('ugc_ai_comparison_attempts').countDocuments({}), 0);
      assert.equal(await BudgetDay.countDocuments({ provider: 'openai-comparison' }), 0);
      assert.equal(openaiRequests.every((request) => !JSON.stringify(request).toLowerCase().includes('compare')), true);
      const view = await readClassificationStatus({ env: ENV });
      assert.deepEqual(view.automatic.aiComparison, { runsAutomatically: false, authorizedByClassificationPolicy: false });
      const root = path.join(__dirname, '..', 'services', 'ugc');
      for (const file of ['media/sameInvocation.js', 'media/classificationAuthority.js', 'classification/eligibility.js', 'classification/automaticEligibility.js', 'classification/historicalQueue.js', 'operations/classificationStatus.js']) {
        const source = fs.readFileSync(path.join(root, file), 'utf8');
        assert.equal(/require\([^)]*comparison/i.test(source), false, file);
      }
      const dispatch = fs.readFileSync(path.join(root, 'sync/scheduledHttp.js'), 'utf8');
      assert.equal(/require\([^)]*comparison/i.test(dispatch), false, 'the dispatcher never starts a comparison');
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
});
