'use strict';

const assert = require('node:assert/strict');
const { after, before, describe, test } = require('node:test');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

const UgcContent = require('../models/UgcContent');
const UgcContentClassification = require('../models/UgcContentClassification');
const UgcClassificationAttempt = require('../models/UgcClassificationAttempt');
const UgcMultimediaAuthorization = require('../models/UgcMultimediaAuthorization');
const {
  APPROVED_CONTENT_ID,
  APPROVED_PLATFORM_CONTENT_ID,
  assertHistoricalUpgradeEligible,
} = require('../services/ugc/classification/historicalMultimediaUpgrade');
const {
  prepareProductionMultimediaAuthorization,
  activateMultimediaAuthorization,
  bindMultimediaAuthorizationToContent,
  reserveMultimediaAuthorization,
} = require('../services/ugc/media/multimediaAuthorization');
const { enqueueClassification } = require('../services/ugc/classification/lifecycle');
const { buildEvidence } = require('../services/ugc/classification/evidence');

const EXEC_ID = new mongoose.Types.ObjectId();

async function seedApprovedContent() {
  await UgcContent.collection.insertOne({
    _id: new mongoose.Types.ObjectId(APPROVED_CONTENT_ID),
    schemaVersion: 1,
    platform: 'instagram',
    platformContentId: APPROVED_PLATFORM_CONTENT_ID,
    contentType: 'reel',
    contentTypeAvailability: 'present',
    shortsClassification: { value: null, availability: 'unsupported' },
    title: { value: null, availability: 'unsupported' },
    caption: { value: 'A long enough caption for evidence.', availability: 'present' },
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
}

describe('historical multimedia upgrade gate', () => {
  let mongo;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_historical_upgrade_test' });
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  test('refuses non-approved content ids and protects human-locked rows', async () => {
    await UgcContent.deleteMany({});
    await UgcContentClassification.deleteMany({});
    await UgcClassificationAttempt.deleteMany({});

    const other = await assertHistoricalUpgradeEligible({ contentId: '000000000000000000000001' });
    assert.equal(other.ok, false);
    assert.equal(other.code, 'content_not_approved_for_historical_upgrade');

    await seedApprovedContent();

    const attempt = await UgcClassificationAttempt.create({
      idempotencyKey: `content:${APPROVED_CONTENT_ID}`,
      contentId: APPROVED_CONTENT_ID,
      platform: 'instagram',
      platformContentId: APPROVED_PLATFORM_CONTENT_ID,
      evidenceFingerprint: 'meta-1',
      taxonomyVersion: 'ugc-genres-1',
      promptVersion: 'ugc-genre-prompt-1',
      modelId: 'gpt-6-luna',
      status: 'review_required',
      maxAttempts: 1,
    });

    await UgcContentClassification.create({
      contentId: APPROVED_CONTENT_ID,
      platform: 'instagram',
      platformContentId: APPROVED_PLATFORM_CONTENT_ID,
      version: 1,
      active: true,
      locked: true,
      primaryGenre: 'unclassified',
      secondaryGenres: [],
      presentationStyle: 'unknown',
      promotionalIntent: 'unknown',
      sponsorshipIndicators: [],
      evidenceMode: 'metadata_only',
      evidenceFingerprint: 'meta-1',
      modelId: 'gpt-6-luna',
      taxonomyVersion: 'ugc-genres-1',
      promptVersion: 'ugc-genre-prompt-1',
      classifiedAt: new Date(),
      confidenceMeaning: 'model_reported_uncalibrated',
      explanation: 'thin',
      status: 'insufficient_evidence',
      reviewStatus: 'corrected',
      modelOutput: { status: 'insufficient_evidence' },
      sourceAttemptId: attempt._id,
    });

    const blocked = await assertHistoricalUpgradeEligible({ contentId: APPROVED_CONTENT_ID });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'human_locked');
  });

  test('binds authorization to approved content without raising quota and rejects other reserves', async () => {
    await UgcContent.deleteMany({});
    await UgcContentClassification.deleteMany({});
    await UgcClassificationAttempt.deleteMany({});
    await UgcMultimediaAuthorization.deleteMany({});
    await seedApprovedContent();

    await prepareProductionMultimediaAuthorization({ retireLocal: false });
    await activateMultimediaAuthorization({ explicitOwnerApproval: true, note: 'test' });

    const attempt = await UgcClassificationAttempt.create({
      idempotencyKey: `content:${APPROVED_CONTENT_ID}`,
      contentId: APPROVED_CONTENT_ID,
      platform: 'instagram',
      platformContentId: APPROVED_PLATFORM_CONTENT_ID,
      evidenceFingerprint: 'meta-2',
      taxonomyVersion: 'ugc-genres-1',
      promptVersion: 'ugc-genre-prompt-1',
      modelId: 'gpt-6-luna',
      status: 'review_required',
      maxAttempts: 1,
    });
    await UgcContentClassification.create({
      contentId: APPROVED_CONTENT_ID,
      platform: 'instagram',
      platformContentId: APPROVED_PLATFORM_CONTENT_ID,
      version: 1,
      active: true,
      locked: false,
      primaryGenre: 'unclassified',
      secondaryGenres: [],
      presentationStyle: 'unknown',
      promotionalIntent: 'unknown',
      sponsorshipIndicators: [],
      evidenceMode: 'metadata_only',
      evidenceFingerprint: 'meta-2',
      modelId: 'gpt-6-luna',
      taxonomyVersion: 'ugc-genres-1',
      promptVersion: 'ugc-genre-prompt-1',
      classifiedAt: new Date(),
      confidenceMeaning: 'model_reported_uncalibrated',
      explanation: 'thin',
      status: 'insufficient_evidence',
      reviewStatus: 'unreviewed',
      modelOutput: { status: 'insufficient_evidence' },
      sourceAttemptId: attempt._id,
    });

    const eligible = await assertHistoricalUpgradeEligible({ contentId: APPROVED_CONTENT_ID });
    assert.equal(eligible.ok, true);

    const bound = await bindMultimediaAuthorizationToContent({
      explicitOwnerApproval: true,
      contentId: APPROVED_CONTENT_ID,
      platformContentId: APPROVED_PLATFORM_CONTENT_ID,
      reason: 'test bind',
    });
    assert.equal(bound.ok, true);
    assert.equal(bound.authorization.remainingQuota, 1);
    assert.equal(bound.authorization.historicalUpgrade, true);

    const mismatch = await reserveMultimediaAuthorization({
      contentId: '000000000000000000000099',
      platformContentId: 'other',
    });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.code, 'multimedia_authorization_content_mismatch');

    const okReserve = await reserveMultimediaAuthorization({
      contentId: APPROVED_CONTENT_ID,
      platformContentId: APPROVED_PLATFORM_CONTENT_ID,
    });
    assert.equal(okReserve.ok, true);
    assert.equal(okReserve.authorization.remainingQuota, 0);

    const evidence = buildEvidence({
      platform: 'instagram',
      platformContentId: APPROVED_PLATFORM_CONTENT_ID,
      caption: 'A long enough caption for evidence.',
      frames: ['t=1s', 't=2s'],
      contentFormat: 'reel',
      source: 'test',
    }).evidence;
    const reopened = await enqueueClassification({
      contentId: APPROVED_CONTENT_ID,
      platform: 'instagram',
      platformContentId: APPROVED_PLATFORM_CONTENT_ID,
    }, evidence, {
      approvedValidationWrite: true,
      multimediaUpgrade: true,
      upgradeReason: 'test',
    });
    assert.equal(reopened.ok, true);
    assert.equal(reopened.upgraded, true);
    assert.equal(reopened.attempt.status, 'pending');
    assert.ok(reopened.attempt.upgrade);
    assert.equal(reopened.attempt.upgrade.priorStatus, 'review_required');
  });

  test('the speech-test authorization stays inactive and unbound until one reel is named', async () => {
    const prepared = await prepareProductionMultimediaAuthorization({
      code: 'ugc-production-multimedia-3',
      retireLocal: false,
      reservationUsd: 0.0066,
      maxDurationSeconds: 60,
      maxFrames: 4,
      requiresContentBinding: true,
      preparedNote: 'Speech test. Not activated.',
    });
    assert.equal(prepared.ok, true);
    assert.equal(prepared.activated, false);
    assert.equal(prepared.authorization.status, 'prepared_inactive');
    assert.equal(prepared.authorization.reservationUsd, 0.0066);
    assert.equal(prepared.authorization.maxDurationSeconds, 60);
    assert.equal(prepared.authorization.maxFrames, 4);
    assert.equal(prepared.authorization.requiresContentBinding, true);
    assert.equal(prepared.authorization.boundContentId, null);
    assert.equal(prepared.authorization.historicalUpgrade, false);

    const blocked = await activateMultimediaAuthorization({
      explicitOwnerApproval: true,
      code: 'ugc-production-multimedia-3',
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'content_binding_required');
    assert.equal((await UgcMultimediaAuthorization.findOne({ code: 'ugc-production-multimedia-3' }).lean()).status, 'prepared_inactive');

    const bound = await bindMultimediaAuthorizationToContent({
      explicitOwnerApproval: true,
      code: 'ugc-production-multimedia-3',
      contentId: APPROVED_CONTENT_ID,
      platformContentId: APPROVED_PLATFORM_CONTENT_ID,
      reason: 'test binding only',
    });
    assert.equal(bound.ok, true);
    assert.equal(bound.authorization.status, 'prepared_inactive');
    assert.equal(bound.authorization.historicalUpgrade, false);
    await UgcMultimediaAuthorization.deleteOne({ code: 'ugc-production-multimedia-3' });
  });
});
