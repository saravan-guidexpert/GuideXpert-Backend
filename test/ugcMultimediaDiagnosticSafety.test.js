'use strict';

const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { after, before, describe, test } = require('node:test');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

const UgcMultimediaAuthorization = require('../models/UgcMultimediaAuthorization');
const {
  createJob,
  createDiagnosticJob,
  recoverAbandoned,
  removeJob,
  managedRoot,
  JOB_PATTERN,
  DIAG_PATTERN,
} = require('../services/ugc/media/storage');
const {
  mayWriteLocalAuthorizationFile,
  retireLocalAuthorizationFile,
  prepareProductionMultimediaAuthorization,
  activateMultimediaAuthorization,
  reserveMultimediaAuthorization,
  releaseMultimediaAuthorizationReservation,
  consumeMultimediaAuthorization,
  assertMultimediaExecutionAuthorized,
  readMultimediaAuthorizationStatus,
} = require('../services/ugc/media/multimediaAuthorization');
const { runMultimediaRuntimeDiagnostic } = require('../services/ugc/media/runtimeDiagnostic');
const { buildOperationsRouter } = require('../routes/ugcOperationsRoutes');

const ENV = {
  ADMIN_JWT_SECRET: 'test-admin-jwt-secret-for-handoff-encryption',
  UGC_MULTIMEDIA_APPROVAL: 'owner-approved',
};

