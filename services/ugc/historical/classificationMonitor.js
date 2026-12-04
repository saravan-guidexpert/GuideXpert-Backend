'use strict';

const UgcContentAssociation = require('../../../models/UgcContentAssociation');
const UgcContentClassification = require('../../../models/UgcContentClassification');
const UgcClassificationAttempt = require('../../../models/UgcClassificationAttempt');
const UgcRecurringClassificationPolicy = require('../../../models/UgcRecurringClassificationPolicy');

const QUEUED = new Set(['pending', 'awaiting_evidence']);
const FAILED = new Set(['failed', 'provider_failed', 'provider_unavailable', 'budget_blocked', 'submission_unknown']);
const POLICY_CODE = 'ugc-recurring-classification-1';
const ID_LIMIT = 2000;

/**
 * Distinct stored posts only. A later successful classification removes that post from the failed count.
 * Review-required and insufficient evidence are stored outcomes, not provider failures.
 */
function summarizeClassification({ eligible, classifications, attempts, authorizationStatus }) {
  const stored = new Map();
  for (const row of classifications || []) {
    stored.set(String(row.contentId), row);
  }
  let classified = 0;
  let reviewRequired = 0;
  let insufficientEvidence = 0;
  for (const row of stored.values()) {
    if (row.status === 'review_required' || row.reviewRequired === true) reviewRequired += 1;
    else if (row.status === 'insufficient_evidence') insufficientEvidence += 1;
    else if (row.status === 'classified') classified += 1;
  }
  let processing = 0;
  let queued = 0;
  let failed = 0;
  const seenAttempts = new Set();
  for (const attempt of attempts || []) {
    const id = String(attempt.contentId);
    if (stored.has(id) || seenAttempts.has(id)) continue;
    seenAttempts.add(id);
    if (attempt.status === 'processing') processing += 1;
    else if (QUEUED.has(attempt.status)) queued += 1;
    else if (FAILED.has(attempt.status)) failed += 1;
  }
  const unclassified = Math.max(0, Number(eligible || 0) - stored.size - processing - queued - failed);
  const processed = stored.size + failed;
  const population = Number(eligible || 0);
  const percent = authorizationStatus === 'authorized' && population > 0
    ? Math.round((processed / population) * 1000) / 10
    : null;
  return {
    available: true,
    authorizationStatus,
    eligible: population,
    classified,
    reviewRequired,
    insufficientEvidence,
    unclassified,
    processing,
    queued,
    failed,
    processed,
    percent,
    population: 'Distinct stored posts for this account. A post with a stored classification is not also counted as failed.',
  };
}

async function readClassificationMonitor(accountId) {
  const policy = await UgcRecurringClassificationPolicy.findOne({ code: POLICY_CODE }).select('status').lean();
  const authorizationStatus = policy && policy.status === 'active' ? 'authorized' : 'not_authorized';
  const links = await UgcContentAssociation.find({ accountId }).select('contentId').limit(ID_LIMIT).lean();
  const ids = links.map((row) => row.contentId);
  if (!ids.length) {
    return { ...summarizeClassification({ eligible: 0, classifications: [], attempts: [], authorizationStatus }), updatedAt: new Date().toISOString() };
  }
  const [classifications, attempts] = await Promise.all([
    UgcContentClassification.find({ contentId: { $in: ids }, active: true }).select('contentId status reviewRequired').lean(),
    UgcClassificationAttempt.find({ contentId: { $in: ids } }).select('contentId status').lean(),
  ]);
  return {
    ...summarizeClassification({ eligible: ids.length, classifications, attempts, authorizationStatus }),
    truncated: links.length >= ID_LIMIT,
    updatedAt: new Date().toISOString(),
  };
}

module.exports = { summarizeClassification, readClassificationMonitor };
