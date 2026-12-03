'use strict';

const { sanitizeError } = require('../execution/sanitize');
const { PLAN } = require('./plan');

const PROFILE_FIELDS = [
  'platformAccountId',
  'handle',
  'displayName',
  'followerCount',
  'followingCount',
  'contentCount',
];

const CONTENT_FIELDS = [
  'platformContentId',
  'contentType',
  'likeCount',
  'commentCount',
  'viewCount',
  'playCount',
  'publishedAt',
  'collaboratorOwned',
];

const CHANNEL_FIELDS = [
  'platformAccountId',
  'displayName',
  'subscriberCount',
  'subscriberCountHidden',
  'contentCount',
  'totalViews',
];

const VIDEO_FIELDS = [
  'platformContentId',
  'contentType',
  'likeCount',
  'commentCount',
  'viewCount',
  'publishedAt',
  'durationSeconds',
];

function omitUrl(value) {
  return typeof value === 'string' && /^https?:/i.test(value);
}

function readField(source, name) {
  if (!source || source[name] == null) return { field: name, received: null, availability: 'not_collected' };
  const raw = source[name];
  if (typeof raw === 'boolean') return { field: name, received: raw, availability: 'present' };
  const value = raw && Object.prototype.hasOwnProperty.call(raw, 'value') ? raw.value : null;
  const availability = raw && raw.availability ? raw.availability : 'missing';
  if (omitUrl(value)) return { field: name, received: null, availability: 'omitted_url' };
  return { field: name, received: value, availability };
}

function fieldsFor(execution) {
  if (execution.operation === 'instagram_profile') return { record: execution.result && execution.result.profile, names: PROFILE_FIELDS };
  if (execution.operation === 'instagram_content') return { record: null, names: CONTENT_FIELDS, list: execution.result && execution.result.content };
  if (execution.operation === 'youtube_metadata') {
    return {
      record: execution.result && execution.result.profile,
      names: CHANNEL_FIELDS,
      list: execution.result && execution.result.content,
      listNames: VIDEO_FIELDS,
    };
  }
  return { record: null, names: [] };
}

function durationMs(execution) {
  if (!execution.startedAt || !execution.completedAt) return null;
  return new Date(execution.completedAt).getTime() - new Date(execution.startedAt).getTime();
}

function buildExecutionReport(execution, identity, secrets) {
  const selected = fieldsFor(execution);
  const fields = selected.names.map((name) => readField(selected.record, name));
  const items = Array.isArray(selected.list)
    ? selected.list.map((item) => (selected.listNames || selected.names).map((name) => readField(item, name)))
    : [];
  const missing = fields.filter((field) => field.availability === 'missing' || field.availability === 'not_collected').map((field) => field.field);
  const receivedId = selected.record && selected.record.platformAccountId && selected.record.platformAccountId.value;
  return {
    provider: execution.provider,
    operation: execution.operation,
    executionId: String(execution._id),
    providerRunId: execution.providerRunId || null,
    status: execution.status,
    responseAvailable: Boolean(execution.result),
    fields,
    contentFields: items,
    missingFields: missing,
    error: execution.error && execution.error.code
      ? sanitizeError(execution.error, secrets)
      : null,
    durationMs: durationMs(execution),
    estimatedUsd: execution.estimatedUsd,
    reservedUsd: execution.reservedUsd,
    actualUsd: execution.actualUsd,
    chargeState: execution.chargeState,
    quotaUnits: execution.consumedQuotaUnits,
    quotaProject: execution.quotaProject,
    normalization: execution.result ? 'normalized' : 'not_collected',
    identity: identity || { outcome: 'not_run' },
    expectedPlatformAccountId: execution.platform === 'youtube' ? PLAN.youtubeChannelId : PLAN.previouslyObservedInstagramId,
    receivedPlatformAccountId: typeof receivedId === 'string' ? receivedId : null,
  };
}

module.exports = { buildExecutionReport };
