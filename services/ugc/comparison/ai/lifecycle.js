'use strict';

const { randomUUID } = require('crypto');
const mongoose = require('mongoose');
const UgcAiComparisonAttempt = require('../../../../models/UgcAiComparisonAttempt');
const UgcAiComparison = require('../../../../models/UgcAiComparison');
const UgcContent = require('../../../../models/UgcContent');
const { publicPermalink } = require('../../permalink');
const { compareSubjects } = require('../compare');
const { assembleComparisonEvidence } = require('./evidence');
const { buildComparisonFingerprint, sortedSubjects } = require('./fingerprint');
const { admitAiComparison, LEDGER_PROVIDER } = require('./budget');
const { validateComparisonOutput } = require('./validate');
const {
  compareWithOpenAI,
  getProviderCallCount,
  comparisonModel,
  MODEL_ID,
} = require('./provider');
const { PROMPT_VERSION } = require('./prompt');
const { SCHEMA_VERSION } = require('./schema');
const { OBJECTIVES, normalizeRequirements } = require('./request');

const DEFAULT_LEASE_MS = 45 * 1000;

function failure(code, message, extra) {
  return { ok: false, code, message, ...extra };
}

function publicComparison(doc) {
  if (!doc) return null;
  return {
    id: String(doc._id),
    adminId: doc.adminId ? String(doc.adminId) : null,
    subjects: doc.subjects,
    scope: doc.scope,
    objective: doc.objective,
    requirements: doc.requirements,
    period: doc.period,
    dataSnapshot: doc.dataSnapshot,
    evidenceFingerprint: doc.evidenceFingerprint,
    result: doc.result,
    provider: doc.provider,
    model: doc.model,
    promptVersion: doc.promptVersion,
    schemaVersion: doc.schemaVersion,
    generatedAt: doc.generatedAt,
    tokenUsage: doc.tokenUsage,
    usageDerivedCostUsd: doc.usageDerivedCostUsd,
    status: doc.status,
    requestId: doc.requestId,
    providerResponseId: doc.providerResponseId,
    financialSettlementStatus: doc.financialSettlementStatus,
    ledgerProvider: doc.ledgerProvider || LEDGER_PROVIDER,
    potentiallyOutdated: doc.potentiallyOutdated === true,
    currentEvidenceFingerprint: doc.currentEvidenceFingerprint || null,
    parentComparisonId: doc.parentComparisonId ? String(doc.parentComparisonId) : null,
    attemptId: doc.attemptId ? String(doc.attemptId) : null,
  };
}

function postIdsFromResult(result) {
  const ids = new Set();
  const collect = (refs) => {
    if (!Array.isArray(refs)) return;
    for (const row of refs.slice(0, 40)) {
      const id = row && typeof row.id === 'string' ? row.id : null;
      if (id && id.startsWith('post:')) ids.add(id.slice(5));
    }
  };
  if (result && typeof result === 'object') {
    collect(result.evidenceReferences);
    for (const analysis of Array.isArray(result.individualAnalyses) ? result.individualAnalyses.slice(0, 5) : []) {
      collect(analysis && analysis.evidenceReferences);
    }
  }
  return [...ids].filter((id) => mongoose.Types.ObjectId.isValid(id)).slice(0, 40);
}

/**
 * Original-content links for the posts a stored comparison cites. This is a
 * read of already stored content. It never calls a provider or a model, and
 * the model never sees these links (evidence.js removes them from its input).
 */
async function supportingContentFor(doc) {
  const ids = postIdsFromResult(doc && doc.result);
  if (!ids.length) return [];
  const rows = await UgcContent.find({ _id: { $in: ids } }).select('platform platformContentId contentType contentTypeAvailability permalink').lean();
  return rows.map((row) => ({
    contentId: String(row._id),
    platform: row.platform,
    format: row.contentTypeAvailability === 'present' && row.contentType ? row.contentType : 'unknown',
    permalink: publicPermalink(row.permalink, row),
  }));
}

async function presentComparison(doc) {
  const base = publicComparison(doc);
  if (!base) return base;
  return { ...base, supportingContent: await supportingContentFor(doc) };
}

function filtersFromInput(input) {
  return {
    ownership: input.ownership,
    timezone: input.timezone,
    platform: input.platform,
    format: input.format,
    publishedFrom: input.publishedFrom,
    publishedTo: input.publishedTo,
    observedAt: input.observedAt,
  };
}

