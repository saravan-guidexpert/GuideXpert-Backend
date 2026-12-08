'use strict';

const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcProviderExecution = require('../../../models/UgcProviderExecution');
const { ingestExecution } = require('../ingestion/orchestrator');
const { prepareVerification, applyVerifiedIdentity } = require('./verification');
const { issueInitialAuthorization, markBaselineRecorded } = require('./initialCollection');
const { currentAttemptKey } = require('../execution/attemptKeys');
const { failure } = require('./protection');

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'ambiguous_submission', 'timed_out']);

function presentField(field) {
  return field && field.availability === 'present' ? field.value : null;
}

function identityFromProfile(profile) {
  if (!profile) return null;
  const visibility = presentField(profile.accountVisibility);
  return {
    platformAccountId: presentField(profile.platformAccountId),
    username: presentField(profile.handle),
    displayName: presentField(profile.displayName) || '',
    biography: presentField(profile.biography) || '',
    followers: presentField(profile.followerCount),
    following: presentField(profile.followingCount),
    posts: profile.contentCount?.availability === 'zero' ? 0 : presentField(profile.contentCount),
    profileImageRef: presentField(profile.avatarUrl) || '',
    restricted: visibility === 'private',
    visibilityKnown: visibility === 'public' || visibility === 'private',
  };
}

async function runProfile(engine, account, actorId, baseKey) {
  if (!engine || engine.live === true || typeof engine.createExecution !== 'function' || typeof engine.submitExecution !== 'function') {
    return failure('execution_engine_unavailable', 'The durable execution engine is not available for this request.');
  }
  const attempt = await currentAttemptKey(baseKey);
  const created = await engine.createExecution({
    operation: 'instagram_profile',
    creatorId: account.creatorId,
    accountId: account._id,
    actorId,
    unrestricted: true,
    idempotencyKey: attempt.key,
    resultsLimit: null,
  });
  if (!created.ok) return { ...created, providerRequests: 0, submitted: false };
  const submitted = await engine.submitExecution(created.execution._id, 'onboarding');
  let execution = submitted && submitted.execution
    ? submitted.execution
    : await UgcProviderExecution.findById(created.execution._id).lean();
  const waitUntil = Date.now() + 90000;
  while (execution && !TERMINAL.has(execution.status) && Date.now() < waitUntil && typeof engine.pollDue === 'function') {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    await engine.pollDue({ workerId: 'onboarding', limit: 1 });
    execution = await UgcProviderExecution.findById(execution._id).lean();
  }
  if (!execution || !TERMINAL.has(execution.status)) {
    return {
      ok: false,
      code: submitted && submitted.code ? submitted.code : 'verification_pending',
      message: 'The verification run is still pending. It was not submitted again.',
      submitted: true,
      executionId: String(created.execution._id),
      providerRequests: 1,
    };
  }
  if (execution.status !== 'succeeded') {
    return {
      ok: false,
      code: execution.status,
      message: 'The provider run did not succeed. It was not resubmitted.',
      submitted: true,
      executionId: String(execution._id),
      providerRequests: 1,
    };
  }
  return { ok: true, execution, providerRequests: 1, submitted: true };
}

