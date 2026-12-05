'use strict';

/**
 * Single-use historical v3 multimedia upgrade: grant lifecycle, protected admin queue,
 * dispatcher execution, version promotion, failure preservation, concurrency, and financial retention.
 *
 * Every provider response is a deterministic mock. No OpenAI, transcription or Apify request is made.
 */

// requireAdmin captures the secret when it is first required.
process.env.ADMIN_JWT_SECRET = 'historical-upgrade-test-secret';

const assert = require('node:assert/strict');
const { after, afterEach, before, beforeEach, describe, test } = require('node:test');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { Readable } = require('stream');
const express = require('express');
const jwt = require('jsonwebtoken');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

const Admin = require('../models/Admin');
const UgcContent = require('../models/UgcContent');
const UgcContentClassification = require('../models/UgcContentClassification');
const UgcClassificationAttempt = require('../models/UgcClassificationAttempt');
const UgcMultimediaAuthorization = require('../models/UgcMultimediaAuthorization');
const UgcHistoricalUpgradeGrant = require('../models/UgcHistoricalUpgradeGrant');
const UgcMediaHandoff = require('../models/UgcMediaHandoff');
const UgcOperatorGrant = require('../models/UgcOperatorGrant');
const { OUTPUT_SCHEMA_VERSION, TAXONOMY_VERSION } = require('../services/ugc/classification/taxonomy');
const { PROMPT_VERSION } = require('../services/ugc/classification/prompt');
const { enqueueClassification, humanReviewedClassification } = require('../services/ugc/classification/lifecycle');
const { buildEvidence } = require('../services/ugc/classification/evidence');
const grants = require('../services/ugc/classification/historicalUpgradeGrant');
const upgrade = require('../services/ugc/classification/historicalMultimediaUpgrade');
const { managedRoot, resetMediaHandoffsForTests } = require('../services/ugc/media');
const { buildOperationsRouter } = require('../routes/ugcOperationsRoutes');

const { APPROVED_CONTENT_ID, APPROVED_PLATFORM_CONTENT_ID, GRANT_CODE, AUTHORIZATION_CODE } = upgrade;

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0x00, 0x00]);
const MP4 = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom'), Buffer.alloc(32)]);
const CAPTION = 'Besties beyond the office\n\n#bestie #feed';
const EXEC_ID = new mongoose.Types.ObjectId();
const ADMIN_SECRET = 'historical-upgrade-test-secret';

const ENV = {
  ADMIN_JWT_SECRET: ADMIN_SECRET,
  UGC_ENABLED: 'true',
  UGC_MULTIMEDIA_APPROVAL: 'owner-approved',
  UGC_CLASSIFICATION_ENABLED: 'true',
  UGC_MEDIA_DOWNLOAD_ENABLED: 'true',
  UGC_TRANSCRIPTION_ENABLED: 'true',
  UGC_OPENAI_API_KEY: 'sk-test-key-not-real',
  APIFY_API_TOKEN: 'apify-test-token',
  // The queue only accepts work the existing dispatcher can actually run (fixture mode, disposable test database).
  UGC_DISPATCHER_ENABLED: 'true',
  UGC_SCHEDULED_SIMULATION: 'fixture',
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
  if (args.includes('volumedetect') && !args.some((arg) => String(arg).includes('highpass'))) {
    return Promise.resolve({ code: 0, stdout: '', stderr: 'mean_volume: -17.2 dB\nmax_volume: -2.0 dB' });
  }
  if (args.includes('volumedetect')) return Promise.resolve({ code: 0, stdout: '', stderr: 'mean_volume: -19.0 dB' });
  if (typeof output === 'string' && output.endsWith('.jpg')) {
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, Buffer.concat([JPEG, Buffer.from(path.basename(output))]));
  }
  if (typeof output === 'string' && output.endsWith('.mp3')) fs.writeFileSync(output, Buffer.from('ID3'));
  return Promise.resolve({ code: 0, stdout: '', stderr: '' });
}

function jobDirectories() {
  try {
    return fs.readdirSync(managedRoot()).filter((name) => name.startsWith('job-'));
  } catch {
    return [];
  }
}

const lookup = async () => [{ address: '157.240.0.1' }];