async function buildEvidenceContext(input) {
  const report = await compareSubjects({
    subjects: input.subjects,
    ...filtersFromInput(input),
    allowedCreatorIds: input.allowedCreatorIds,
    authorizeCreators: input.authorizeCreators,
    operational: input.operational !== false,
    now: input.now ? () => input.now : undefined,
  });
  if (!report.ok) return report;
  let requirements = null;
  if (input.requirements != null) {
    requirements = input.requirementsNormalized
      ? input.requirements
      : normalizeRequirements(input.requirements);
  }
  const assembled = assembleComparisonEvidence({
    comparisonReport: report,
    objective: input.objective,
    requirements,
    subjects: input.subjects,
  });
  const fingerprint = buildComparisonFingerprint({
    subjects: input.subjects,
    scope: input.scope || 'operational',
    objective: input.objective,
    requirements,
    period: assembled.package.period,
    metricsDigest: assembled.metricsDigest,
    evidenceDigest: assembled.evidenceDigest,
  });
  return {
    ok: true,
    report,
    assembled,
    fingerprint,
    requirements,
  };
}

async function findCached(fingerprint, objective) {
  return UgcAiComparison.findOne({
    evidenceFingerprint: fingerprint,
    objective,
    status: { $in: ['completed', 'insufficient_evidence'] },
  }).sort({ generatedAt: -1 }).lean();
}

async function claimOrCreateAttempt(input, fingerprint, requirements) {
  const refreshSuffix = input.forceRefresh && input.parentComparisonId
    ? `:refresh:${String(input.parentComparisonId)}`
    : '';
  const key = `comparison:${fingerprint}${refreshSuffix}`;
  const subjects = sortedSubjects(input.subjects);
  const existing = await UgcAiComparisonAttempt.findOne({ idempotencyKey: key }).lean();
  if (existing) {
    if (existing.comparisonId && ['completed', 'insufficient_evidence'].includes(existing.status)) {
      const comparison = await UgcAiComparison.findById(existing.comparisonId).lean();
      if (comparison) return { ok: true, cached: true, attempt: existing, comparison };
    }
    if (['invalid_response', 'provider_failed', 'budget_blocked'].includes(existing.status)) {
      return failure(existing.status, existing.error && existing.error.message
        ? existing.error.message
        : 'A previous equivalent comparison attempt already finished without a reusable report.', {
        attempt: existing,
        providerCalls: 0,
      });
    }
    if (existing.ambiguous === true || (existing.submissionStarted === true && existing.status === 'submission_unknown')) {
      return failure('submission_unknown', 'A previous equivalent comparison submission is ambiguous and will not be retried.', {
        attempt: existing,
        providerCalls: 0,
      });
    }
  }

  try {
    await UgcAiComparisonAttempt.create({
      idempotencyKey: key,
      evidenceFingerprint: fingerprint,
      promptVersion: PROMPT_VERSION,
      schemaVersion: SCHEMA_VERSION,
      modelId: comparisonModel(),
      subjects,
      scope: input.scope || 'operational',
      objective: input.objective,
      requirements,
      status: 'pending',
      ambiguous: false,
      submissionStarted: false,
      adminId: input.adminId || null,
      parentComparisonId: input.parentComparisonId || null,
      ledgerProvider: LEDGER_PROVIDER,
      financialSettlementStatus: 'none',
    });
  } catch (err) {
    if (!(err && err.code === 11000)) throw err;
  }

  const now = input.now || new Date();
  const token = randomUUID();
  const claimed = await UgcAiComparisonAttempt.findOneAndUpdate(
    {
      idempotencyKey: key,
      status: { $in: ['pending', 'budget_blocked', 'provider_unavailable'] },
      ambiguous: { $ne: true },
      submissionStarted: { $ne: true },
      $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $lte: now } }],
    },
    {
      $set: {
        status: 'processing',
        leaseToken: token,
        leaseOwner: input.owner || 'comparison-worker',
        leaseExpiresAt: new Date(now.getTime() + (input.leaseMs || DEFAULT_LEASE_MS)),
      },
    },
    { new: true }
  ).lean();

  if (claimed) return { ok: true, cached: false, attempt: claimed };

  const raced = await UgcAiComparisonAttempt.findOne({ idempotencyKey: key }).lean();
  if (raced && raced.comparisonId) {
    const comparison = await UgcAiComparison.findById(raced.comparisonId).lean();
    if (comparison) return { ok: true, cached: true, attempt: raced, comparison };
  }
  if (raced && raced.status === 'processing' && raced.leaseExpiresAt && new Date(raced.leaseExpiresAt) > now) {
    // Wait briefly for the winning claim to persist its report so concurrent
    // equivalent requests share one provider call instead of failing open.
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      const current = await UgcAiComparisonAttempt.findOne({ idempotencyKey: key }).lean();
      if (current && current.comparisonId) {
        const comparison = await UgcAiComparison.findById(current.comparisonId).lean();
        if (comparison) return { ok: true, cached: true, attempt: current, comparison };
      }
      if (!current || current.status !== 'processing') break;
    }
    return failure('in_progress', 'An equivalent comparison request is already processing.', { attempt: raced });
  }
  return failure('claim_failed', 'The comparison execution could not be claimed.', { attempt: raced });
}

