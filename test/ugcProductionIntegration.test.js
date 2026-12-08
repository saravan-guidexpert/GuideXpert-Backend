'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { productionExecutionActivation, executionActivation } = require('../services/ugc/operations/productionActivation');
const { localExecutionActivation } = require('../services/ugc/operations/localActivation');
const { admitAiComparison } = require('../services/ugc/comparison/ai/budget');
const { admitClassification } = require('../services/ugc/classification/budget');
const { admitMultimedia } = require('../services/ugc/media/cost');
const { createLiveInstagramAdapter } = require('../services/ugc/providers/instagram/adapter');
const { createLiveExecutionEngine } = require('../services/ugc/execution/live');
const { describeBinaries } = require('../services/ugc/media/binaries');

describe('UGC production integration gates', () => {
  test('production activation fails closed without handover and scoped db', () => {
    assert.equal(productionExecutionActivation({
      VERCEL: '1', VERCEL_ENV: 'production',
      UGC_ENABLED: 'true',
      UGC_PROVIDER_EXECUTION_ENABLED: 'true',
    }).code, 'local_watcher_handover_required');
    assert.equal(productionExecutionActivation({
      VERCEL: '1', VERCEL_ENV: 'production',
      UGC_ENABLED: 'true',
      UGC_PROVIDER_EXECUTION_ENABLED: 'true',
      UGC_WATCHER_HANDOVER: 'released',
    }).code, 'ugc_database_mismatch');
    assert.equal(productionExecutionActivation({
      VERCEL: '1', VERCEL_ENV: 'production',
      UGC_ENABLED: 'true',
      UGC_PROVIDER_EXECUTION_ENABLED: 'true',
      UGC_WATCHER_HANDOVER: 'released',
      UGC_SCOPED_VALIDATION_DB: 'true',
    }).ok, true);
  });

  test('executionActivation prefers local when configured, else production', () => {
    assert.equal(localExecutionActivation({ UGC_LOCAL_EXECUTION: 'local' }).ok, true);
    assert.equal(executionActivation({ UGC_LOCAL_EXECUTION: 'local' }).ok, true);
    assert.equal(executionActivation({
      VERCEL: '1', VERCEL_ENV: 'production',
      UGC_ENABLED: 'true',
      UGC_PROVIDER_EXECUTION_ENABLED: 'true',
      UGC_WATCHER_HANDOVER: 'released',
      UGC_SCOPED_VALIDATION_DB: 'true',
    }).mode, 'production');
  });

  test('financial admission opens only with explicit approvals and keys', () => {
    assert.equal(admitAiComparison({}, {}).admitted, false);
    assert.equal(admitAiComparison({}, {
      UGC_AI_COMPARISON_ENABLED: 'true',
      UGC_AI_COMPARISON_APPROVAL: 'owner-approved',
      UGC_OPENAI_API_KEY: 'sk-test',
    }).admitted, true);
    assert.equal(admitClassification({}, {}).admitted, false);
    assert.equal(admitClassification({}, {
      UGC_CLASSIFICATION_ENABLED: 'true',
      UGC_CLASSIFICATION_APPROVAL: 'owner-approved',
      UGC_OPENAI_API_KEY: 'sk-test',
    }).admitted, true);
    assert.equal(admitMultimedia({}, {}).admitted, false);
    assert.equal(admitMultimedia({}, {
      UGC_CLASSIFICATION_ENABLED: 'true',
      UGC_MEDIA_DOWNLOAD_ENABLED: 'true',
      UGC_MULTIMEDIA_APPROVAL: 'owner-approved',
      UGC_OPENAI_API_KEY: 'sk-test',
    }).admitted, true);
  });

  test('live Instagram adapter wires production transport without throwing for config alone', () => {
    assert.throws(() => createLiveInstagramAdapter({
      UGC_ENABLED: 'true',
      UGC_PROVIDER_EXECUTION_ENABLED: 'true',
      APIFY_API_TOKEN: 'token',
      UGC_INSTAGRAM_PRIMARY_ACTOR: 'apify/instagram-scraper',
    }), /fallback/i);
    const adapter = createLiveInstagramAdapter({
      UGC_ENABLED: 'true',
      UGC_PROVIDER_EXECUTION_ENABLED: 'true',
      APIFY_API_TOKEN: 'token',
      UGC_INSTAGRAM_PRIMARY_ACTOR: 'instagram-data-api/instagram-scraper',
    });
    assert.equal(typeof adapter.submitRun, 'function');
    const engine = createLiveExecutionEngine({
      UGC_ENABLED: 'true',
      UGC_PROVIDER_EXECUTION_ENABLED: 'true',
      APIFY_API_TOKEN: 'token',
      UGC_INSTAGRAM_PRIMARY_ACTOR: 'instagram-data-api/instagram-scraper',
    });
    assert.equal(engine.live, false);
    assert.equal(engine.production, true);
  });

  test('packaged ffmpeg binaries resolve on this host', () => {
    const bins = describeBinaries();
    assert.equal(bins.available, true);
    assert.ok(bins.ffmpeg);
    assert.ok(bins.ffprobe);
  });

  test('scoped ugc_validation allows classification writes when owner-approved', () => {
    const { classificationWritesBlocked } = require('../services/ugc/classification/writeGate');
    const { resetUgcConnectionCache } = require('../services/ugc/db/connection');
    resetUgcConnectionCache();
    assert.equal(classificationWritesBlocked({
      UGC_SCOPED_VALIDATION_DB: 'true',
      UGC_CLASSIFICATION_APPROVAL: 'owner-approved',
    }, {}), false);
    assert.equal(classificationWritesBlocked({
      UGC_SCOPED_VALIDATION_DB: 'false',
    }, {}), false);
  });

  test('onboarding engine factory opens under production activation', () => {
    const { createOnboardingEngine } = require('../services/ugc/onboarding/localEngine');
    const engine = createOnboardingEngine({
      VERCEL: '1', VERCEL_ENV: 'production',
      UGC_ENABLED: 'true',
      UGC_PROVIDER_EXECUTION_ENABLED: 'true',
      UGC_WATCHER_HANDOVER: 'released',
      UGC_SCOPED_VALIDATION_DB: 'true',
      APIFY_API_TOKEN: 'token',
      UGC_INSTAGRAM_PRIMARY_ACTOR: 'instagram-data-api/instagram-scraper',
      UGC_GEMINI_BATCH_ENABLED: 'false',
      UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED: 'false',
    });
    assert.ok(engine);
    assert.equal(engine.production, true);
    assert.equal(createOnboardingEngine({ VERCEL: '1', UGC_ENABLED: 'true' }), null);
  });

  test('explicit operator permissions still require a grant row', () => {
    const { decideOperation } = require('../services/ugc/operations/permissions');
    assert.equal(decideOperation({ isSuperAdmin: true, ugcGrants: [] }, 'verify_accounts').code, 'operational_permission_required');
    assert.equal(decideOperation({ isSuperAdmin: true, ugcGrants: ['verify_accounts'] }, 'verify_accounts').allowed, true);
  });
});