describe('historical v3 multimedia upgrade', { timeout: 180000 }, () => {
  let mongo;
  let calls;
  let openaiRequests;
  let apifyCalls;
  const realFindById = Admin.findById;
  const admins = new Map();

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_historical_upgrade_v3_test' });
    await Promise.all([
      UgcContentClassification.createIndexes(),
      UgcClassificationAttempt.createIndexes(),
      UgcMultimediaAuthorization.createIndexes(),
      UgcHistoricalUpgradeGrant.createIndexes(),
      UgcMediaHandoff.createIndexes(),
    ]);
    Object.assign(process.env, ENV);
    Admin.findById = (id) => Promise.resolve(admins.get(String(id)) || null);
  });

  after(async () => {
    Admin.findById = realFindById;
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  async function seedProductionLikeState() {
    await Promise.all([
      UgcContent.deleteMany({}),
      UgcContentClassification.deleteMany({}),
      UgcClassificationAttempt.deleteMany({}),
      UgcMultimediaAuthorization.deleteMany({}),
      UgcHistoricalUpgradeGrant.deleteMany({}),
      UgcOperatorGrant.deleteMany({}),
      mongoose.connection.collection('ugc_provider_executions').deleteMany({}),
    ]);
    await resetMediaHandoffsForTests();
    await mongoose.connection.collection('ugc_provider_executions').insertOne({
      _id: EXEC_ID,
      providerRunId: 'run-historical-1',
      status: 'succeeded',
    });
    await UgcContent.collection.insertOne({
      _id: new mongoose.Types.ObjectId(APPROVED_CONTENT_ID),
      schemaVersion: 1,
      platform: 'instagram',
      platformContentId: APPROVED_PLATFORM_CONTENT_ID,
      contentType: 'reel',
      contentTypeAvailability: 'present',
      shortsClassification: { value: null, availability: 'unsupported' },
      title: { value: null, availability: 'unsupported' },
      caption: { value: CAPTION, availability: 'present' },
      description: { value: null, availability: 'missing' },
      permalink: { value: 'https://www.instagram.com/reel/DaK8b0FOpqF/', availability: 'present' },
      publishedAt: new Date(),
      publishedAtAvailability: 'present',
      durationSeconds: { value: 29.133, availability: 'present' },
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
    const attempt = await UgcClassificationAttempt.create({
      idempotencyKey: `content:${APPROVED_CONTENT_ID}`,
      contentId: APPROVED_CONTENT_ID,
      platform: 'instagram',
      platformContentId: APPROVED_PLATFORM_CONTENT_ID,
      evidenceFingerprint: 'fp-v2',
      taxonomyVersion: 'ugc-genres-1',
      promptVersion: 'ugc-genre-prompt-2',
      modelId: 'gpt-6-luna',
      status: 'review_required',
      attemptCount: 1,
      maxAttempts: 1,
      submissionStarted: true,
      chargeState: 'unknown',
      usageState: 'unreported',
      error: { code: 'invalid_model_response', message: 'evidence_types', retryable: false, submission: null },
      upgrade: { at: '2026-12-04T03:40:14.566Z', grantCode: null, reason: 'v1 to v2' },
    });
    const base = {
      contentId: APPROVED_CONTENT_ID,
      platform: 'instagram',
      platformContentId: APPROVED_PLATFORM_CONTENT_ID,
      primaryGenre: 'unclassified',
      secondaryGenres: [],
      presentationStyle: 'unknown',
      promotionalIntent: 'unknown',
      sponsorshipIndicators: [],
      modelId: 'gpt-6-luna',
      taxonomyVersion: 'ugc-genres-1',
      classifiedAt: new Date(),
      confidenceMeaning: 'model_reported_uncalibrated',
      explanation: 'thin',
      status: 'insufficient_evidence',
      modelOutput: { status: 'insufficient_evidence' },
      sourceAttemptId: attempt._id,
    };
    await UgcContentClassification.create({
      ...base,
      version: 1,
      active: false,
      locked: false,
      evidenceMode: 'metadata_only',
      evidenceFingerprint: 'fp-v1',
      promptVersion: 'ugc-genre-prompt-1',
      reviewStatus: 'unreviewed',
    });
    const v2 = await UgcContentClassification.create({
      ...base,
      version: 2,
      active: true,
      locked: true,
      evidenceMode: 'visual',
      evidenceFingerprint: 'fp-v2',
      promptVersion: 'ugc-genre-prompt-2',
      reviewStatus: 'unreviewed',
      corrections: [{
        action: 'multimedia_upgrade',
        reviewerId: 'system:historical-multimedia-upgrade',
        at: new Date(),
        note: 'v1 to v2',
      }],
    });
    await UgcClassificationAttempt.updateOne({ _id: attempt._id }, { $set: { classificationId: v2._id } });
    await UgcMultimediaAuthorization.create({
      code: 'ugc-production-multimedia-1',
      status: 'consumed',
      reservationUsd: 0.0071,
      remainingQuota: 0,
      maxQuota: 1,
      maxDurationSeconds: 30,
      maxFrames: 4,
      maxOutputTokens: 1024,
      promptVersion: 'ugc-genre-prompt-2',
      taxonomyVersion: 'ugc-genres-1',
      classificationModel: 'gpt-6-luna',
      transcriptionModel: 'gpt-transcribe',
      spentUsd: 0.0045,
      boundContentId: APPROVED_CONTENT_ID,
      settlement: { unresolvedExposureUsd: 0.001716 },
    });
    // The consumed handoff from the first live run, still present within its TTL.
    await UgcMediaHandoff.collection.insertOne({
      handoffKey: `instagram:${APPROVED_PLATFORM_CONTENT_ID}`,
      handoffId: 'consumedhandoff0001',
      platform: 'instagram',
      platformContentId: APPROVED_PLATFORM_CONTENT_ID,
      contentType: 'reel',
      contentId: new mongoose.Types.ObjectId(APPROVED_CONTENT_ID),
      status: 'consumed',
      consumedAt: new Date(),
      expiresAt: new Date(Date.now() + 20 * 60 * 1000),
      itemCount: 0,
      ciphertext: '',
      iv: '',
      authTag: '',
      keyVersion: 1,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    return { attempt, v2 };
  }

  async function prepareAndAuthorize({ authorize = true } = {}) {
    const prepared = await upgrade.prepareHistoricalUpgrade({ env: ENV });
    assert.equal(prepared.ok, true, JSON.stringify(prepared.code));
    if (authorize) {
      const done = await upgrade.authorizeHistoricalUpgrade({ explicitOwnerApproval: true });
      assert.equal(done.ok, true, JSON.stringify(done.code));
    }
    return prepared;
  }

  function apifyFetch() {
    return async (url, init = {}) => {
      const href = String(url);
      apifyCalls.push({ method: (init && init.method) || 'GET', href });
      if (href.includes('/v2/actor-runs/run-historical-1')) {
        return { ok: true, status: 200, json: async () => ({ data: { defaultDatasetId: 'dataset-historical-1' } }) };
      }
      if (href.includes('/v2/datasets/dataset-historical-1/items')) {
        return {
          ok: true,
          status: 200,
          json: async () => ([{
            id: APPROVED_PLATFORM_CONTENT_ID,
            shortCode: 'DaK8b0FOpqF',
            url: 'https://www.instagram.com/reel/DaK8b0FOpqF/',
            videoUrl: 'https://scontent.cdninstagram.com/v/t50-historical.mp4?oh=1',
            mediaUrlsExpireAt: '2031-06-01T12:00:00.000Z',
            durationSec: 29.133,
            type: 'Video',
            caption: CAPTION,
          }]),
        };
      }
      throw new Error(`unexpected apify request ${href}`);
    };
  }

  function dispatchFetch({ openai, transcription, mediaStatus = 200 }) {
    return async (url, init) => {
      const href = String(url);
      if (href.includes('scontent.cdninstagram.com')) {
        calls.media += 1;
        if (mediaStatus !== 200) return { ok: false, status: mediaStatus, headers: { get: () => null }, body: null };
        return { ok: true, status: 200, headers: { get: () => 'video/mp4' }, body: Readable.from([MP4]) };
      }
      if (href.includes('/audio/transcriptions')) {
        calls.transcription += 1;
        const reply = transcription || { status: 200, body: { text: 'We spent the afternoon together outside the office and it was wonderful.' } };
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

  function modelReply(request, overrides = {}, usage) {
    const text = request.input[1].content[0].text;
    const schema = request.text.format.schema;
    const ids = [...text.matchAll(/^id=(\S+) kind=(\S+)/gm)].map((match) => ({ id: match[1], kind: match[2] }));
    const has = (kind) => ids.some((entry) => entry.kind === kind);
    const output = {
      schemaVersion: OUTPUT_SCHEMA_VERSION,
      taxonomyVersion: TAXONOMY_VERSION,
      promptVersion: PROMPT_VERSION,
      modelId: 'gemini-3.8-flash',
      status: 'classified',
      primaryGenre: 'lifestyle',
      secondaryGenres: [],
      presentationStyle: 'vlog',
      promotionalIntent: 'none',
      sponsorshipIndicators: [],
      explanation: 'Grounded in the caption, four sampled frames and the received transcript.',
      evidenceReferences: ids.filter((entry) => ['caption', 'frame', 'transcript'].includes(entry.kind)),
      abstained: false,
      modelConfidence: 0.9,
      topics: ['friendship'],
      contentFormat: 'reel',
      language: 'English',
      languages: ['English'],
      keywords: ['friends'],
      evidenceTypes: schema.properties.evidenceTypes.items.enum.filter((type) => ids.some((entry) => entry.kind === type)),
      confidenceIndicator: 'moderate',
      missingEvidence: [],
      reviewRequired: false,
      contentTitle: 'Friends beyond the office',
      detailedGenre: 'Workplace friendship lifestyle vlog',
      contentSummary: 'Colleagues spend time together outside work.',
      contentIntent: 'entertainment',
      keyTakeaways: ['Friendships extend beyond work'],
      evidenceCoverage: { caption: has('caption'), frames: has('frame'), slides: false, transcript: has('transcript'), audio: has('transcript'), note: null },
      ...overrides,
    };
    return {
      status: 200,
      body: {
        id: 'resp_mock',
        status: 'completed',
        output: [{ content: [{ type: 'output_text', text: JSON.stringify(output) }] }],
        usage: usage === undefined
          ? { input_tokens: 9800, output_tokens: 420, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 9800 } }
          : usage,
      },
    };
  }

  async function queue(requestKey = 'request-key-0001', extra = {}) {
    return upgrade.queueHistoricalUpgrade({
      env: ENV,
      contentId: APPROVED_CONTENT_ID,
      grantCode: GRANT_CODE,
      authorizationCode: AUTHORIZATION_CODE,
      requestKey,
      actorId: new mongoose.Types.ObjectId(),
      fetch: apifyFetch(),
      lookup,
      ...extra,
    });
  }

  async function dispatch(options) {
    const before = jobDirectories().length;
    const result = await upgrade.processQueuedHistoricalUpgrades({
      env: ENV,
      remainingMs: 55000,
      lookup,
      runner,
      fetch: dispatchFetch(options),
      ...options.extra,
    });
    return { result, leftoverJobs: jobDirectories().length - before };
  }

  beforeEach(() => {
    calls = { media: 0, transcription: 0, openai: 0 };
    openaiRequests = [];
    apifyCalls = [];
  });

  describe('grant preparation and owner activation', () => {
    test('prepares an inactive, content-bound grant and authorization that spend nothing', async () => {
      await seedProductionLikeState();
      const prepared = await prepareAndAuthorize({ authorize: false });
      assert.equal(prepared.grant.status, 'prepared_inactive');
      assert.equal(prepared.authorization.status, 'prepared_inactive');
      assert.equal(prepared.authorization.reservationUsd, 0.0066);
      assert.equal(String(prepared.authorization.boundContentId), APPROVED_CONTENT_ID);
      assert.equal(prepared.authorization.upgradeGrantCode, GRANT_CODE);
      assert.equal(prepared.authorization.remainingQuota, 1);
      assert.equal(prepared.grant.targetVersion, 3);
      assert.equal(prepared.grant.expectedPriorVersion, 2);
      assert.equal(prepared.grant.neverOverrideHumanReview, true);
      assert.equal(prepared.grant.maxAttempts, 1);
      // The consumed first authorization is untouched and cannot be reused.
      const first = await UgcMultimediaAuthorization.findOne({ code: 'ugc-production-multimedia-1' }).lean();
      assert.equal(first.status, 'consumed');
      assert.equal(first.spentUsd, 0.0045);
      // Preparing twice is idempotent.
      const again = await upgrade.prepareHistoricalUpgrade({ env: ENV });
      assert.equal(again.grantCreated, false);
      assert.equal(again.authorizationCreated, false);
    });

    test('activation requires explicit owner approval and moves both records together', async () => {
      await seedProductionLikeState();
      await prepareAndAuthorize({ authorize: false });
      assert.equal((await upgrade.authorizeHistoricalUpgrade({})).code, 'explicit_owner_approval_required');
      assert.equal((await UgcHistoricalUpgradeGrant.findOne({ code: GRANT_CODE }).lean()).status, 'prepared_inactive');
      const done = await upgrade.authorizeHistoricalUpgrade({ explicitOwnerApproval: true });
      assert.equal(done.ok, true);
      assert.equal(done.grant.status, 'authorized');
      assert.equal(done.authorization.status, 'active');
      const events = (await UgcHistoricalUpgradeGrant.findOne({ code: GRANT_CODE }).lean()).events.map((entry) => entry.action);
      assert.deepEqual(events, ['prepared_inactive', 'authorized']);
      // Cannot be authorized a second time.
      const second = await upgrade.authorizeHistoricalUpgrade({ explicitOwnerApproval: true });
      assert.equal(second.ok, false);
    });

    test('the bound authorization is invisible to the automatic multimedia path', async () => {
      await seedProductionLikeState();
      await prepareAndAuthorize();
      const { assertMultimediaExecutionAuthorized, reserveMultimediaAuthorization } = require('../services/ugc/media/multimediaAuthorization');
      const general = await assertMultimediaExecutionAuthorized({ env: ENV });
      assert.equal(general.ok, false);
      assert.equal(general.code, 'multimedia_authorization_closed');
      const reserve = await reserveMultimediaAuthorization({ env: ENV, contentId: new mongoose.Types.ObjectId(), platformContentId: 'new-reel' });
      assert.equal(reserve.ok, false);
      const auth = await UgcMultimediaAuthorization.findOne({ code: AUTHORIZATION_CODE }).lean();
      assert.equal(auth.status, 'active');
      assert.equal(auth.remainingQuota, 1);
    });
  });

  describe('lifecycle guards', () => {
    function upgradeEvidence() {
      return buildEvidence({
        platform: 'instagram',
        platformContentId: APPROVED_PLATFORM_CONTENT_ID,
        caption: 'Besties beyond the office',
        transcript: 'We spent the afternoon together outside the office.',
        frames: ['t=5.8s sampled', 't=11.6s sampled'],
        contentFormat: 'reel',
        source: 'test',
      }).evidence;
    }

    test('without a running grant a locked v2 can never be upgraded, re-upgraded or reopened', async () => {
      await seedProductionLikeState();
      await prepareAndAuthorize();
      const identity = { contentId: APPROVED_CONTENT_ID, platform: 'instagram', platformContentId: APPROVED_PLATFORM_CONTENT_ID };
      const noGrant = await enqueueClassification(identity, upgradeEvidence(), { approvedValidationWrite: true, multimediaUpgrade: true });
      assert.equal(noGrant.ok, false);
      assert.equal(noGrant.code, 'multimedia_upgrade_already_applied');
      // A grant that is merely authorized or queued does not unlock anything.
      const notRunning = await enqueueClassification(identity, upgradeEvidence(), {
        approvedValidationWrite: true,
        multimediaUpgrade: true,
        upgradeGrantCode: GRANT_CODE,
      });
      assert.equal(notRunning.ok, false);
      assert.equal((await UgcClassificationAttempt.findOne({ contentId: APPROVED_CONTENT_ID }).lean()).attemptHistory.length, 0);
    });

    test('a running grant reopens the attempt exactly once and snapshots the earlier attempt', async () => {
      await seedProductionLikeState();
      await prepareAndAuthorize();
      await UgcHistoricalUpgradeGrant.updateOne({ code: GRANT_CODE }, { $set: { status: 'running', attemptsStarted: 1, claimToken: 'tok-1', claimExpiresAt: new Date(Date.now() + 60000) } });
      const identity = { contentId: APPROVED_CONTENT_ID, platform: 'instagram', platformContentId: APPROVED_PLATFORM_CONTENT_ID };
      const options = { approvedValidationWrite: true, multimediaUpgrade: true, upgradeGrantCode: GRANT_CODE, upgradeGrantClaimToken: 'tok-1' };
      const wrongToken = await enqueueClassification(identity, upgradeEvidence(), { ...options, upgradeGrantClaimToken: 'other' });
      assert.equal(wrongToken.ok, false);
      const wrongContent = await enqueueClassification({ ...identity, contentId: new mongoose.Types.ObjectId() }, upgradeEvidence(), options);
      assert.equal(wrongContent.ok === false || wrongContent.attempt == null || wrongContent.upgraded !== true, true);

      const reopened = await enqueueClassification(identity, upgradeEvidence(), options);
      assert.equal(reopened.ok, true);
      assert.equal(reopened.attempt.status, 'pending');
      assert.equal(reopened.attempt.upgrade.grantCode, GRANT_CODE);
      assert.equal(reopened.attempt.upgrade.targetVersion, 3);
      assert.equal(reopened.attempt.attemptHistory.length, 1);
      const snapshot = reopened.attempt.attemptHistory[0];
      assert.equal(snapshot.chargeState, 'unknown');
      assert.equal(snapshot.status, 'review_required');
      assert.equal(snapshot.error.code, 'invalid_model_response');
      // v1 and v2 rows are untouched by merely reopening.
      const rows = await UgcContentClassification.find({ contentId: APPROVED_CONTENT_ID }).sort({ version: 1 }).lean();
      assert.deepEqual(rows.map((row) => [row.version, row.active, row.locked]), [[1, false, false], [2, true, true]]);
    });

    test('human-reviewed or human-corrected rows are never superseded, even with a running grant', async () => {
      await seedProductionLikeState();
      await prepareAndAuthorize();
      await UgcHistoricalUpgradeGrant.updateOne({ code: GRANT_CODE }, { $set: { status: 'running', attemptsStarted: 1, claimToken: 'tok-1', claimExpiresAt: new Date(Date.now() + 60000) } });
      const identity = { contentId: APPROVED_CONTENT_ID, platform: 'instagram', platformContentId: APPROVED_PLATFORM_CONTENT_ID };
      const options = { approvedValidationWrite: true, multimediaUpgrade: true, upgradeGrantCode: GRANT_CODE, upgradeGrantClaimToken: 'tok-1' };
      for (const patch of [
        { reviewStatus: 'approved' },
        { reviewStatus: 'corrected' },
        { reviewStatus: 'insufficient' },
        { corrections: [{ action: 'manual_correction', reviewerId: 'admin:abc', at: new Date(), note: 'human' }] },
      ]) {
        await UgcContentClassification.updateOne({ contentId: APPROVED_CONTENT_ID, version: 2 }, { $set: { reviewStatus: 'unreviewed', ...patch } });
        const row = await UgcContentClassification.findOne({ contentId: APPROVED_CONTENT_ID, version: 2 }).lean();
        assert.equal(humanReviewedClassification(row), true, JSON.stringify(patch));
        const blocked = await enqueueClassification(identity, upgradeEvidence(), options);
        assert.equal(blocked.ok, false, JSON.stringify(patch));
        assert.equal(blocked.code, 'human_locked');
        const eligibility = await upgrade.assertGrantedUpgradeEligible(await grants.readGrant(GRANT_CODE), {});
        assert.equal(eligibility.ok, false);
      }
    });
  });

  describe('protected queue', () => {
    test('validates content, codes and request key; refuses until execution flags are present', async () => {
      await seedProductionLikeState();
      await prepareAndAuthorize();
      assert.equal((await queue('request-key-0001', { contentId: '000000000000000000000001' })).code, 'content_not_authorized_for_upgrade');
      assert.equal((await queue('request-key-0001', { grantCode: 'other' })).code, 'authorization_binding_mismatch');
      assert.equal((await queue('request-key-0001', { authorizationCode: 'ugc-production-multimedia-1' })).code, 'authorization_binding_mismatch');
      assert.equal((await queue('short')).code, 'request_key_required');
      const missing = await queue('request-key-0001', { env: { ...ENV, UGC_OPENAI_API_KEY: '' } });
      assert.equal(missing.code, 'execution_not_enabled');
      assert.deepEqual(missing.missing, ['UGC_OPENAI_API_KEY']);
      assert.equal((await UgcHistoricalUpgradeGrant.findOne({ code: GRANT_CODE }).lean()).status, 'authorized');
      assert.equal(apifyCalls.length, 0);
    });

    test('refuses to queue when the existing dispatcher cannot run it, so the handoff never expires unused', async () => {
      await seedProductionLikeState();
      await prepareAndAuthorize();
      const off = await queue('request-key-0001', { env: { ...ENV, UGC_DISPATCHER_ENABLED: 'false' } });
      assert.equal(off.code, 'dispatcher_not_ready');
      assert.equal(off.reason, 'dispatcher_not_activated');
      const gated = await queue('request-key-0001', { env: { ...ENV, UGC_SCHEDULED_SIMULATION: undefined, VERCEL: '1' } });
      assert.equal(gated.code, 'dispatcher_not_ready');
      assert.equal((await UgcHistoricalUpgradeGrant.findOne({ code: GRANT_CODE }).lean()).status, 'authorized');
      assert.equal(await UgcMediaHandoff.countDocuments({ status: 'ready' }), 0);
      assert.equal(apifyCalls.length, 0);
    });

    test('queues with zero provider spend, re-arms the consumed handoff, and is idempotent', async () => {
      await seedProductionLikeState();
      await prepareAndAuthorize();
      const first = await queue('request-key-0001');
      assert.equal(first.ok, true);
      assert.equal(first.status, 202);
      assert.equal(first.queued, true);
      assert.equal(first.providerRequests, 0);
      assert.equal(first.openaiRequests, 0);
      assert.equal(first.apifyActorRuns, 0);
      // Only the two existing-dataset reads; never a POST (Actor run).
      assert.deepEqual(apifyCalls.map((call) => call.method), ['GET', 'GET']);
      assert.equal(JSON.stringify(first).includes('t50-historical'), false);
      assert.equal(calls.openai + calls.transcription + calls.media, 0);

      const handoff = await UgcMediaHandoff.findOne({ handoffKey: `instagram:${APPROVED_PLATFORM_CONTENT_ID}` }).lean();
      assert.equal(handoff.status, 'ready');
      assert.equal(handoff.ciphertext.includes('t50-historical'), false);
      const grant = await UgcHistoricalUpgradeGrant.findOne({ code: GRANT_CODE }).lean();
      assert.equal(grant.status, 'queued');
      assert.equal(grant.handoffReady, true);
      assert.equal(JSON.stringify(grant).includes('t50-historical'), false);

      const repeat = await queue('request-key-0001');
      assert.equal(repeat.ok, true);
      assert.equal(repeat.duplicate, true);
      assert.equal(repeat.queued, false);
      const other = await queue('request-key-0002');
      assert.equal(other.ok, false);
      assert.equal(other.code, 'grant_queued');
      assert.equal(apifyCalls.length, 2, 'duplicates do not read the dataset again');
    });

    test('concurrent queue requests produce exactly one queued grant', async () => {
      await seedProductionLikeState();
      await prepareAndAuthorize();
      const results = await Promise.all([
        queue('request-key-aaaa'),
        queue('request-key-bbbb'),
        queue('request-key-aaaa'),
      ]);
      assert.equal(results.filter((entry) => entry.ok && entry.queued === true).length, 1);
      assert.equal((await UgcHistoricalUpgradeGrant.findOne({ code: GRANT_CODE }).lean()).events.filter((entry) => entry.action === 'queued').length, 1);
    });

    test('a failed dataset read returns the single use unspent and can be re-queued', async () => {
      await seedProductionLikeState();
      await prepareAndAuthorize();
      const failed = await queue('request-key-0001', {
        fetch: async () => ({ ok: true, status: 200, json: async () => ({ data: {} }) }),
      });
      assert.equal(failed.ok, false);
      assert.equal(failed.spent, false);
      const grant = await UgcHistoricalUpgradeGrant.findOne({ code: GRANT_CODE }).lean();
      assert.equal(grant.status, 'authorized');
      assert.equal(grant.attemptsStarted, 0);
      assert.ok(grant.events.some((entry) => entry.action === 'returned_unspent'));
      const retry = await queue('request-key-0002');
      assert.equal(retry.ok, true);
    });
  });

  describe('dispatcher execution', () => {
    async function readyToRun() {
      await seedProductionLikeState();
      await prepareAndAuthorize();
      const queued = await queue('request-key-0001');
      assert.equal(queued.ok, true);
    }

    test('success: v3 is validated, persisted and promoted; v1 and v2 are preserved and still locked', async () => {
      await readyToRun();
      const { result, leftoverJobs } = await dispatch({ openai: (request) => modelReply(request) });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.code, 'historical_upgrade_v3_promoted');
      assert.equal(leftoverJobs, 0);
      assert.deepEqual(calls, { media: 1, transcription: 1, openai: 1 });

      const rows = await UgcContentClassification.find({ contentId: APPROVED_CONTENT_ID }).sort({ version: 1 }).lean();
      assert.deepEqual(rows.map((row) => [row.version, row.active, row.locked, row.evidenceMode]), [
        [1, false, false, 'metadata_only'],
        [2, false, true, 'visual'],
        [3, true, true, rows[2].evidenceMode],
      ]);
      assert.notEqual(rows[2].evidenceMode, 'metadata_only');
      assert.equal(rows[2].modelId, 'gpt-6-luna');
      assert.equal(rows[2].promptVersion, PROMPT_VERSION);
      assert.equal(rows[2].provider, 'openai');
      assert.equal(rows[2].evidenceSupplied.transcript.supplied, true);
      assert.equal(rows[2].evidenceSupplied.imagesSupplied, 4);
      assert.equal(rows[2].provenance[0].grantCode, GRANT_CODE);
      assert.equal(rows[1].reviewStatus, 'unreviewed');
      assert.equal(rows[1].corrections.length, 1);

      // The request: one call, 4 frames, caption, the actual transcript, strict schema, store:false, no retry.
      const request = openaiRequests[0];
      assert.equal(request.model, 'gpt-6-luna');
      assert.equal(request.store, false);
      assert.equal(request.max_output_tokens, 1024);
      const content = request.input[1].content;
      assert.equal(content.filter((part) => part.type === 'input_image').length, 4);
      assert.match(content[0].text, /kind=transcript value=We spent the afternoon together outside the office and it was wonderful\./);
      assert.match(content[0].text, /kind=caption/);

      const attempt = await UgcClassificationAttempt.findOne({ contentId: APPROVED_CONTENT_ID }).lean();
      assert.equal(attempt.attemptHistory.length, 1);
      assert.equal(attempt.attemptHistory[0].chargeState, 'unknown');
      assert.equal(attempt.chargeState, 'confirmed_usage');
      assert.equal(attempt.usage.inputTokens, 9800);

      const grant = await UgcHistoricalUpgradeGrant.findOne({ code: GRANT_CODE }).lean();
      assert.equal(grant.status, 'succeeded');
      assert.equal(grant.result.promoted, true);
      assert.equal(grant.result.classificationVersion, 3);
      assert.equal(grant.result.transcriptState, 'received_text');
      // priorPreserved describes the retained v2 row, not whether it is still the active classification.
      assert.equal(grant.result.priorPreserved, true);
      assert.equal(grant.result.priorVersion, 2);
      assert.equal(grant.result.priorStillAuthoritative, false);
      // A result stored before the correction said false: the read view recomputes it, and the stored record is untouched.
      await UgcHistoricalUpgradeGrant.updateOne({ code: GRANT_CODE }, { $set: { 'result.priorPreserved': false }, $unset: { 'result.priorStillAuthoritative': '', 'result.priorVersion': '' } });
      const legacy = await upgrade.readHistoricalUpgradeStatus();
      assert.equal(legacy.grant.result.priorPreserved, true);
      assert.equal(legacy.grant.result.priorPreservedStored, false);
      assert.equal(legacy.grant.result.priorStillAuthoritative, false);
      assert.equal(legacy.grant.result.priorPreservedCorrection, 'recomputed_at_read_from_retained_version');
      assert.equal((await UgcHistoricalUpgradeGrant.findOne({ code: GRANT_CODE }).lean()).result.priorPreserved, false, 'the audit record is not rewritten');
      assert.equal(JSON.stringify(grant).includes('afternoon'), false, 'no transcript text on the grant');
      const auth = await UgcMultimediaAuthorization.findOne({ code: AUTHORIZATION_CODE }).lean();
      assert.equal(auth.status, 'consumed');
      assert.ok(auth.spentUsd > 0 && auth.spentUsd <= auth.reservationUsd);
      assert.equal(auth.settlement.classification.state, 'confirmed_usage');
      assert.equal(auth.settlement.transcription.state, 'estimated_upper_bound');
      // The first authorization is not reset, reactivated or reused.
      const first = await UgcMultimediaAuthorization.findOne({ code: 'ugc-production-multimedia-1' }).lean();
      assert.equal(first.status, 'consumed');
      assert.equal(first.spentUsd, 0.0045);
      assert.equal(first.settlement.unresolvedExposureUsd, 0.001716);
    });

    test('schema-invalid v3 response: failure is recorded separately and v2 stays authoritative', async () => {
      await readyToRun();
      const { result } = await dispatch({ openai: (request) => modelReply(request, { evidenceTypes: ['frames', 'audio'] }) });
      assert.equal(result.ok, false);
      assert.equal(calls.openai, 1, 'never retried');
      const rows = await UgcContentClassification.find({ contentId: APPROVED_CONTENT_ID }).sort({ version: 1 }).lean();
      assert.deepEqual(rows.map((row) => [row.version, row.active, row.locked]), [[1, false, false], [2, true, true]]);
      const attempt = await UgcClassificationAttempt.findOne({ contentId: APPROVED_CONTENT_ID }).lean();
      assert.equal(attempt.error.code, 'invalid_model_response');
      assert.equal(attempt.usage.inputTokens, 9800, 'usage is recorded even though validation failed');
      assert.equal(attempt.chargeState, 'confirmed_usage');
      assert.equal(attempt.attemptHistory.length, 1);
      const grant = await UgcHistoricalUpgradeGrant.findOne({ code: GRANT_CODE }).lean();
      assert.equal(grant.status, 'failed');
      assert.equal(grant.result.promoted, false);
      assert.equal(grant.result.priorPreserved, true);
      assert.equal(grant.result.authoritative.version, 2);
      const auth = await UgcMultimediaAuthorization.findOne({ code: AUTHORIZATION_CODE }).lean();
      assert.equal(auth.status, 'consumed', 'a paid submission retains the reservation');
      // The single use is spent: it cannot be queued again.
      const again = await queue('request-key-0009');
      assert.equal(again.ok, false);
      assert.equal(again.code, 'grant_failed');
    });

    test('provider failure with no usage keeps the reservation and the previous classification', async () => {
      await readyToRun();
      const { result } = await dispatch({ openai: () => ({ status: 500, body: { error: { message: 'boom' } } }) });
      assert.equal(result.ok, false);
      assert.equal(calls.openai, 1);
      assert.equal((await UgcContentClassification.findOne({ contentId: APPROVED_CONTENT_ID, active: true }).lean()).version, 2);
      const auth = await UgcMultimediaAuthorization.findOne({ code: AUTHORIZATION_CODE }).lean();
      assert.equal(auth.status, 'consumed');
      assert.ok(auth.settlement.unresolvedExposureUsd > 0);
      assert.equal((await UgcHistoricalUpgradeGrant.findOne({ code: GRANT_CODE }).lean()).status, 'failed');
    });

    test('concurrent dispatchers make exactly one paid request', async () => {
      await readyToRun();
      const options = { openai: (request) => modelReply(request) };
      const [first, second] = await Promise.all([dispatch(options), dispatch(options)]);
      assert.equal(calls.openai, 1);
      assert.equal(calls.transcription, 1);
      assert.equal([first.result, second.result].filter((entry) => entry.processed === 1).length, 1);
      assert.equal((await UgcContentClassification.countDocuments({ contentId: APPROVED_CONTENT_ID, version: 3 })), 1);
      assert.equal((await UgcContentClassification.countDocuments({ contentId: APPROVED_CONTENT_ID, active: true })), 1);
    });

    test('media that cannot be downloaded returns the single use unspent', async () => {
      await readyToRun();
      const { result } = await dispatch({ openai: (request) => modelReply(request), mediaStatus: 403 });
      assert.equal(result.ok, false);
      assert.equal(result.returnedUnspent, true);
      assert.equal(calls.openai + calls.transcription, 0);
      const grant = await UgcHistoricalUpgradeGrant.findOne({ code: GRANT_CODE }).lean();
      assert.equal(grant.status, 'authorized');
      assert.equal(grant.attemptsStarted, 0);
      assert.equal((await UgcMultimediaAuthorization.findOne({ code: AUTHORIZATION_CODE }).lean()).status, 'active');
      assert.equal((await UgcContentClassification.findOne({ contentId: APPROVED_CONTENT_ID, active: true }).lean()).version, 2);
      // Re-queue works with a new request key.
      assert.equal((await queue('request-key-0002')).ok, true);
    });

    test('insufficient function budget defers without spending or claiming the handoff', async () => {
      await readyToRun();
      const { result } = await dispatch({ openai: (request) => modelReply(request), extra: { remainingMs: 12000 } });
      assert.equal(result.ok, false);
      assert.equal(result.returnedUnspent, true);
      assert.equal(calls.media + calls.openai + calls.transcription, 0);
      const handoff = await UgcMediaHandoff.findOne({ handoffKey: `instagram:${APPROVED_PLATFORM_CONTENT_ID}` }).lean();
      assert.equal(handoff.status, 'ready');
    });

    test('an eligibility change after queueing refuses the run before any paid work', async () => {
      await readyToRun();
      await UgcContentClassification.updateOne({ contentId: APPROVED_CONTENT_ID, version: 2 }, { $set: { reviewStatus: 'corrected' } });
      const { result } = await dispatch({ openai: (request) => modelReply(request) });
      assert.equal(result.ok, false);
      assert.match(result.code, /^ineligible_/);
      assert.equal(calls.openai + calls.transcription + calls.media, 0);
      assert.equal((await UgcContentClassification.findOne({ contentId: APPROVED_CONTENT_ID, active: true }).lean()).reviewStatus, 'corrected');
    });

    test('a missing provider key is refused before spend instead of silently downgrading to frames only', async () => {
      await readyToRun();
      const { result } = await dispatch({ openai: (request) => modelReply(request), extra: { env: { ...ENV, UGC_OPENAI_API_KEY: '' } } });
      assert.equal(result.code, 'execution_not_enabled');
      assert.equal(calls.openai + calls.transcription, 0);
      assert.equal((await UgcHistoricalUpgradeGrant.findOne({ code: GRANT_CODE }).lean()).status, 'queued');
    });

    test('a lapsed execution lease fails closed and is never re-run', async () => {
      await readyToRun();
      await UgcHistoricalUpgradeGrant.updateOne({ code: GRANT_CODE }, { $set: { status: 'running', attemptsStarted: 1, claimToken: 'old', claimExpiresAt: new Date(Date.now() - 1000) } });
      const { result } = await dispatch({ openai: (request) => modelReply(request) });
      assert.equal(result.code, 'no_queued_upgrade');
      const grant = await UgcHistoricalUpgradeGrant.findOne({ code: GRANT_CODE }).lean();
      assert.equal(grant.status, 'failed');
      assert.equal(grant.result.outcome, 'abandoned_ambiguous');
      assert.equal(calls.openai, 0);
    });

    test('empty transcript is recorded explicitly and the upgrade still promotes on the remaining evidence', async () => {
      await readyToRun();
      const { result } = await dispatch({
        openai: (request) => modelReply(request),
        transcription: { status: 200, body: { text: '' } },
      });
      assert.equal(result.ok, true);
      const request = openaiRequests[0];
      assert.match(request.input[1].content[0].text, /Transcript: transcription ran but returned no speech text/);
      assert.doesNotMatch(request.input[1].content[0].text, /kind=transcript value=/);
      const v3 = await UgcContentClassification.findOne({ contentId: APPROVED_CONTENT_ID, version: 3 }).lean();
      assert.equal(v3.evidenceSupplied.transcript.state, 'received_empty');
      assert.equal(v3.evidenceSupplied.transcript.supplied, false);
      assert.equal((await UgcHistoricalUpgradeGrant.findOne({ code: GRANT_CODE }).lean()).result.transcriptState, 'received_empty');
    });
  });

  describe('dispatcher wiring', () => {
    const { handleDispatchRequest } = require('../services/ugc/sync/scheduledHttp');
    const queueModule = require('../services/ugc/classification/historicalQueue');
    const { MIN_SAME_INVOCATION_MS } = require('../services/ugc/media/budgetMs');
    const stubs = { engine: { live: false }, financial: { preflight: { userId: 'stub' }, expectedAccountId: 'stub' } };
    let realUpgrade;
    let realQueue;
    let seen;

    beforeEach(() => {
      realUpgrade = upgrade.processQueuedHistoricalUpgrades;
      realQueue = queueModule.processClassificationQueue;
      seen = { upgrade: [], deferred: [] };
      upgrade.processQueuedHistoricalUpgrades = async (input) => {
        seen.upgrade.push(input);
        return { ok: true, processed: 1, code: 'historical_upgrade_v3_promoted' };
      };
      queueModule.processClassificationQueue = async (input) => {
        seen.deferred.push(input);
        return { ok: true, processed: 0, attempted: 0, code: 'none_queued', results: [] };
      };
    });

    afterEach(() => {
      upgrade.processQueuedHistoricalUpgrades = realUpgrade;
      queueModule.processClassificationQueue = realQueue;
    });

    test('the production cron call (env only) gives multimedia the real function budget, not the 20 s polling budget', async () => {
      const response = await handleDispatchRequest({ env: ENV, ...stubs });
      assert.equal(response.status, 200, JSON.stringify(response.body));
      assert.equal(seen.upgrade.length, 1);
      assert.ok(seen.upgrade[0].remainingMs >= MIN_SAME_INVOCATION_MS, `remaining ${seen.upgrade[0].remainingMs}`);
      assert.ok(seen.upgrade[0].remainingMs > 40000);
      assert.equal(response.body.historicalUpgrade.processed, 1);
      // One paid unit of work per invocation: the classification queue does not also run.
      assert.equal(seen.deferred.length, 0);
    });

    test('an explicit short caller budget still bounds the whole invocation', async () => {
      await handleDispatchRequest({ env: ENV, ...stubs, invocationBudgetMs: 20000 });
      assert.ok(seen.upgrade.length === 0 || seen.upgrade[0].remainingMs <= 20000);
    });

    test('with no upgrade pending the classification queue still runs with the same budget', async () => {
      upgrade.processQueuedHistoricalUpgrades = async (input) => {
        seen.upgrade.push(input);
        return { ok: true, processed: 0, code: 'nothing_queued' };
      };
      const response = await handleDispatchRequest({ env: ENV, ...stubs });
      assert.equal(response.status, 200);
      assert.equal(seen.deferred.length, 1);
      assert.ok(seen.deferred[0].remainingMs >= MIN_SAME_INVOCATION_MS);
    });

    test('a gated-off dispatcher runs nothing', async () => {
      const response = await handleDispatchRequest({ env: { ...ENV, UGC_DISPATCHER_ENABLED: 'false' }, ...stubs });
      assert.equal(response.status, 403);
      assert.equal(seen.upgrade.length + seen.deferred.length, 0);
    });
  });

  describe('admin route', () => {
    let server;
    let baseUrl;
    const savedEnv = {};
    const ugcAdmin = { _id: new mongoose.Types.ObjectId(), isSuperAdmin: false, sectionAccess: ['ugc'] };
    const superAdmin = { _id: new mongoose.Types.ObjectId(), isSuperAdmin: true, sectionAccess: [] };
    const outsider = { _id: new mongoose.Types.ObjectId(), isSuperAdmin: false, sectionAccess: ['leads'] };

    before(async () => {
      for (const admin of [ugcAdmin, superAdmin, outsider]) admins.set(String(admin._id), admin);
      savedEnv.UGC_ENABLED = process.env.UGC_ENABLED;
      process.env.UGC_ENABLED = 'true';
      const app = express();
      app.use(express.json());
      app.use('/api/admin/ugc/operations', buildOperationsRouter({ env: ENV, fetch: apifyFetch(), lookup }));
      server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      baseUrl = `http://127.0.0.1:${server.address().port}`;
    });

    after(async () => {
      if (savedEnv.UGC_ENABLED === undefined) delete process.env.UGC_ENABLED;
      else process.env.UGC_ENABLED = savedEnv.UGC_ENABLED;
      if (server) await new Promise((resolve) => server.close(resolve));
    });

    function tokenFor(admin) {
      return jwt.sign({ adminId: String(admin._id) }, ADMIN_SECRET);
    }

    function request(method, route, admin, body) {
      return new Promise((resolve, reject) => {
        const payload = body === undefined ? null : JSON.stringify(body);
        const req = http.request(`${baseUrl}/api/admin/ugc/operations${route}`, {
          method,
          headers: {
            ...(admin ? { Authorization: `Bearer ${tokenFor(admin)}` } : {}),
            ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          },
        }, (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            let parsed = null;
            try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { parsed = null; }
            resolve({ status: res.statusCode, body: parsed });
          });
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
      });
    }

    const goodBody = () => ({
      contentId: APPROVED_CONTENT_ID,
      grantCode: GRANT_CODE,
      authorizationCode: AUTHORIZATION_CODE,
      requestKey: 'request-key-route-1',
      confirm: true,
    });

    test('rejects anonymous, outsider, ugc-section and even super admins without the explicit grant', async () => {
      await seedProductionLikeState();
      await prepareAndAuthorize();
      assert.equal((await request('POST', '/historical-multimedia-upgrade/queue', null, goodBody())).status, 401);
      assert.equal((await request('POST', '/historical-multimedia-upgrade/queue', outsider, goodBody())).status, 403);
      const noGrant = await request('POST', '/historical-multimedia-upgrade/queue', ugcAdmin, goodBody());
      assert.equal(noGrant.status, 403);
      assert.equal(noGrant.body.code, 'operational_permission_required');
      const superNoGrant = await request('POST', '/historical-multimedia-upgrade/queue', superAdmin, goodBody());
      assert.equal(superNoGrant.status, 403);
      assert.equal((await UgcHistoricalUpgradeGrant.findOne({ code: GRANT_CODE }).lean()).status, 'authorized');
    });

    test('with the explicit grant: requires confirmation, queues once, never executes, ignores client budgets', async () => {
      await seedProductionLikeState();
      await prepareAndAuthorize();
      await UgcOperatorGrant.create({ adminId: ugcAdmin._id, permissions: ['approve_multimedia_upgrade'], issuedBy: superAdmin._id });
      const unconfirmed = await request('POST', '/historical-multimedia-upgrade/queue', ugcAdmin, { ...goodBody(), confirm: false });
      assert.equal(unconfirmed.status, 400);
      const wrongContent = await request('POST', '/historical-multimedia-upgrade/queue', ugcAdmin, { ...goodBody(), contentId: '000000000000000000000002' });
      assert.equal(wrongContent.status, 403);
      assert.equal(wrongContent.body.code, 'content_not_authorized_for_upgrade');
      const queued = await request('POST', '/historical-multimedia-upgrade/queue', ugcAdmin, { ...goodBody(), budget: 100, reservationUsd: 5 });
      assert.equal(queued.status, 202);
      assert.equal(queued.body.queued, true);
      assert.equal(queued.body.providerRequests, 0);
      assert.equal(queued.body.openaiRequests, 0);
      assert.equal(queued.body.apifyActorRuns, 0);
      assert.equal(JSON.stringify(queued.body).includes('t50-historical'), false);
      assert.equal(calls.openai + calls.transcription + calls.media, 0);
      const auth = await UgcMultimediaAuthorization.findOne({ code: AUTHORIZATION_CODE }).lean();
      assert.equal(auth.reservationUsd, 0.0066, 'a client cannot change the reservation');
      assert.equal(auth.status, 'active', 'queueing reserves nothing and spends nothing');
      const repeat = await request('POST', '/historical-multimedia-upgrade/queue', ugcAdmin, goodBody());
      assert.equal(repeat.status, 200);
      assert.equal(repeat.body.duplicate, true);
    });

    test('GET is read-only and exposes no execution', async () => {
      await seedProductionLikeState();
      await prepareAndAuthorize();
      const before = await UgcHistoricalUpgradeGrant.findOne({ code: GRANT_CODE }).lean();
      const status = await request('GET', '/historical-multimedia-upgrade', ugcAdmin);
      assert.equal(status.status, 200);
      assert.equal(status.body.executesOnRead, false);
      assert.equal(status.body.grant.status, 'authorized');
      assert.equal(status.body.authoritative.version, 2);
      const after = await UgcHistoricalUpgradeGrant.findOne({ code: GRANT_CODE }).lean();
      assert.equal(String(after.updatedAt), String(before.updatedAt));
      assert.equal((await request('GET', '/historical-multimedia-upgrade/queue', ugcAdmin)).status, 404);
      assert.equal(calls.openai + apifyCalls.length, 0);
    });

    test('the route module has no reclassification endpoint, cron secret or local execution path', () => {
      const source = fs.readFileSync(require.resolve('../routes/ugcOperationsRoutes'), 'utf8');
      const block = source.slice(source.indexOf("router.get('/historical-multimedia-upgrade'"), source.indexOf('// ---- Permanent automation controls'));
      assert.equal(/CRON_SECRET|processQueuedHistoricalUpgrades|processSameInvocationMultimedia|classifyLive|enqueueClassification/.test(block), false);
      assert.equal(/router\.(put|patch|delete)\(/.test(block), false);
      const script = fs.readFileSync(path.join(__dirname, '../scripts/ugcHistoricalMultimediaUpgradeOnce.js'), 'utf8');
      assert.equal(/processSameInvocationMultimedia|executeHistoricalMultimediaUpgrade/.test(script), false);
    });
  });
});