async function finishAttempt(attempt, patch) {
  return UgcAiComparisonAttempt.findOneAndUpdate(
    { _id: attempt._id, leaseToken: attempt.leaseToken, status: 'processing' },
    {
      $set: {
        ...patch,
        leaseToken: null,
        leaseExpiresAt: null,
        leaseOwner: null,
      },
    },
    { new: true }
  ).lean();
}

async function markOlderOutdated(subjects, fingerprint, keepId) {
  const keys = sortedSubjects(subjects).map((row) => `${row.type}:${row.id}`).sort();
  const rows = await UgcAiComparison.find({
    _id: { $ne: keepId },
    status: { $in: ['completed', 'insufficient_evidence'] },
  }).select('_id subjects evidenceFingerprint').lean();
  const outdatedIds = rows.filter((row) => {
    const rowKeys = sortedSubjects(row.subjects).map((item) => `${item.type}:${item.id}`).sort();
    if (rowKeys.join('|') !== keys.join('|')) return false;
    return row.evidenceFingerprint !== fingerprint;
  }).map((row) => row._id);
  if (!outdatedIds.length) return;
  await UgcAiComparison.updateMany(
    { _id: { $in: outdatedIds } },
    { $set: { potentiallyOutdated: true, currentEvidenceFingerprint: fingerprint } }
  );
}