async function approveVerification(actorId, accountId, options = {}) {
  const issued = await prepareVerification(actorId, accountId, { persist: true, now: options.now });
  if (!issued.ok) return issued;
  const authorization = issued.authorization;
  const account = await UgcCreatorAccount.findById(accountId).lean();
  if (!options.engine) {
    return {
      ok: true,
      persisted: true,
      submitted: false,
      providerRequests: 0,
      authorization,
      stage: 'verification_authorized',
      message: 'Verification was accepted. Provider execution has not started.',
    };
  }
  await UgcCreatorAccount.updateOne({ _id: accountId, status: 'active', deletionStatus: null }, { $set: { onboardingStage: 'verifying', updatedBy: actorId } });
  const ran = await runProfile(options.engine, account, actorId, `${authorization.authorizationKey}:profile`);
  if (!ran.ok) {
    if (ran.code !== 'verification_pending') {
      await UgcCreatorAccount.updateOne({ _id: accountId, status: 'active', deletionStatus: null }, { $set: { onboardingStage: 'verification_failed', updatedBy: actorId } });
    }
    return { ...ran, persisted: true, authorization };
  }
  const identity = identityFromProfile(ran.execution.result && ran.execution.result.profile);
  const applied = await applyVerifiedIdentity(actorId, accountId, identity || {});
  if (!applied.ok) return { ...applied, persisted: true, submitted: true, providerRequests: ran.providerRequests, authorization };
  const ingested = await ingestExecution(ran.execution._id);
  if (!ingested.ok) return { ...ingested, persisted: true, submitted: true, providerRequests: ran.providerRequests, authorization };

  let autoFinalization = null;
  const freshAccount = await UgcCreatorAccount.findById(accountId).select('autoOnboarding onboardingStage').lean();
  if (freshAccount && freshAccount.autoOnboarding && freshAccount.autoOnboarding.enabled === true) {
    const { finalizeAutomaticOnboarding } = require('./finalize');
    autoFinalization = await finalizeAutomaticOnboarding(accountId, {
      actorId,
      env: options.env || process.env,
      now: options.now,
    });
  }

  return {
    ok: true,
    persisted: true,
    submitted: true,
    providerRequests: ran.providerRequests,
    authorization,
    platformAccountId: applied.platformAccountId,
    handle: applied.handle,
    stage: autoFinalization && autoFinalization.finalizationStatus === 'completed' ? 'initial_collection_pending' : 'verified',
    ...(autoFinalization ? { autoFinalization, historicalCollection: autoFinalization.collection || null } : {}),
  };
}

async function approveInitialCollection(actorId, accountId, options = {}) {
  const issued = await issueInitialAuthorization(actorId, accountId, { persist: true, now: options.now });
  if (!issued.ok) return { ...issued, submitted: false };
  if (!options.engine) {
    return {
      ok: true,
      persisted: true,
      submitted: false,
      providerRequests: 0,
      authorization: issued.authorization,
      stage: 'initial_collection_pending',
      message: 'The initial collection was accepted. Provider execution has not started.',
    };
  }
  const account = await UgcCreatorAccount.findById(accountId).lean();
  const profile = await runProfile(options.engine, account, actorId, `${issued.authorization.authorizationKey}:profile`);
  if (!profile.ok) return { ...profile, persisted: true, authorization: issued.authorization };
  const profileStored = await ingestExecution(profile.execution._id);
  if (!profileStored.ok) return { ...profileStored, persisted: true, submitted: true, providerRequests: profile.providerRequests, authorization: issued.authorization };
  const contentAttempt = await currentAttemptKey(`${issued.authorization.authorizationKey}:content`);
  const content = await options.engine.createExecution({
    operation: 'instagram_content',
    creatorId: account.creatorId,
    accountId: account._id,
    actorId,
    unrestricted: true,
    idempotencyKey: contentAttempt.key,
    resultsLimit: 5,
  });
  if (!content.ok) return { ...content, persisted: true, submitted: true, providerRequests: profile.providerRequests };
  const submitted = await options.engine.submitExecution(content.execution._id, 'onboarding');
  const execution = submitted && submitted.execution
    ? submitted.execution
    : await UgcProviderExecution.findById(content.execution._id).lean();
  if (!execution || execution.status !== 'succeeded') {
    return {
      ok: false,
      persisted: true,
      submitted: true,
      providerRequests: profile.providerRequests + 1,
      code: execution ? execution.status : 'verification_pending',
      message: 'The content run did not succeed. It was not resubmitted.',
    };
  }
  const ingested = await ingestExecution(execution._id);
  if (!ingested.ok) return { ...ingested, persisted: true, submitted: true, providerRequests: profile.providerRequests + 1 };
  const marked = await markBaselineRecorded(actorId, accountId);
  return {
    ok: marked.ok === true,
    persisted: true,
    submitted: true,
    providerRequests: profile.providerRequests + 1,
    authorization: issued.authorization,
    stage: marked.onboardingStage || 'active',
    baseline: true,
    message: 'The baseline observation was stored. Automatic collection follows the influencer setting.',
  };
}

module.exports = { approveVerification, approveInitialCollection, identityFromProfile };