describe('UGC multimedia diagnostic and authorization safety', { timeout: 120000 }, () => {
  let mongo;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_mm_diag_safety' });
    await UgcMultimediaAuthorization.createIndexes();
    Object.assign(process.env, ENV);
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  test('local authorization file writes are refused on Vercel', async () => {
    assert.equal(mayWriteLocalAuthorizationFile({ VERCEL: '1' }), false);
    assert.equal(mayWriteLocalAuthorizationFile({ VERCEL_ENV: 'production' }), false);
    assert.equal(mayWriteLocalAuthorizationFile({}), true);

    const skipped = retireLocalAuthorizationFile(new Date(), { VERCEL: '1' });
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.code, 'local_authorization_write_skipped_vercel');

    await UgcMultimediaAuthorization.deleteMany({});
    const result = await prepareProductionMultimediaAuthorization({
      retireLocal: true,
      env: { VERCEL: '1', ...ENV },
    });
    assert.equal(result.ok, true);
    assert.equal(result.localWriteSkipped, true);
    assert.equal(result.authorization.status, 'prepared_inactive');
  });

  test('diagnostic directories are isolated from recoverAbandoned concurrent jobs', () => {
    const active = createJob();
    const diag = createDiagnosticJob();
    assert.match(path.basename(active.directory), JOB_PATTERN);
    assert.match(path.basename(diag.directory), DIAG_PATTERN);

    // Aggressive reclaim may remove young job-* dirs, but must never touch diag-*.
    const aggressive = recoverAbandoned({ now: new Date(), staleMs: 1 });
    assert.equal(fs.existsSync(diag.directory), true);
    assert.equal(aggressive.removed.includes(path.basename(diag.directory)), false);

    // Default reclaim keeps live active job-* workspaces and still ignores diag-*.
    const activeLive = createJob();
    const diagLive = createDiagnosticJob();
    const normal = recoverAbandoned({ now: new Date() });
    assert.equal(fs.existsSync(activeLive.directory), true);
    assert.equal(fs.existsSync(diagLive.directory), true);
    assert.equal(normal.removed.includes(path.basename(diagLive.directory)), false);

    if (fs.existsSync(active.directory)) removeJob(active.directory);
    removeJob(diag.directory);
    removeJob(activeLive.directory);
    removeJob(diagLive.directory);
    assert.ok(managedRoot().includes('guidexpert-ugc'));
  });

  test('HTTP authorization route helpers stay read-only and diagnostic reports stage failures', async () => {
    const router = buildOperationsRouter({ env: { UGC_ENABLED: 'true', ...ENV } });
    const stack = router.stack.filter((layer) => layer.route);
    const diag = stack.find((layer) => layer.route.path === '/multimedia-runtime-diagnostic');
    const auth = stack.find((layer) => layer.route.path === '/multimedia-authorization');
    assert.ok(diag);
    assert.ok(auth);
    assert.equal(Boolean(diag.route.methods.post), true);
    assert.equal(Boolean(auth.route.methods.get), true);

    // Ensure route modules no longer reference prepare in the mounted handlers by source contract:
    const routeSource = fs.readFileSync(require.resolve('../routes/ugcOperationsRoutes'), 'utf8');
    const diagBlock = routeSource.slice(
      routeSource.indexOf("router.post('/multimedia-runtime-diagnostic'"),
      routeSource.indexOf("router.get('/multimedia-authorization'")
    );
    const authBlock = routeSource.slice(
      routeSource.indexOf("router.get('/multimedia-authorization'"),
      routeSource.indexOf("router.get('/requests/:requestKey'")
    );
    assert.equal(diagBlock.includes('prepareProductionMultimediaAuthorization'), false);
    assert.equal(authBlock.includes('prepareProductionMultimediaAuthorization'), false);
    assert.equal(authBlock.includes('readMultimediaAuthorizationStatus'), true);
  });

  test('single-use authorization is reserved before paid path and released on failure', async () => {
    await UgcMultimediaAuthorization.deleteMany({});
    await prepareProductionMultimediaAuthorization({ retireLocal: false, env: ENV });
    await activateMultimediaAuthorization({
      explicitOwnerApproval: true,
      note: 'test',
    });
    const reserved = await reserveMultimediaAuthorization({
      platformContentId: 'reel-reserve-1',
      note: 'before paid',
    });
    assert.equal(reserved.ok, true);
    assert.equal(reserved.authorization.status, 'reserved');
    assert.equal(reserved.authorization.remainingQuota, 0);
    assert.ok(reserved.reservationToken);

    const blocked = await assertMultimediaExecutionAuthorized({ env: ENV });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'multimedia_authorization_reserved');

    const second = await reserveMultimediaAuthorization({ platformContentId: 'reel-reserve-2' });
    assert.equal(second.ok, false);

    const released = await releaseMultimediaAuthorizationReservation({
      reservationToken: reserved.reservationToken,
    });
    assert.equal(released.ok, true);
    assert.equal(released.authorization.status, 'active');
    assert.equal(released.authorization.remainingQuota, 1);

    const again = await reserveMultimediaAuthorization({ platformContentId: 'reel-reserve-3' });
    assert.equal(again.ok, true);
    const consumed = await consumeMultimediaAuthorization({
      reservationToken: again.reservationToken,
      platformContentId: 'reel-reserve-3',
      spentUsd: 0,
    });
    assert.equal(consumed.ok, true);
    assert.equal(consumed.authorization.status, 'consumed');
    const status = await readMultimediaAuthorizationStatus({ env: ENV });
    assert.equal(status.executable, false);
    assert.equal(status.status, 'consumed');
  });

  test('ambiguous provider submission retains reservation instead of releasing it', async () => {
    await UgcMultimediaAuthorization.deleteMany({});
    await prepareProductionMultimediaAuthorization({ retireLocal: false, env: ENV });
    await activateMultimediaAuthorization({ explicitOwnerApproval: true, note: 'ambiguous-test' });
    const reserved = await reserveMultimediaAuthorization({ platformContentId: 'ambiguous-reel' });
    assert.equal(reserved.ok, true);

    // Simulate post-submission failure handling: consume/retain rather than release.
    const retained = await consumeMultimediaAuthorization({
      reservationToken: reserved.reservationToken,
      platformContentId: 'ambiguous-reel',
      spentUsd: 0,
      note: 'Retained after ambiguous provider submission.',
    });
    assert.equal(retained.ok, true);
    assert.equal(retained.authorization.status, 'consumed');

    const again = await reserveMultimediaAuthorization({ platformContentId: 'ambiguous-reel-2' });
    assert.equal(again.ok, false);

    const status = await readMultimediaAuthorizationStatus({ env: ENV });
    assert.equal(status.status, 'consumed');
    assert.equal(status.executable, false);
  });

  test('runtime diagnostic succeeds only with processing and cleanup, without auth mutation', async () => {
    await UgcMultimediaAuthorization.deleteMany({});
    await prepareProductionMultimediaAuthorization({ retireLocal: false, env: ENV });
    const before = await readMultimediaAuthorizationStatus({ env: ENV });
    assert.equal(before.status, 'prepared_inactive');

    const active = createJob();
    const result = await runMultimediaRuntimeDiagnostic({ env: { ...ENV, VERCEL: '1' } });
    assert.equal(result.providerRequests, 0);
    assert.equal(result.authorizationMutations, false);
    assert.equal(fs.existsSync(active.directory), true);
    removeJob(active.directory);

    const after = await readMultimediaAuthorizationStatus({ env: ENV });
    assert.equal(after.status, 'prepared_inactive');
    assert.equal(after.remainingQuota, 1);

    if (result.binaries.ffmpegAvailable) {
      assert.equal(result.ok, true);
      assert.equal(result.code, 'multimedia_runtime_ok');
      assert.equal(result.cleanup.removed, true);
      assert.equal(result.cleanup.directoryGone, true);
      assert.equal(result.steps.frames.ok, true);
      assert.equal(result.steps.audio.ok, true);
      assert.equal(result.steps.tmpdir.kind, 'diag');
    } else {
      assert.equal(result.ok, false);
      assert.equal(result.failedStage, 'binaries');
    }
  });
});