async function runAiComparison(input = {}) {
  const startedCalls = getProviderCallCount();
  if (!OBJECTIVES.includes(input.objective)) {
    return failure('invalid_objective', 'A supported comparison objective is required.');
  }
  if (!Array.isArray(input.subjects) || input.subjects.length < 2 || input.subjects.length > 5) {
    return failure('subject_count', 'Select two to five influencers for an AI comparison.');
  }

  const context = await buildEvidenceContext(input);
  if (!context.ok) return context;

  if (!input.forceRefresh) {
    const cached = await findCached(context.fingerprint, input.objective);
    if (cached) {
      return {
        ok: true,
        cached: true,
        reusedExistingReport: true,
        mayIncurAiExpenditure: false,
        comparison: await presentComparison(cached),
        providerCalls: getProviderCallCount() - startedCalls,
      };
    }
  }

  const admission = admitAiComparison({ blocked: input.budgetBlocked === true });
  const provider = input.provider || 'openai';
  const mockAllowed = provider === 'mock';
  if (!mockAllowed && admission.admitted !== true) {
    return {
      ok: false,
      code: 'comparison_unavailable',
      message: admission.message,
      admission,
      providerCalls: 0,
      mayIncurAiExpenditure: false,
    };
  }

  const claimed = await claimOrCreateAttempt(input, context.fingerprint, context.requirements);
  if (!claimed.ok) return { ...claimed, providerCalls: getProviderCallCount() - startedCalls };
  if (claimed.cached) {
    return {
      ok: true,
      cached: true,
      reusedExistingReport: true,
      mayIncurAiExpenditure: false,
      comparison: await presentComparison(claimed.comparison),
      attempt: claimed.attempt,
      providerCalls: getProviderCallCount() - startedCalls,
    };
  }

  const attempt = claimed.attempt;
  const marked = await UgcAiComparisonAttempt.findOneAndUpdate(
    {
      _id: attempt._id,
      leaseToken: attempt.leaseToken,
      status: 'processing',
      submissionStarted: { $ne: true },
    },
    { $set: { submissionStarted: true, requestId: randomUUID() } },
    { new: true }
  ).lean();
  if (!marked) {
    const current = await UgcAiComparisonAttempt.findById(attempt._id).lean();
    if (current && current.comparisonId) {
      return {
        ok: true,
        cached: true,
        reusedExistingReport: true,
        mayIncurAiExpenditure: false,
        comparison: await presentComparison(await UgcAiComparison.findById(current.comparisonId).lean()),
        attempt: current,
        providerCalls: getProviderCallCount() - startedCalls,
      };
    }
    return failure('duplicate_submission', 'A concurrent comparison submission already started.', {
      providerCalls: getProviderCallCount() - startedCalls,
    });
  }

  let providerResult;
  try {
    providerResult = await compareWithOpenAI(context.assembled, {
      provider,
      mockResponse: input.mockResponse,
      allowLive: input.allowLive === true || (!mockAllowed && admission.admitted === true && input.operational === true),
      admission: mockAllowed ? { admitted: true } : admission,
      env: input.env,
    });
  } catch (err) {
    const code = err && err.code ? err.code : 'provider_failed';
    const ambiguous = err && err.submission === 'ambiguous';
    await finishAttempt(marked, {
      status: ambiguous || code === 'timeout' || code === 'submission_unknown' ? 'submission_unknown' : (code === 'live_comparison_disabled' || code === 'budget_blocked' ? 'budget_blocked' : 'provider_failed'),
      ambiguous: Boolean(ambiguous || code === 'timeout' || code === 'submission_unknown'),
      error: {
        code,
        message: String(err && err.message || 'Provider failure').slice(0, 300),
        retryable: false,
        submission: ambiguous ? 'ambiguous' : null,
      },
      financialSettlementStatus: ambiguous ? 'unknown_expenditure' : 'none',
    });
    return failure(code, err.message || 'Provider failure', {
      providerCalls: getProviderCallCount() - startedCalls,
      retryable: false,
      // A submitted request whose outcome is unknown may have been charged, so it is reported as such.
      mayIncurAiExpenditure: Boolean(ambiguous || code === 'timeout' || code === 'submission_unknown'),
    });
  }

  const validated = validateComparisonOutput(providerResult.parsed, {
    subjectKeys: context.assembled.subjectKeys,
    evidenceIds: context.assembled.evidenceIds,
  });
  if (!validated.ok) {
    await finishAttempt(marked, {
      status: 'invalid_response',
      error: {
        code: validated.code,
        message: validated.message,
        retryable: false,
        submission: null,
      },
      usage: providerResult.usage,
      providerResponseId: providerResult.body && providerResult.body.id ? String(providerResult.body.id) : null,
      financialSettlementStatus: 'settled_usage',
    });
    return failure(validated.code, validated.message, {
      providerCalls: getProviderCallCount() - startedCalls,
      // The provider answered, so usage was charged even though the report was rejected.
      mayIncurAiExpenditure: provider !== 'mock',
    });
  }

  const now = input.now || new Date();
  const comparison = await UgcAiComparison.create({
    adminId: input.adminId || null,
    subjects: sortedSubjects(input.subjects),
    scope: input.scope || 'operational',
    objective: input.objective,
    requirements: context.requirements,
    period: context.assembled.package.period,
    dataSnapshot: {
      comparedAt: context.report.comparedAt,
      subjectKeys: context.assembled.subjectKeys,
      warnings: context.assembled.package.warnings,
      genresAvailability: context.report.genres && context.report.genres.availability,
    },
    evidenceFingerprint: context.fingerprint,
    result: validated.output,
    provider: provider === 'mock' ? 'mock' : 'openai',
    model: comparisonModel(input.env),
    promptVersion: PROMPT_VERSION,
    schemaVersion: SCHEMA_VERSION,
    generatedAt: now,
    tokenUsage: {
      inputTokens: providerResult.usage.inputTokens,
      cachedInputTokens: providerResult.usage.cachedInputTokens,
      cacheWrite30mTokens: providerResult.usage.cacheWrite30mTokens,
      cacheWrite12hTokens: providerResult.usage.cacheWrite12hTokens,
      outputTokens: providerResult.usage.outputTokens,
    },
    usageDerivedCostUsd: providerResult.usage.usageDerivedCostUsd,
    status: validated.output.status === 'insufficient_evidence' ? 'insufficient_evidence' : 'completed',
    requestId: marked.requestId,
    providerResponseId: providerResult.body && providerResult.body.id ? String(providerResult.body.id) : null,
    financialSettlementStatus: 'settled_usage',
    ledgerProvider: LEDGER_PROVIDER,
    potentiallyOutdated: false,
    currentEvidenceFingerprint: context.fingerprint,
    parentComparisonId: input.parentComparisonId || null,
    attemptId: marked._id,
  });

  await finishAttempt(marked, {
    status: comparison.status === 'insufficient_evidence' ? 'insufficient_evidence' : 'completed',
    comparisonId: comparison._id,
    usage: providerResult.usage,
    providerResponseId: comparison.providerResponseId,
    financialSettlementStatus: 'settled_usage',
  });
  await markOlderOutdated(input.subjects, context.fingerprint, comparison._id);

  return {
    ok: true,
    cached: false,
    reusedExistingReport: false,
    mayIncurAiExpenditure: provider !== 'mock',
    comparison: await presentComparison(comparison.toObject()),
    attempt: await UgcAiComparisonAttempt.findById(marked._id).lean(),
    providerCalls: getProviderCallCount() - startedCalls,
    admission,
  };
}

