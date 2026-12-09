'use strict';

const assert = require('node:assert/strict');
const { after, before, describe, test } = require('node:test');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

const {
  LIMITS,
  FRAME_POLICY,
  frameCountForDuration,
  validateMediaUrl,
  createJob,
  removeJob,
  recoverAbandoned,
  managedRoot,
  planMediaDownload,
  acquireApprovedMedia,
  prepareMultimedia,
  buildEvidencePackage,
  admitMultimedia,
  estimateTranscriptionUsd,
  transcribeAudio,
  inventoryProviderContent,
  OPERATIONAL_STATES,
  planMediaHandoff,
  captureMediaHandoffFromRaw,
  claimMediaHandoff,
  peekMediaHandoff,
  resetMediaHandoffsForTests,
  describeBinaries,
  markDurableConsumed,
} = require('../services/ugc/media');
const { presentInstagramItem } = require('../services/ugc/normalizers/instagram');
const { noteIngestedContent, contentNeedsVisualEvidence } = require('../services/ugc/classification/eligibility');
const { buildResponsesRequest, buildMultimodalResponsesRequest } = require('../services/ugc/classification/openai');
const { PROMPT_VERSION } = require('../services/ugc/classification/prompt');
const { enqueueClassification } = require('../services/ugc/classification/lifecycle');
const { reviewClassification } = require('../services/ugc/classification/review');
const { buildEvidence } = require('../services/ugc/classification/evidence');
const { sanitizeClassification, validateClassification } = require('../services/ugc/classification/validate');
const UgcContentClassification = require('../models/UgcContentClassification');
const UgcClassificationAttempt = require('../models/UgcClassificationAttempt');
const { seedEligibleContent } = require('./helpers/ugcEligibleContent');

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0x00, 0x00]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
const MP4 = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom'), Buffer.alloc(32)]);

function writeFixture(name, bytes) {
  const file = path.join(os.tmpdir(), `ugc-media-fixture-${name}-${crypto.randomBytes(4).toString('hex')}`);
  fs.writeFileSync(file, bytes);
  return file;
}

function mockRunner(binary, args) {
  const output = args[args.length - 1];
  if (String(binary).includes('ffprobe') || args.includes('-print_format')) {
    return Promise.resolve({
      code: 0,
      stdout: JSON.stringify({
        format: { duration: '30.0' },
        streams: [
          { codec_type: 'video', codec_name: 'h264', width: 720, height: 1280 },
          { codec_type: 'audio', codec_name: 'aac' },
        ],
      }),
      stderr: '',
    });
  }
  if (args.includes('volumedetect')) {
    return Promise.resolve({ code: 0, stdout: '', stderr: 'mean_volume: -12.0 dB' });
  }
  if (typeof output === 'string' && output.endsWith('.jpg')) {
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, JPEG);
  }
  if (typeof output === 'string' && output.endsWith('.mp3')) {
    fs.writeFileSync(output, Buffer.from('ID3'));
  }
  return Promise.resolve({ code: 0, stdout: '', stderr: '' });
}

