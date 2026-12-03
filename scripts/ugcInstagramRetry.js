'use strict';

/**
 * One approved Instagram retry. Does not load the application environment,
 * does not call YouTube, and does not start a second run for either operation.
 */
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
require('../config/mongooseSafety');
const { verifyRequiredIndexes } = require('../services/ugc/validation/indexes');
const { createValidationTransport } = require('../services/ugc/validation/transport');
const { createInstagramAdapter } = require('../services/ugc/providers/instagram/adapter');
const { createExecutionEngine } = require('../services/ugc/execution/engine');
const { recordCombinedExposure } = require('../services/ugc/execution/budget');
const { reconcileResolvedIdentity } = require('../services/ugc/identity/reconcile');
const {
  PHASE_1F2,
  issuePhase1F2Authorization,
  closeRetryAuthorization,
} = require('../services/ugc/execution/retryAuthorization');
const UgcCreatorAccount = require('../models/UgcCreatorAccount');
const UgcProviderExecution = require('../models/UgcProviderExecution');

const URI = 'mongodb://127.0.0.1:27018/ugc_validation';
const PREVIOUS_ID = '44314487500';
const SESSION_MS = 180000;

function pickApifyToken() {
  const text = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
  const match = text.match(/^APIFY_API_TOKEN=(.*)$/m);
  if (!match) return '';
  let value = match[1].trim();
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
  return value;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function apifyGet(token, apiPath) {
  const response = await fetch(`https://api.apify.com/v2${apiPath}`, {
    headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
  });
  const body = await response.json();
  return { status: response.status, data: body && body.data ? body.data : null };
}

async function financialPreflight(token) {
  const [user, limits, active] = await Promise.all([
    apifyGet(token, '/users/me'),
    apifyGet(token, '/users/me/limits'),
    apifyGet(token, '/acts/instagram-data-api~instagram-scraper/runs?status=RUNNING&limit=10'),
  ]);
  const plan = user.data && user.data.plan ? user.data.plan : {};
  const current = limits.data && limits.data.current ? limits.data.current : {};
  const credits = Number(plan.monthlyUsageCreditsUsd);
  const cap = Number(plan.maxMonthlyUsageUsd);
  const used = Number(current.monthlyUsageUsd);
  const remaining = Number((cap - used).toFixed(6));
  const activeItems = active.data && active.data.items ? active.data.items : [];
  const ok = user.status === 200
    && limits.status === 200
    && active.status === 200
    && plan.id === 'FREE'
    && user.data.isPaying === false
    && plan.monthlyBasePriceUsd === 0
    && cap === credits
    && remaining >= 1
    && activeItems.length === 0;
  return {
    ok,
    planId: plan.id || null,
    isPaying: user.data ? user.data.isPaying : null,
    monthlyBasePriceUsd: plan.monthlyBasePriceUsd == null ? null : plan.monthlyBasePriceUsd,
    credits: Number.isFinite(credits) ? credits : null,
    cap: Number.isFinite(cap) ? cap : null,
    used: Number.isFinite(used) ? used : null,
    remaining: Number.isFinite(remaining) ? remaining : null,
    activeRuns: activeItems.length,
  };
}

function publicField(source, name) {
  if (!source || source[name] == null) return { field: name, received: null, availability: 'not_collected' };
  const raw = source[name];
  if (typeof raw === 'boolean') return { field: name, received: raw, availability: 'present' };
  const value = raw && Object.prototype.hasOwnProperty.call(raw, 'value') ? raw.value : null;
  if (typeof value === 'string' && /^https?:/i.test(value)) return { field: name, received: null, availability: 'omitted_url' };
  const received = typeof value === 'string' ? value.slice(0, 240) : value;
  return { field: name, received, availability: raw && raw.availability ? raw.availability : 'missing' };
}

async function waitForTerminal(engine, executionId) {
  const started = Date.now();
  while (Date.now() - started < SESSION_MS) {
    const current = await engine.readExecution(executionId);
    if (current && ['succeeded', 'failed', 'timed_out', 'ambiguous_submission', 'cancelled'].includes(current.status)) {
      return current;
    }
    await engine.pollDue({ workerId: 'ugc-instagram-retry' });
    await sleep(1000);
  }
  return engine.readExecution(executionId);
}

async function main() {
  const token = pickApifyToken();
  if (!token) throw new Error('credential_missing');
  const finance = await financialPreflight(token);
  if (!finance.ok) {
    process.stdout.write(`${JSON.stringify({ ok: false, stage: 'preflight', finance, externalRuns: 0 })}\n`);
    process.exit(2);
  }
  const requests = [];
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url);
    requests.push({
      method: init && init.method,
      path: parsed.pathname,
      contentType: init && init.headers ? init.headers['Content-Type'] || null : null,
      hasAuthorization: Boolean(init && init.headers && init.headers.Authorization),
    });
    if (parsed.pathname.includes('/youtube/')) throw new Error('youtube_not_authorized');
    return fetch(url, init);
  };
  await mongoose.connect(URI, { autoIndex: false, serverSelectionTimeoutMS: 5000 });
  try {
    if (mongoose.connection.host !== '127.0.0.1' || mongoose.connection.db.databaseName !== 'ugc_validation') {
      throw new Error('database_mismatch');
    }
    const indexes = await verifyRequiredIndexes(mongoose.connection.db);
    if (!indexes.ok) {
      process.stdout.write(`${JSON.stringify({ ok: false, stage: 'indexes', indexes, externalRuns: 0 })}\n`);
      process.exit(2);
    }
    const originals = await UgcProviderExecution.find({
      _id: { $in: [PHASE_1F2.profileExecutionId, PHASE_1F2.contentExecutionId] },
    }).lean();
    const profileOriginal = originals.find((row) => String(row._id) === PHASE_1F2.profileExecutionId);
    if (!profileOriginal) throw new Error('original_missing');
    const issued = await issuePhase1F2Authorization(profileOriginal.accountId);
    if (!issued.ok) {
      process.stdout.write(`${JSON.stringify({ ok: false, stage: 'authorization', code: issued.code, externalRuns: 0 })}\n`);
      process.exit(2);
    }
    const ceiling = await recordCombinedExposure({
      dayKey: '2026-11-30',
      provider: 'instagram-data-api/instagram-scraper',
      priorLimitUsd: 0.5,
      combinedLimitUsd: 1,
      unsettledExecutionIds: [
        new mongoose.Types.ObjectId(PHASE_1F2.profileExecutionId),
        new mongoose.Types.ObjectId(PHASE_1F2.contentExecutionId),
      ],
    });
    if (!ceiling.ok) {
      process.stdout.write(`${JSON.stringify({ ok: false, stage: 'ceiling', code: ceiling.code, externalRuns: 0 })}\n`);
      process.exit(2);
    }
    const transport = createValidationTransport({
      authorization: { ok: true, live: true },
      env: { APIFY_API_TOKEN: token, YOUTUBE_API_KEY: 'not-sent' },
      fetchImpl,
    });
    const engine = createExecutionEngine({
      dailyLimitUsd: 1,
      dailyQuotaUnits: 3,
      instagram: createInstagramAdapter({ request: transport.instagramRequest }),
      redactSecrets: [token],
      pollIntervalMs: 3000,
    });
    const account = await UgcCreatorAccount.findById(profileOriginal.accountId).lean();
    const profileCreated = await engine.createExecution({
      creatorId: account.creatorId,
      accountId: account._id,
      operation: 'instagram_profile',
      idempotencyKey: PHASE_1F2.profileIdempotencyKey,
      maxApprovedUsd: 0.1,
      actorId: account.createdBy,
      retryAuthorizationKey: PHASE_1F2.authorizationKey,
    });
    if (!profileCreated.ok) throw Object.assign(new Error(profileCreated.code || 'profile_create_failed'), profileCreated);
    const profileReserved = await engine.reserveOnly(profileCreated.execution._id);
    if (!profileReserved.ok) throw Object.assign(new Error(profileReserved.code || 'profile_reserve_failed'), profileReserved);
    const profileSubmitted = await engine.submitExecution(profileCreated.execution._id, 'ugc-instagram-retry');
    if (!profileSubmitted.ok) throw Object.assign(new Error(profileSubmitted.code || 'profile_submit_failed'), profileSubmitted);
    const profile = await waitForTerminal(engine, profileCreated.execution._id);
    const profileId = profile.result && profile.result.profile && profile.result.profile.platformAccountId
      ? profile.result.profile.platformAccountId.value
      : null;
    const profileChargeKnown = profile.chargeState === 'known' && typeof profile.actualUsd === 'number' && profile.actualUsd <= 0.1;
    const profileReady = profile.status === 'succeeded' && profileId === PREVIOUS_ID && profileChargeKnown;
    let identity = { outcome: 'not_run' };
    if (profile.status === 'succeeded' && profileId && profileId !== PREVIOUS_ID) {
      identity = { outcome: 'withheld', reason: 'received_id_differs_from_previous_observation', received: profileId };
      await closeRetryAuthorization('identity_mismatch');
    } else if (!profileReady) {
      await closeRetryAuthorization('profile_not_accepted');
    } else {
      const reconciled = await reconcileResolvedIdentity({
        creatorId: account.creatorId,
        accountId: account._id,
        expectedCanonicalUrl: profile.request.profileUrl,
        resolved: { platform: 'instagram', platformAccountId: profileId },
      });
      identity = { outcome: reconciled.ok ? 'reconciled' : reconciled.code };
    }
    let content = null;
    if (profileReady && identity.outcome === 'reconciled') {
      const contentCreated = await engine.createExecution({
        creatorId: account.creatorId,
        accountId: account._id,
        operation: 'instagram_content',
        idempotencyKey: PHASE_1F2.contentIdempotencyKey,
        resultsLimit: 5,
        maxApprovedUsd: 0.4,
        trackedAccountId: profileId,
        actorId: account.createdBy,
        retryAuthorizationKey: PHASE_1F2.authorizationKey,
      });
      if (!contentCreated.ok) {
        content = { ok: false, code: contentCreated.code };
      } else {
        const contentReserved = await engine.reserveOnly(contentCreated.execution._id);
        if (!contentReserved.ok) content = { ok: false, code: contentReserved.code };
        else {
          const contentSubmitted = await engine.submitExecution(contentCreated.execution._id, 'ugc-instagram-retry');
          if (!contentSubmitted.ok) content = { ok: false, code: contentSubmitted.code };
          else content = await waitForTerminal(engine, contentCreated.execution._id);
        }
      }
    }
    const after = await financialPreflight(token);
    const budget = await engine.readBudget('instagram-data-api/instagram-scraper');
    const profileFields = ['platformAccountId', 'handle', 'displayName', 'followerCount', 'followingCount', 'contentCount']
      .map((name) => publicField(profile.result && profile.result.profile, name));
    const items = content && content.result && Array.isArray(content.result.content) ? content.result.content : [];
    const contentFields = items.map((item) => ['platformContentId', 'contentType', 'caption', 'publishedAt', 'likeCount', 'commentCount', 'viewCount', 'playCount', 'collaboratorOwned']
      .map((name) => publicField(item, name)));
    const ids = items.map((item) => item.platformContentId && item.platformContentId.value).filter(Boolean);
    process.stdout.write(`${JSON.stringify({
      ok: profileReady && content && content.status === 'succeeded',
      financeBefore: finance,
      financeAfter: { remaining: after.remaining, used: after.used, planId: after.planId, isPaying: after.isPaying },
      requests,
      profile: {
        id: String(profile._id),
        status: profile.status,
        providerRunId: profile.providerRunId,
        estimatedUsd: profile.estimatedUsd,
        reservedUsd: profile.reservedUsd,
        actualUsd: profile.actualUsd,
        chargeState: profile.chargeState,
        error: profile.error,
        fields: profileFields,
        identity,
      },
      content: content && content._id ? {
        id: String(content._id),
        status: content.status,
        providerRunId: content.providerRunId,
        estimatedUsd: content.estimatedUsd,
        reservedUsd: content.reservedUsd,
        actualUsd: content.actualUsd,
        chargeState: content.chargeState,
        error: content.error,
        items: contentFields,
        duplicateIds: ids.filter((id, index) => ids.indexOf(id) !== index),
      } : content,
      budget: budget ? {
        dayKey: budget.dayKey,
        limitUsd: budget.limitUsd,
        reservedUsd: budget.reservedUsd,
        settledUsd: budget.settledUsd,
        unsettled: (budget.unsettledExecutionIds || []).map(String),
        spendingRestricted: budget.spendingRestricted,
      } : null,
    }, null, 2)}\n`);
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`${err && err.code ? err.code : 'instagram_retry_failed'}\n`);
    process.exit(2);
  });
}