async function getComparisonHistory(input = {}) {
  const limit = Math.min(Math.max(Number(input.limit) || 20, 1), 50);
  const query = {};
  if (input.adminId && mongoose.Types.ObjectId.isValid(input.adminId)) {
    query.adminId = input.adminId;
  }
  const rows = await UgcAiComparison.find(query)
    .sort({ generatedAt: -1 })
    .limit(limit)
    .lean();
  return {
    ok: true,
    providerCalls: 0,
    comparisons: rows.map((row) => ({
      id: String(row._id),
      subjects: row.subjects,
      objective: row.objective,
      generatedAt: row.generatedAt,
      dataSnapshotDate: row.dataSnapshot && row.dataSnapshot.comparedAt ? row.dataSnapshot.comparedAt : null,
      status: row.status,
      potentiallyOutdated: row.potentiallyOutdated === true,
      adminId: row.adminId ? String(row.adminId) : null,
      evidenceFingerprint: row.evidenceFingerprint,
      parentComparisonId: row.parentComparisonId ? String(row.parentComparisonId) : null,
      executiveSummary: row.result && row.result.executiveSummary ? row.result.executiveSummary : null,
    })),
  };
}

async function getComparisonById(id, input = {}) {
  if (!mongoose.Types.ObjectId.isValid(id)) return failure('not_found', 'Comparison report not found.');
  const comparison = await UgcAiComparison.findById(id).lean();
  if (!comparison) return failure('not_found', 'Comparison report not found.');

  let potentiallyOutdated = comparison.potentiallyOutdated === true;
  let currentEvidenceFingerprint = comparison.currentEvidenceFingerprint || null;
  if (input.recheckEvidence === true) {
    const context = await buildEvidenceContext({
      subjects: comparison.subjects,
      objective: comparison.objective,
      requirements: comparison.requirements,
      requirementsNormalized: true,
      ownership: comparison.period && undefined,
      publishedFrom: comparison.period && comparison.period.publishedFrom,
      publishedTo: comparison.period && comparison.period.publishedTo,
      observedAt: comparison.period && comparison.period.observedAt,
      allowedCreatorIds: input.allowedCreatorIds,
      authorizeCreators: input.authorizeCreators,
    authorizeCreators: input.authorizeCreators,
      operational: true,
      now: input.now,
    });
    if (context.ok) {
      currentEvidenceFingerprint = context.fingerprint;
      if (context.fingerprint !== comparison.evidenceFingerprint) {
        potentiallyOutdated = true;
        await UgcAiComparison.updateOne(
          { _id: comparison._id },
          { $set: { potentiallyOutdated: true, currentEvidenceFingerprint: context.fingerprint } }
        );
      }
    }
  }

  return {
    ok: true,
    providerCalls: 0,
    comparison: await presentComparison({
      ...comparison,
      potentiallyOutdated,
      currentEvidenceFingerprint,
    }),
  };
}

async function refreshComparison(id, input = {}) {
  if (!mongoose.Types.ObjectId.isValid(id)) return failure('not_found', 'Comparison report not found.');
  const prior = await UgcAiComparison.findById(id).lean();
  if (!prior) return failure('not_found', 'Comparison report not found.');
  return runAiComparison({
    ...input,
    subjects: prior.subjects,
    objective: prior.objective,
    requirements: prior.requirements,
    requirementsNormalized: true,
    publishedFrom: prior.period && prior.period.publishedFrom,
    publishedTo: prior.period && prior.period.publishedTo,
    observedAt: prior.period && prior.period.observedAt,
    forceRefresh: true,
    parentComparisonId: prior._id,
  });
}

module.exports = {
  runAiComparison,
  getComparisonHistory,
  getComparisonById,
  refreshComparison,
  buildEvidenceContext,
  publicComparison,
  supportingContentFor,
  MODEL_ID,
};
