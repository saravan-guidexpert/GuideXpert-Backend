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
  CONTENT_ID,
  PLATFORM_CONTENT_ID,
  reconcileFailedMultimediaRecord,
} = require('../services/ugc/classification/historicalReconciliation');

async function seed({ attemptModel = 'gpt-6-luna' } = {}) {
  await Promise.all([
    UgcContent.deleteMany({}), UgcContentClassification.deleteMany({}),
    UgcClassificationAttempt.deleteMany({}), UgcMultimediaAuthorization.deleteMany({}),
  ]);
  const exec = new mongoose.Types.ObjectId();
  await UgcContent.collection.insertOne({
    _id: new mongoose.Types.ObjectId(CONTENT_ID),
    schemaVersion: 1,
    platform: 'instagram',
    platformContentId: PLATFORM_CONTENT_ID,
    contentType: 'reel',
    contentTypeAvailability: 'present',
    shortsClassification: { value: null, availability: 'unsupported' },
    title: { value: null, availability: 'unsupported' },
    caption: { value: 'Besties beyond the office', availability: 'present' },
    description: { value: null, availability: 'missing' },
    permalink: { value: 'https://www.instagram.com/reel/x/', availability: 'present' },
    publishedAt: new Date(),
    publishedAtAvailability: 'present',
    durationSeconds: { value: 29.133, availability: 'present' },
    firstDiscoveredAt: new Date(),
    lastObservedAt: new Date(),
    provider: 'apify',
    firstSourceExecutionId: exec,
    lastSourceExecutionId: exec,
    fieldAvailability: {},
    ownerPlatformAccountId: '1',
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const attempt = await UgcClassificationAttempt.create({
    idempotencyKey: `content:${CONTENT_ID}`,
    contentId: CONTENT_ID,
    platform: 'instagram',
    platformContentId: PLATFORM_CONTENT_ID,
    evidenceFingerprint: 'cd84',
    taxonomyVersion: 'ugc-genres-1',
    promptVersion: 'ugc-genre-prompt-2',
    modelId: attemptModel,
    status: 'review_required',
    maxAttempts: 1,
    submissionStarted: true,
    error: { code: 'invalid_model_response', message: 'evidence_types', retryable: false, submission: null },
    invalidResponseSummary: { validationErrors: ['evidence_types'], keys: [] },
  });
  const base = {
    contentId: CONTENT_ID,
    platform: 'instagram',
    platformContentId: PLATFORM_CONTENT_ID,
    secondaryGenres: [],
    presentationStyle: 'unknown',
    promotionalIntent: 'unknown',
    sponsorshipIndicators: [],
    taxonomyVersion: 'ugc-genres-1',
    classifiedAt: new Date(),
    confidenceMeaning: 'model_reported_uncalibrated',
    explanation: 'x',
    primaryGenre: 'unclassified',
    status: 'insufficient_evidence',
    reviewStatus: 'unreviewed',
    sourceAttemptId: attempt._id,
  };
  await UgcContentClassification.create({
    ...base, version: 1, active: false, locked: false, evidenceMode: 'metadata_only', evidenceFingerprint: 'bd39',
    modelId: 'gpt-6-luna', promptVersion: 'ugc-genre-prompt-1', modelOutput: { modelId: 'gpt-6-luna' },
  });
  await UgcContentClassification.updateOne({ contentId: CONTENT_ID, version: 1 }, { $set: { active: false } });
  await UgcContentClassification.create({
    ...base, version: 2, active: true, locked: true, evidenceMode: 'visual', evidenceFingerprint: 'cd84',
    modelId: 'gemini-3.8-flash', promptVersion: 'ugc-genre-prompt-2',
    modelOutput: { modelId: 'gemini-3.8-flash', status: 'insufficient_evidence' },
    evidenceCoverage: { caption: false, frames: false, slides: false, transcript: false, audio: false, note: 'Insufficient evidence for content intelligence.' },
  });
  await UgcMultimediaAuthorization.create({
    code: 'ugc-production-multimedia-1', status: 'consumed', reservationUsd: 0.0071, remainingQuota: 0, maxQuota: 1,
    maxDurationSeconds: 30, maxFrames: 4, maxOutputTokens: 1024, promptVersion: 'ugc-genre-prompt-2', taxonomyVersion: 'ugc-genres-1',
    classificationModel: 'gpt-6-luna', transcriptionModel: 'gpt-transcribe', spentUsd: 0.0045,
    consumedContentId: CONTENT_ID, consumedPlatformContentId: PLATFORM_CONTENT_ID,
    boundContentId: CONTENT_ID, boundPlatformContentId: PLATFORM_CONTENT_ID, historicalUpgrade: true,
  });
}

describe('audited reconciliation of the failed multimedia classification', () => {
  let mongo;
  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_reconcile_test' });
  });
  after(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  test('refuses any other content id', async () => {
    const result = await reconcileFailedMultimediaRecord({ contentId: '000000000000000000000001', apply: true });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'content_not_approved_for_reconciliation');
  });

  test('dry run changes nothing and reports the plan', async () => {
    await seed();
    const result = await reconcileFailedMultimediaRecord({});
    assert.equal(result.code, 'dry_run');
    assert.equal(result.applied, false);
    assert.equal(result.plan.corrected.modelId, 'gpt-6-luna');
    const row = await UgcContentClassification.findOne({ contentId: CONTENT_ID, version: 2 }).lean();
    assert.equal(row.modelId, 'gemini-3.8-flash');
    assert.equal((row.provenance || []).length, 0);
  });

  test('apply corrects attribution only, preserves prior values, locks, v1, spend, and status', async () => {
    await seed();
    const before = await UgcMultimediaAuthorization.findOne({ code: 'ugc-production-multimedia-1' }).lean();
    const result = await reconcileFailedMultimediaRecord({ apply: true });
    assert.equal(result.code, 'reconciled');

    const v1 = await UgcContentClassification.findOne({ contentId: CONTENT_ID, version: 1 }).lean();
    const v2 = await UgcContentClassification.findOne({ contentId: CONTENT_ID, version: 2 }).lean();
    assert.equal(v1.active, false);
    assert.equal(v1.modelId, 'gpt-6-luna');
    assert.equal(v2.active, true);
    assert.equal(v2.locked, true, 'lock preserved');
    assert.equal(v2.status, 'insufficient_evidence');
    assert.equal(v2.primaryGenre, 'unclassified');
    assert.equal(v2.modelId, 'gpt-6-luna');
    assert.equal(v2.modelOutput.modelId, 'gpt-6-luna');
    assert.equal(v2.provider, 'openai');
    assert.equal(v2.evidenceCoverage.frames, true);
    assert.equal(v2.evidenceCoverage.transcript, false);
    assert.equal(v2.provenance.length, 1);
    assert.equal(v2.provenance[0].previous.classification.modelId, 'gemini-3.8-flash');
    assert.equal(v2.provenance[0].previous.classification.evidenceCoverage.frames, false);

    const attempt = await UgcClassificationAttempt.findOne({ contentId: CONTENT_ID }).lean();
    assert.equal(attempt.status, 'review_required');
    assert.equal(attempt.submissionStarted, true);
    assert.equal(attempt.modelId, 'gpt-6-luna');
    assert.equal(attempt.chargeState, 'unknown');
    assert.equal(attempt.usage.usageDerivedCostUsd, null, 'no invented usage');
    assert.equal(attempt.provenance.length, 1);

    const auth = await UgcMultimediaAuthorization.findOne({ code: 'ugc-production-multimedia-1' }).lean();
    assert.equal(auth.status, 'consumed');
    assert.equal(auth.remainingQuota, 0);
    assert.equal(auth.spentUsd, before.spentUsd, 'recorded spend unchanged');
    assert.equal(auth.settlement.classification.state, 'unknown');
    assert.equal(auth.settlement.classification.usd, null);
    assert.equal(auth.settlement.transcription.state, 'estimated_upper_bound');
    assert.equal(auth.settlement.confirmedUsd, 0);
    assert.equal(auth.settlement.unresolvedExposureUsd, 0.001716);
    assert.equal(auth.audit.some((row) => row.action === 'settlement_reconciled'), true);
  });

  test('is idempotent and never reactivates or re-reserves the consumed authorization', async () => {
    await seed();
    await reconcileFailedMultimediaRecord({ apply: true });
    const again = await reconcileFailedMultimediaRecord({ apply: true });
    assert.equal(again.code, 'already_reconciled');
    const v2 = await UgcContentClassification.findOne({ contentId: CONTENT_ID, version: 2 }).lean();
    assert.equal(v2.provenance.length, 1);
    const auth = await UgcMultimediaAuthorization.findOne({ code: 'ugc-production-multimedia-1' }).lean();
    assert.equal(auth.status, 'consumed');
  });

  test('revises a previously written ceiling while preserving the earlier value and spend', async () => {
    await seed();
    await reconcileFailedMultimediaRecord({ apply: true });
    await UgcMultimediaAuthorization.updateOne(
      { code: 'ugc-production-multimedia-1' },
      { $set: { 'settlement.classification.exposureUpperBoundUsd': 0.001384, 'settlement.unresolvedExposureUsd': 0.001384 } }
    );
    const dry = await reconcileFailedMultimediaRecord({});
    assert.equal(dry.code, 'dry_run_ceiling_revision');
    const revised = await reconcileFailedMultimediaRecord({ apply: true });
    assert.equal(revised.code, 'ceiling_revised');
    const auth = await UgcMultimediaAuthorization.findOne({ code: 'ugc-production-multimedia-1' }).lean();
    assert.equal(auth.settlement.unresolvedExposureUsd, 0.001716);
    assert.equal(auth.settlement.classification.exposureUpperBoundUsd, 0.001716);
    assert.equal(auth.settlement.revisions[0].previous.exposureUpperBoundUsd, 0.001384);
    assert.equal(auth.spentUsd, 0.0045);
    assert.equal(auth.status, 'consumed');
    const again = await reconcileFailedMultimediaRecord({ apply: true });
    assert.equal(again.code, 'already_reconciled');
  });

  test('refuses to touch records that do not match the expected failure', async () => {
    await seed({ attemptModel: 'gemini-3.6-flash' });
    const result = await reconcileFailedMultimediaRecord({ apply: true });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'preconditions_not_met');
    const v2 = await UgcContentClassification.findOne({ contentId: CONTENT_ID, version: 2 }).lean();
    assert.equal(v2.modelId, 'gemini-3.8-flash');
  });
});