describe('UGC multimedia preparation', () => {
  let mongo;
  let baseline;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri('ugc_media_multimedia_test'));
    await Promise.all([UgcContentClassification.createIndexes(), UgcClassificationAttempt.createIndexes()]);
    baseline = {
      contentId: new mongoose.Types.ObjectId(),
      platformContentId: 'already-classified-1',
    };
    const evidence = buildEvidence({
      platform: 'instagram',
      platformContentId: baseline.platformContentId,
      caption: 'An existing locked classification stays put.',
      contentFormat: 'reel',
    }).evidence;
    const attempt = await UgcClassificationAttempt.create({
      idempotencyKey: `content:${baseline.contentId}`,
      contentId: baseline.contentId,
      platform: 'instagram',
      platformContentId: baseline.platformContentId,
      evidenceFingerprint: evidence.fingerprint,
      taxonomyVersion: 'ugc-genres-1',
      promptVersion: 'ugc-genre-prompt-1',
      modelId: 'gpt-6-luna',
      status: 'classified',
      attemptCount: 1,
      maxAttempts: 1,
      submissionStarted: true,
    });
    await UgcContentClassification.create({
      contentId: baseline.contentId,
      platform: 'instagram',
      platformContentId: baseline.platformContentId,
      version: 1,
      active: true,
      locked: true,
      primaryGenre: 'lifestyle',
      secondaryGenres: [],
      presentationStyle: 'unknown',
      promotionalIntent: 'none',
      evidenceMode: 'metadata_only',
      evidenceFingerprint: evidence.fingerprint,
      modelId: 'gpt-6-luna',
      taxonomyVersion: 'ugc-genres-1',
      promptVersion: 'ugc-genre-prompt-1',
      classifiedAt: new Date('2026-12-03T00:00:00.000Z'),
      confidenceMeaning: 'model_reported_uncalibrated',
      explanation: 'Existing classification.',
      status: 'classified',
      reviewStatus: 'approved',
      modelOutput: { primaryGenre: 'lifestyle' },
      sourceAttemptId: attempt._id,
    });
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
    recoverAbandoned({ now: new Date(Date.now() + LIMITS.staleDirectoryMs + 1000), staleMs: 1 });
  });

  test('provider inventory distinguishes permalinks from downloadable media', () => {
    const inventory = inventoryProviderContent({
      platformContentId: { value: '1', availability: 'present' },
      contentType: { value: 'reel', availability: 'present' },
      caption: { value: 'hi', availability: 'present' },
      contentUrl: { value: 'https://www.instagram.com/reel/abc/', availability: 'present' },
      thumbnailUrl: { value: 'https://scontent.cdninstagram.com/v/t51.jpg', availability: 'present' },
      durationSeconds: { value: 29, availability: 'present' },
    });
    assert.equal(inventory.permalinkIsMedia, false);
    assert.equal(inventory.thumbnailUrlPresent, true);
    assert.equal(inventory.videoUrlPresent, false);
    assert.equal(inventory.storedOnCanonicalContent.videoUrl, false);
    assert.equal(inventory.carouselChildrenPresent, false);
  });

  test('frame policy matches the proposed adaptive bands', () => {
    assert.equal(frameCountForDuration(15).frames, 4);
    assert.equal(frameCountForDuration(30).frames, 4);
    assert.equal(frameCountForDuration(45).frames, 6);
    assert.equal(frameCountForDuration(90).frames, 8);
    assert.equal(frameCountForDuration(150).frames, 12);
    assert.equal(frameCountForDuration(181).ok, false);
    assert.equal(FRAME_POLICY.length, 4);
  });

  test('SSRF and permalink media inputs are rejected', async () => {
    assert.equal((await validateMediaUrl('http://example.com/a.mp4')).code, 'https_required');
    assert.equal((await validateMediaUrl('https://www.instagram.com/reel/abc/')).code, 'permalink_is_not_media');
    assert.equal((await validateMediaUrl('https://evil.example/a.mp4')).code, 'host_not_approved');
    assert.equal((await validateMediaUrl('https://scontent.cdninstagram.com/v/t.jpg', {
      lookup: async () => [{ address: '127.0.0.1' }],
    })).code, 'private_address');
  });

  test('media download stays disabled without dual approval', async () => {
    const plan = await planMediaDownload('https://scontent.cdninstagram.com/v/t.jpg', {
      lookup: async () => [{ address: '1.2.3.4' }],
      env: {},
    });
    assert.equal(plan.ok, false);
    assert.equal(plan.downloads, false);
    assert.equal(plan.code, 'media_download_disabled');
    const acquired = await acquireApprovedMedia('https://scontent.cdninstagram.com/v/t.jpg', {
      lookup: async () => [{ address: '1.2.3.4' }],
      approvedDownload: true,
      env: { UGC_MEDIA_DOWNLOAD_ENABLED: 'true' },
      fetch: async () => ({ ok: true, status: 200, headers: { get: () => 'image/jpeg' }, body: (async function* () { yield JPEG; }()) }),
    });
    assert.equal(acquired.ok, true);
    assert.equal(acquired.downloads, true);
  });

  test('temporary jobs are created under os.tmpdir and cleaned on success and failure', async () => {
    const root = managedRoot();
    assert.equal(root.startsWith(os.tmpdir()), true);
    const job = createJob();
    assert.match(path.basename(job.directory), /^job-[a-f0-9]{32}$/);
    fs.writeFileSync(path.join(job.directory, 'source.mp4'), MP4);
    const removed = removeJob(job.directory);
    assert.equal(removed.removed, true);
    assert.equal(fs.existsSync(job.directory), false);

    const abandoned = createJob();
    const recordPath = path.join(abandoned.directory, 'job.json');
    const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
    // Use a non-existent PID so reclaim treats the workspace as abandoned.
    record.pid = 2147483646;
    record.startedAt = new Date(Date.now() - LIMITS.staleDirectoryMs - 1000).toISOString();
    fs.writeFileSync(recordPath, `${JSON.stringify(record)}\n`);
    const recovery = recoverAbandoned({ now: new Date(), staleMs: LIMITS.staleDirectoryMs });
    assert.equal(recovery.removed.includes(path.basename(abandoned.directory)), true);

    const active = createJob();
    const keep = recoverAbandoned({ now: new Date(), staleMs: LIMITS.staleDirectoryMs });
    assert.equal(keep.kept.includes(path.basename(active.directory)), true);
    removeJob(active.directory);
  });

  test('image, reel, and carousel preparation produce evidence without live OpenAI calls', async () => {
    const image = writeFixture('image.jpg', JPEG);
    const video = writeFixture('video.mp4', MP4);
    const slideA = writeFixture('slide-a.jpg', JPEG);
    const slideB = writeFixture('slide-b.jpg', JPEG);
    const imageResult = await prepareMultimedia({
      platform: 'instagram',
      platformContentId: 'image-1',
      contentType: 'image',
      caption: 'A campus workshop poster.',
      localSource: image,
    }, { runner: mockRunner });
    assert.equal(imageResult.providerCalls, 0);
    assert.equal(imageResult.attemptConsumed, false);
    assert.equal(imageResult.liveSubmission, 'disabled');
    assert.equal(imageResult.evidence.mode, 'visual');
    assert.equal(imageResult.report.cleanupResult, 'removed');
    assert.equal(imageResult.report.remaining, 0);

    const reel = await prepareMultimedia({
      platform: 'instagram',
      platformContentId: 'reel-1',
      contentType: 'reel',
      caption: 'A short coding tip.',
      localSource: video,
    }, { runner: mockRunner });
    assert.equal(reel.report.frames > 0, true);
    assert.equal(reel.report.audioExtracted, true);
    assert.equal(reel.transcription.submitted, false);
    assert.equal(reel.transcription.code, 'openai_key_missing');
    assert.equal(OPERATIONAL_STATES.includes(reel.operationalState) || reel.operationalState === 'human_review_required' || reel.operationalState === 'ready_for_classification', true);
    assert.equal(reel.report.cleanupResult, 'removed');

    const carousel = await prepareMultimedia({
      platform: 'instagram',
      platformContentId: 'carousel-1',
      contentType: 'carousel',
      caption: 'Three slides about placements.',
      localSlides: [slideA, slideB, slideA, slideB, slideA],
    }, { runner: mockRunner });
    assert.equal(carousel.evidence.coverage.slidesProcessed <= LIMITS.maxCarouselSlides, true);
    assert.equal(carousel.evidence.coverage.slidesComplete, false);
    assert.equal(carousel.evidence.missingEvidence.includes('carousel_slides'), true);
    assert.equal(carousel.report.cleanupResult, 'removed');

    for (const file of [image, video, slideA, slideB]) fs.rmSync(file, { force: true });
  });

  test('audio extraction, mocked transcription, and multimodal request packaging stay offline', async () => {
    const estimate = estimateTranscriptionUsd(29.133);
    assert.equal(estimate.ok, true);
    assert.equal(estimate.model, 'gpt-transcribe');
    assert.equal(estimate.usdPerMinute, 0.0045);
    assert.equal(estimate.maximumUsd, 0.0045);
    const denied = await transcribeAudio(writeFixture('audio.bin', Buffer.from('ID3')), {
      durationSeconds: 29,
      approvedTranscription: true,
    });
    assert.equal(denied.submitted, false);
    assert.equal(denied.code, 'openai_key_missing');

    const packaged = buildEvidencePackage({
      platform: 'instagram',
      platformContentId: 'pack-1',
      caption: 'Tutorial caption',
      contentType: 'reel',
      frames: [{ timestampSeconds: 3 }, { timestampSeconds: 12 }],
      slides: [],
      audio: { present: true, speechLikely: true },
      transcript: null,
    });
    assert.equal(packaged.evidence.mode, 'visual');
    assert.equal(packaged.evidence.missingEvidence.includes('transcript'), true);
    assert.equal(packaged.evidence.coverage.sampledFramesRepresentEveryEvent, false);

    const request = buildMultimodalResponsesRequest(packaged.evidence, [{ bytes: JPEG, contentType: 'image/jpeg' }]);
    assert.equal(request.store, false);
    assert.equal(request.input[1].content.some((part) => part.type === 'input_image'), true);
    assert.equal(request.input[1].content.some((part) => part.type === 'input_text'), true);
    assert.equal(JSON.stringify(request.input[1]).includes('complete video'), false);
  });

  test('existing classified content bypasses media processing and collaborative duplicates do not submit twice', async () => {
    const video = writeFixture('bypass.mp4', MP4);
    const bypass = await prepareMultimedia({
      platform: 'instagram',
      platformContentId: baseline.platformContentId,
      contentType: 'reel',
      localSource: video,
      stored: { classification: { primaryGenre: 'lifestyle' }, attempt: { submissionStarted: true, status: 'classified' } },
    }, { runner: mockRunner });
    assert.equal(bypass.bypassed, true);
    assert.equal(bypass.reason, 'stored_classification');
    assert.equal(bypass.attemptConsumed, false);

    const delayed = {
      runner: async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return mockRunner(...args);
      },
    };
    const firstPromise = prepareMultimedia({
      platform: 'instagram',
      platformContentId: 'concurrent-1',
      contentType: 'image',
      localSource: writeFixture('c1.jpg', JPEG),
      caption: 'Shared collaborative post',
    }, delayed);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const raced = await prepareMultimedia({
      platform: 'instagram',
      platformContentId: 'concurrent-1',
      contentType: 'image',
      localSource: writeFixture('c2.jpg', JPEG),
      caption: 'Shared collaborative post',
    }, { runner: mockRunner });
    const first = await firstPromise;
    assert.equal(first.ok, true);
    assert.equal(raced.ok, false);
    assert.equal(raced.code, 'duplicate_job');
    fs.rmSync(video, { force: true });
  });

  test('financial admission blocks unauthorized multimedia spend', () => {
    const admission = admitMultimedia({ images: 6, width: 720, height: 1280, transcriptionUsd: 0.0045 });
    assert.equal(admission.admitted, false);
    assert.equal(admission.liveSubmission, 'disabled');
    assert.equal(admission.purchases, false);
    assert.equal(admission.recurring, false);
    assert.equal(admission.monthlyPlanningAuthorized, false);
    assert.equal(admission.classification.maximumReservationUsd > 0.000456, true);
    assert.equal(admission.maximumUsd > admission.expectedUsd, true);
    assert.equal(admission.classification.imageMultiplierVerifiedForGpt6Luna, false);
    assert.equal(admission.classification.planningMultiplier, 1.46);
  });

  test('invalid and unavailable media route to human review without consuming an AI attempt', async () => {
    const unavailable = await prepareMultimedia({
      platform: 'instagram',
      platformContentId: 'missing-media',
      contentType: 'reel',
      caption: 'No media file',
    });
    assert.equal(unavailable.operationalState, 'media_unavailable');
    assert.equal(unavailable.attemptConsumed, false);
    const youtube = await prepareMultimedia({
      platform: 'youtube',
      platformContentId: 'yt-1',
      contentType: 'video',
      localSource: writeFixture('yt.mp4', MP4),
    }, { runner: mockRunner });
    assert.equal(youtube.reason, 'youtube_not_classified');
    assert.equal(youtube.attemptConsumed, false);
  });

  test('timeout cleanup removes temporary files', async () => {
    const video = writeFixture('timeout.mp4', MP4);
    const timed = await prepareMultimedia({
      platform: 'instagram',
      platformContentId: 'timeout-1',
      contentType: 'reel',
      caption: 'Timeout case',
      localSource: video,
    }, {
      runner: async () => {
        throw Object.assign(new Error('timeout'), { code: 'processing_timeout' });
      },
    });
    assert.equal(timed.operationalState, 'human_review_required');
    assert.equal(timed.report.cleanupResult, 'removed');
    assert.equal(timed.report.remaining, 0);
    fs.rmSync(video, { force: true });
  });

  test('human review and permanent classification make zero AI calls and leave existing rows intact', async () => {
    const before = await UgcContentClassification.findOne({ contentId: baseline.contentId, active: true }).lean();
    const reviewed = await reviewClassification({
      classificationId: String(before._id),
      action: 'approve',
      reviewerId: 'reviewer-media',
      note: 'No AI call.',
    });
    assert.equal(reviewed.ok, true);
    assert.equal(reviewed.classification.primaryGenre, 'lifestyle');
    await seedEligibleContent({ contentId: baseline.contentId, platformContentId: baseline.platformContentId });
    const duplicate = await enqueueClassification({
      contentId: baseline.contentId,
      platform: 'instagram',
      platformContentId: baseline.platformContentId,
    }, buildEvidence({
      platform: 'instagram',
      platformContentId: baseline.platformContentId,
      caption: 'Changed caption must not reclassify.',
      contentFormat: 'reel',
    }).evidence, { approvedValidationWrite: true, modelId: 'gpt-6-luna-new' });
    assert.equal(duplicate.duplicate, true);
    const after = await UgcContentClassification.find({ contentId: baseline.contentId }).lean();
    assert.equal(after.length, 1);
    assert.equal(after[0].primaryGenre, 'lifestyle');
    assert.equal(String(after[0]._id), String(before._id));
  });

  test('production multimedia execution remains disabled', () => {
    assert.notEqual(process.env.UGC_MEDIA_DOWNLOAD_ENABLED, 'true');
    assert.notEqual(process.env.UGC_TRANSCRIPTION_ENABLED, 'true');
    assert.notEqual(process.env.UGC_CLASSIFICATION_ENABLED, 'true');
    const textOnly = buildResponsesRequest(buildEvidence({
      platform: 'instagram',
      platformContentId: 'text-only',
      caption: 'Caption only',
    }).evidence);
    assert.equal(typeof textOnly.input[1].content, 'string');
  });

  test('sanitizeClassification removes blank missingEvidence entries that previously failed validation', () => {
    const evidence = buildEvidence({
      platform: 'instagram',
      platformContentId: '3930219418973018757',
      caption: 'Besties beyond the office',
      contentFormat: 'reel',
    }).evidence;
    const raw = {
      schemaVersion: 'ugc-classification-1',
      taxonomyVersion: 'ugc-genres-1',
      promptVersion: PROMPT_VERSION,
      modelId: 'gpt-6-luna',
      status: 'insufficient_evidence',
      primaryGenre: 'unclassified',
      secondaryGenres: [],
      presentationStyle: 'unknown',
      promotionalIntent: 'unknown',
      sponsorshipIndicators: [],
      explanation: 'Caption hashtags alone are insufficient without visual evidence.',
      evidenceReferences: [{ id: 'caption', kind: 'caption' }],
      abstained: true,
      modelConfidence: null,
      topics: ['', 'friends'],
      contentFormat: 'reel',
      language: null,
      keywords: [' '],
      evidenceTypes: ['metadata_only'],
      confidenceIndicator: 'insufficient',
      missingEvidence: ['', 'transcript', '  '],
      reviewRequired: true,
    };
    const unsanitized = { ...raw };
    // Bypass sanitize by checking the string-list rule directly.
    assert.equal(Array.isArray(unsanitized.missingEvidence) && unsanitized.missingEvidence.every((item) => typeof item === 'string' && item.trim()), false);
    const sanitized = sanitizeClassification(raw);
    const validated = validateClassification(sanitized, evidence);
    assert.deepEqual(sanitized.missingEvidence, ['transcript']);
    assert.deepEqual(sanitized.topics, ['friends']);
    assert.deepEqual(sanitized.keywords, []);
    assert.equal(validated.ok, true);
  });

  test('media handoff blocks classified content and redacts signed URLs from the durable surface', async () => {
    const bins = describeBinaries();
    assert.equal(typeof bins.localBin, 'string');
    const ready = await planMediaHandoff({
      providerContent: {
        platformContentId: { value: 'handoff-1', availability: 'present' },
        contentType: { value: 'reel', availability: 'present' },
        contentUrl: { value: 'https://www.instagram.com/reel/abc/', availability: 'present' },
        thumbnailUrl: {
          value: 'https://scontent.cdninstagram.com/v/t51.jpg?oe=7FFFFFFF&oh=1',
          availability: 'present',
          signedOrTemporary: 'appears_signed',
          expiry: '2030-01-01T00:00:00.000Z',
        },
        videoUrl: {
          value: 'https://scontent.cdninstagram.com/v/t50.mp4?oe=7FFFFFFF&oh=1',
          availability: 'present',
          signedOrTemporary: 'appears_signed',
          expiry: '2030-01-01T00:00:00.000Z',
        },
      },
      stored: null,
    }, { lookup: async () => [{ address: '157.240.0.1' }] });
    assert.equal(ready.acquire, false);
    assert.equal(ready.ok, true);
    assert.equal(ready.code, 'ephemeral_media_ready');
    assert.equal(JSON.stringify(ready.references).includes('oe='), false);
    assert.equal(ready.references.items[0].redacted.includes('[redacted]'), true);
    const blocked = await planMediaHandoff({
      providerContent: {
        platformContentId: { value: 'handoff-2', availability: 'present' },
        thumbnailUrl: { value: 'https://scontent.cdninstagram.com/v/t51.jpg', availability: 'present' },
      },
      stored: { classification: { primaryGenre: 'unclassified' } },
    }, { lookup: async () => [{ address: '157.240.0.1' }] });
    assert.equal(blocked.code, 'stored_classification');
    assert.equal(blocked.acquire, false);
  });

  test('Actor videoUrl is captured before strip and never persisted on presented content', async () => {
    await resetMediaHandoffsForTests();
    const presented = await presentInstagramItem({
      id: 'future-reel-1',
      type: 'Video',
      productType: 'clips',
      shortCode: 'FUTURE1',
      url: 'https://www.instagram.com/reel/FUTURE1/',
      ownerId: '111',
      ownerUsername: 'example',
      videoUrl: 'https://scontent.cdninstagram.com/v/t50.mp4?oe=7FFFFFFF&oh=1',
      coverUrl: 'https://scontent.cdninstagram.com/v/t51.jpg?oe=7FFFFFFF&oh=1',
      durationSec: 29.1,
      caption: 'Campus tip',
    }, 'instagram-data-api/instagram-scraper', new Date().toISOString(), { runId: 'handoff-run' }, {
      lookup: async () => [{ address: '157.240.0.1' }],
    });
    assert.equal(presented.ok, true);
    assert.equal(presented.content.videoUrl, undefined);
    assert.equal(JSON.stringify(presented.content).includes('t50.mp4'), false);
    assert.equal(presented.content.mediaHandoffStatus, 'ephemeral_ready');
    assert.equal(presented.content.mediaHandoff.readyCount >= 1, true);
    const withActorExpiry = await captureMediaHandoffFromRaw({
      id: 'future-reel-expiry',
      videoUrl: 'https://scontent.cdninstagram.com/v/t50-no-oe.mp4?oh=1',
      mediaUrlsExpireAt: '2031-06-01T12:00:00.000Z',
      slidesCount: 1,
    }, { platform: 'instagram', platformContentId: 'future-reel-expiry', contentType: 'reel' }, {
      lookup: async () => [{ address: '157.240.0.1' }],
    });
    assert.equal(withActorExpiry.ok, true);
    assert.equal(withActorExpiry.receipt.earliestExpiry, '2031-06-01T12:00:00.000Z');
    assert.equal(withActorExpiry.receipt.primaryCarouselGap, false);
    assert.equal(contentNeedsVisualEvidence({ contentType: 'reel' }), true);
    const peeked = await peekMediaHandoff('instagram', 'future-reel-1');
    assert.equal(peeked.readyCount >= 1, true);
    const claimed = await claimMediaHandoff('instagram', 'future-reel-1');
    assert.equal(claimed.ok, true);
    assert.equal(claimed.items[0].url.includes('t50.mp4'), true);
    // A claim never yields the URL twice, whether or not durable Atlas storage is configured.
    const secondClaim = await claimMediaHandoff('instagram', 'future-reel-1');
    assert.equal(secondClaim.ok, false);
    assert.deepEqual(secondClaim.items, []);
    if (claimed.claimToken) {
      // With durable storage a claim is a lease: peek reports it as held, and only the holder's token consumes it.
      const held = await peekMediaHandoff('instagram', 'future-reel-1');
      assert.equal(held.claimHeld, true);
      assert.equal(held.status, 'claimed');
      const consumed = await markDurableConsumed('instagram', 'future-reel-1', claimed.claimToken);
      assert.equal(consumed.ok, true);
    }
    assert.equal(await peekMediaHandoff('instagram', 'future-reel-1'), null);
    await seedEligibleContent({ contentId: new mongoose.Types.ObjectId('000000000000000000000001'), platformContentId: 'future-reel-2' });
    const pending = await noteIngestedContent({
      _id: new mongoose.Types.ObjectId('000000000000000000000001'),
      platform: 'instagram',
      platformContentId: 'future-reel-2',
      contentType: 'reel',
      caption: { value: 'enough caption text here', availability: 'present' },
    });
    // Capture a fresh handoff then ensure eligibility waits instead of caption-only enqueue.
    await captureMediaHandoffFromRaw({
      id: 'future-reel-2',
      videoUrl: 'https://scontent.cdninstagram.com/v/t50.mp4?oe=7FFFFFFF&oh=1',
    }, { platform: 'instagram', platformContentId: 'future-reel-2', contentType: 'reel' }, {
      lookup: async () => [{ address: '157.240.0.1' }],
    });
    await seedEligibleContent({ contentId: new mongoose.Types.ObjectId('000000000000000000000002'), platformContentId: 'future-reel-2b' });
    const waiting = await noteIngestedContent({
      _id: new mongoose.Types.ObjectId('000000000000000000000002'),
      platform: 'instagram',
      platformContentId: 'future-reel-2',
      contentType: 'reel',
      caption: { value: 'enough caption text here', availability: 'present' },
    });
    // A new visual post is queued at once; the worker obtains the media. Nothing is classified from the caption.
    assert.equal(waiting.reason, 'new_post_queued');
    assert.equal(waiting.state, 'queued');
    assert.equal(waiting.recorded, true);
    assert.equal(pending.reason === 'new_post_queued' || pending.reason === 'persistent_validation_database', true);
  });
});
