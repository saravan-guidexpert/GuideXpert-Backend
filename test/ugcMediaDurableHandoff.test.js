'use strict';

const assert = require('node:assert/strict');
const { after, before, describe, test } = require('node:test');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

const UgcMediaHandoff = require('../models/UgcMediaHandoff');
const UgcMultimediaAuthorization = require('../models/UgcMultimediaAuthorization');
const { encryptPayload, decryptPayload } = require('../services/ugc/media/handoffCrypto');
const {
  captureMediaHandoffFromRaw,
  peekMediaHandoff,
  claimMediaHandoff,
  clearLocalMediaHandoffsForTests,
  resetMediaHandoffsForTests,
  estimateSameInvocationMs,
  mayRunSameInvocation,
  prepareProductionMultimediaAuthorization,
  assertMultimediaExecutionAuthorized,
  activateMultimediaAuthorization,
  runMultimediaRuntimeDiagnostic,
} = require('../services/ugc/media');

const ENV = {
  ADMIN_JWT_SECRET: 'test-admin-jwt-secret-for-handoff-encryption',
  UGC_MULTIMEDIA_APPROVAL: 'owner-approved',
};

describe('UGC durable media handoffs and multimedia auth', { timeout: 120000 }, () => {
  let mongo;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_durable_handoff_test' });
    await Promise.all([
      UgcMediaHandoff.createIndexes(),
      UgcMultimediaAuthorization.createIndexes(),
    ]);
    Object.assign(process.env, ENV);
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  test('encrypts and decrypts media-reference payloads without storing media bytes', () => {
    const sealed = encryptPayload({
      items: [{ role: 'video', url: 'https://scontent.cdninstagram.com/v/t50.mp4?oe=ABC', expiry: null }],
    }, ENV);
    assert.equal(typeof sealed.ciphertext, 'string');
    assert.equal(sealed.ciphertext.includes('t50.mp4'), false);
    const opened = decryptPayload(sealed, ENV);
    assert.equal(opened.items[0].url.includes('t50.mp4'), true);
  });

  test('persists encrypted durable handoff and supports atomic claim across invocations', async () => {
    await resetMediaHandoffsForTests();
    const captured = await captureMediaHandoffFromRaw({
      id: 'durable-reel-2',
      videoUrl: 'https://scontent.cdninstagram.com/v/t50.mp4?oe=6B16CCDA&oh=1',
      mediaUrlsExpireAt: '2031-01-01T00:00:00.000Z',
    }, { platform: 'instagram', platformContentId: 'durable-reel-2', contentType: 'reel' }, {
      env: ENV,
      lookup: async () => [{ address: '157.240.0.1' }],
    });
    assert.equal(captured.ok, true);
    assert.equal(captured.receipt.durable, true);

    const stored = await UgcMediaHandoff.findOne({ handoffKey: 'instagram:durable-reel-2' }).lean();
    assert.ok(stored);
    assert.equal(stored.status, 'ready');
    assert.equal(JSON.stringify(stored).includes('t50.mp4'), false);
    assert.equal(stored.ciphertext.includes('http'), false);

    // Separate Vercel invocation: local memory/disk gone, Atlas row remains.
    clearLocalMediaHandoffsForTests();
    const peeked = await peekMediaHandoff('instagram', 'durable-reel-2', { env: ENV });
    assert.equal(peeked.readyCount >= 1, true);
    assert.equal(peeked.durable, true);

    const first = await claimMediaHandoff('instagram', 'durable-reel-2', { env: ENV, consume: true });
    assert.equal(first.ok, true);
    assert.equal(first.durable, true);
    assert.equal(first.items[0].url.includes('t50.mp4'), true);

    const second = await claimMediaHandoff('instagram', 'durable-reel-2', { env: ENV, consume: true });
    assert.equal(second.ok, false);
    assert.equal(second.code, 'media_handoff_missing');
  });

  test('same-invocation budget does not assume 60s is always enough', () => {
    const estimate = estimateSameInvocationMs({ itemCount: 1, frames: 4 });
    assert.equal(estimate.estimatedMs > 0, true);
    assert.equal(typeof estimate.fitsDefaultVercelBudget, 'boolean');
    const refused = mayRunSameInvocation({ remainingMs: 5000, itemCount: 1, frames: 4 });
    assert.equal(refused.ok, false);
    const ok = mayRunSameInvocation({ remainingMs: 55000, itemCount: 1, frames: 2, downloadTimeoutMs: 5000 });
    assert.equal(ok.ok, true);
  });

  test('production multimedia authorization prepares inactive and refuses dual execution', async () => {
    await UgcMultimediaAuthorization.deleteMany({});
    const prepared = await prepareProductionMultimediaAuthorization({ retireLocal: true });
    assert.equal(prepared.ok, true);
    assert.equal(prepared.authorization.status, 'prepared_inactive');
    const blocked = await assertMultimediaExecutionAuthorized({ env: ENV });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'multimedia_authorization_inactive');
    const refused = await activateMultimediaAuthorization({ explicitOwnerApproval: false });
    assert.equal(refused.ok, false);
    const activated = await activateMultimediaAuthorization({
      explicitOwnerApproval: true,
      note: 'test activation only',
    });
    assert.equal(activated.ok, true);
    assert.equal(activated.authorization.status, 'active');
    const allowed = await assertMultimediaExecutionAuthorized({ env: ENV });
    assert.equal(allowed.ok, true);
  });

  test('synthetic runtime diagnostic exercises ffmpeg without provider calls', async () => {
    const result = await runMultimediaRuntimeDiagnostic({ env: ENV });
    assert.equal(result.providerRequests, 0);
    assert.equal(result.openaiRequests, 0);
    assert.equal(result.apifyRequests, 0);
    assert.equal(result.transcriptionSubmitted, false);
    assert.equal(result.classificationSubmitted, false);
    assert.equal(result.cleanup.attempted, true);
    if (result.binaries.ffmpegAvailable) {
      assert.equal(result.steps.versions.ffmpegOk, true);
      assert.equal(result.ok, true);
      assert.equal(result.cleanup.removed, true);
      assert.equal(result.steps.frames.ok, true);
      assert.equal(result.steps.audio.ok, true);
    } else {
      assert.equal(result.code, 'binaries_unavailable');
    }
  });
});
