'use strict';

const fs = require('fs');
const path = require('path');

const POLICY_VERSION = 'youtube-developer-policies-2026-11-06';
const DERIVED_POLICY_VERSION = 'youtube-derived-metrics-2026-09-14';
const PROJECT_ID = 'guidexpert-ugc';
const API_CLIENT = 'GuideXpert UGC Analytics';
// The recorded live-validation lock. A test (or an operator) may point this at another file.
const LOCK_FILE_DEFAULT = path.join(__dirname, '../../../.ugc-validation/youtube-operational-sync-6b1.json');
const lockPath = () => process.env.UGC_YOUTUBE_LOCK_FILE || LOCK_FILE_DEFAULT;
const APPROVED_USE_CASES = new Set([
  'custom_channel_scores_and_ratios',
  'content_categorization',
  'creator_comparisons',
  'historical_statistics',
  'brand_suitability_planning',
]);

function approvalDate(value) {
  if (typeof value !== 'string') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function resolveCapabilities({ approval } = {}) {
  const base = {
    policyVersion: POLICY_VERSION,
    derivedPolicyVersion: DERIVED_POLICY_VERSION,
    projectId: PROJECT_ID,
    apiClient: API_CLIENT,
    accessModel: 'non_authorized_public_data',
    standardPublicData: true,
    derivedAnalytics: false,
    extendedRetention: false,
    approvedUseCases: [],
    approvalEvidence: null,
    approvalDate: null,
    reason: 'approval_not_recorded',
  };
  if (!approval || typeof approval !== 'object' || Array.isArray(approval)) return base;
  if (approval.source === 'environment_flag' || approval.source === 'browser' || approval.evidenceRef === 'environment_flag') {
    return { ...base, reason: 'approval_source_rejected' };
  }
  const approvedOn = approvalDate(approval.approvedOn);
  const useCases = Array.isArray(approval.useCases) ? approval.useCases.filter((item) => APPROVED_USE_CASES.has(item)) : [];
  const valid = approval.policyVersion === DERIVED_POLICY_VERSION
    && approval.projectId === PROJECT_ID
    && approval.apiClient === API_CLIENT
    && approval.derivedAnalytics === true
    && approvedOn
    && typeof approval.evidenceRef === 'string'
    && approval.evidenceRef.trim() !== ''
    && Array.isArray(approval.useCases)
    && useCases.length === approval.useCases.length
    && useCases.length > 0;
  if (!valid) return { ...base, reason: 'approval_evidence_incomplete' };
  return {
    ...base,
    derivedAnalytics: true,
    extendedRetention: approval.extendedRetention === true,
    approvedUseCases: useCases,
    approvalEvidence: approval.evidenceRef,
    approvalDate: approvedOn,
    reason: 'recorded_approval',
  };
}

async function readRecordedYouTubeApproval(now = new Date(), session = null) {
  const Settings = require('../../../models/UgcAutomationSettings');
  const settings = await Settings.findOne({ key: 'global' }).select('+youtubeApproval').session(session).lean();
  const approval = settings?.youtubeApproval;
  const rejected = resolveCapabilities();
  if (approval?.source !== 'youtube_written_approval' || approval.revokedAt) return rejected;
  const resolved = resolveCapabilities({ approval });
  if (!resolved.derivedAnalytics || new Date(resolved.approvalDate) > now) return rejected;
  if (approval.expiresAt && !(new Date(approval.expiresAt) > now)) return rejected;
  return resolved;
}

async function readYouTubeGenreCapabilities(env = process.env, now = new Date()) {
  const disabled = { classification: false, performance: false };
  if (env.UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED !== 'true'
    || require('../../../config/deploymentRuntime').hostedSideEffectsBlocked(env)) return disabled;
  const resolved = await readRecordedYouTubeApproval(now);
  const classification = resolved.approvedUseCases.includes('content_categorization');
  return { classification, performance: classification && resolved.approvedUseCases.includes('custom_channel_scores_and_ratios') };
}

function rejectClientCapabilityChange() {
  return {
    ok: false,
    code: 'capability_change_refused',
    message: 'A browser request cannot change YouTube policy capabilities.',
  };
}

function readExecutionLock() {
  try {
    const lock = JSON.parse(fs.readFileSync(lockPath(), 'utf8'));
    return {
      status: lock && lock.status ? lock.status : null,
      attemptId: lock && lock.attemptId ? lock.attemptId : null,
    };
  } catch {
    return { status: null, attemptId: null };
  }
}

// The same settings that let scheduled YouTube collection run (execution/live.js and the dispatcher).
function youtubeCollectionEnabled(env) {
  return env.UGC_YOUTUBE_PUBLIC_COLLECTION_ENABLED === 'true' && env.UGC_YOUTUBE_PROJECT_QUOTA_VERIFIED === 'true'
    && env.UGC_DISPATCHER_ENABLED === 'true' && Boolean(String(env.YOUTUBE_API_KEY || '').trim())
    && !require('../../../config/deploymentRuntime').hostedSideEffectsBlocked(env);
}

function publicPolicy(capabilities = resolveCapabilities({}), env = process.env) {
  const lock = readExecutionLock();
  const verified = lock.status === 'completed' && lock.attemptId === 'phase-6b1-youtube-one-channel-latest-5';
  return {
    apiConnectivity: verified ? 'verified' : 'not_recorded',
    liveIngestion: 'pending',
    rawMetrics: 'subject_to_standard_retention',
    derivedAnalytics: capabilities.derivedAnalytics ? 'approved' : 'approval_pending',
    extendedRetention: capabilities.extendedRetention ? 'approved' : 'approval_pending',
    liveSynchronization: youtubeCollectionEnabled(env) ? 'enabled' : 'disabled',
    expiredData: 'suppressed',
    executionLock: lock.status,
    ingestionPerformed: false,
    remainingQuota: 'unverified',
  };
}

module.exports = {
  API_CLIENT,
  APPROVED_USE_CASES,
  DERIVED_POLICY_VERSION,
  POLICY_VERSION,
  PROJECT_ID,
  publicPolicy,
  readExecutionLock,
  rejectClientCapabilityChange,
  resolveCapabilities,
  readYouTubeGenreCapabilities,
  readRecordedYouTubeApproval,
};
