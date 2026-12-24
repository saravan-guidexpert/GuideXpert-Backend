'use strict';

const { PRIMARY_ACTOR, FALLBACK_ACTOR } = require('../../../../feasibility/instagram/normalize');
const { presentInstagramItem } = require('../../normalizers/instagram');
const { providerError } = require('../shared/errors');
const { assertLiveProviderAllowed } = require('../shared/execution');

const START_USD = 0.0005;
const PROFILE_EVENT_USD = 0.000693;
const POST_EVENT_USD = 0.000308;
const MAX_CONTENT_ITEMS = 5;
// The provider stops a run itself after this long, so no run can outlive the job that tracks it.
const RUN_TIMEOUT_SECONDS = 3600;
// A historical collection is a separately governed mode. The five-item rule above still applies to every
// ordinary caller; only the historical mode may request a larger bounded batch.
const MAX_HISTORY_ITEMS = 100;
const OLDER_THAN_DATE = /^\d{4}-\d{2}-\d{2}$/;

function actorPathId(actorId) {
  return String(actorId).replace('/', '~');
}

function estimateInstagramUsd(mode, itemCount) {
  const count = mode === 'profile' ? 1 : itemCount;
  const event = mode === 'profile' ? PROFILE_EVENT_USD : POST_EVENT_USD;
  return Number((START_USD + event * count).toFixed(6));
}

function profileInput(profileUrl) {
  return {
    directUrls: [profileUrl],
    resultsType: 'details',
    resultsLimit: 1,
    includeContacts: false,
    includeNestedComments: false,
    includeRaw: false,
  };
}

function contentInput(profileUrl, resultsLimit) {
  return {
    directUrls: [profileUrl],
    resultsType: 'posts',
    resultsLimit,
    includeViews: false,
    includeContacts: false,
    includeNestedComments: false,
    includeRaw: false,
  };
}

/**
 * One bounded batch of a historical collection. `onlyPostsOlderThan` is the only documented checkpoint the
 * provider offers; it is a date, not an opaque cursor, so the caller overlaps by a day and de-duplicates.
 */
function historyInput(profileUrl, resultsLimit, olderThanDate) {
  const input = {
    directUrls: [profileUrl],
    resultsType: 'posts',
    resultsLimit,
    // The first batch keeps pinned posts so they are collected once. Later batches skip them: a pinned post
    // can be much older than the feed around it and must not move the date checkpoint.
    skipPinnedPosts: Boolean(olderThanDate),
    includeViews: false,
    includeContacts: false,
    includeNestedComments: false,
    includeRaw: false,
  };
  if (olderThanDate) input.onlyPostsOlderThan = olderThanDate;
  return input;
}

function readHistoryLimit(value) {
  if (!Number.isInteger(value) || value < 1 || value > MAX_HISTORY_ITEMS) {
    throw providerError('budget_restriction', `A historical batch must request between 1 and ${MAX_HISTORY_ITEMS} items.`, { retryable: false });
  }
  return value;
}

function readOlderThan(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !OLDER_THAN_DATE.test(value) || Number.isNaN(new Date(`${value}T00:00:00Z`).getTime())) {
    throw providerError('invalid_input', 'The historical checkpoint must be a calendar date.', { retryable: false });
  }
  return value;
}

// A cap is optional. Permanent automation sends none and relies on the item limit and the provider's own account
// limits. When a cap is given it must still be a sane number.
function readChargeCap(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 1) {
    throw providerError('budget_restriction', 'A bounded provider charge cap is required.', { retryable: false });
  }
  return value;
}

function readContentLimit(value) {
  if (!Number.isInteger(value) || value < 1 || value > MAX_CONTENT_ITEMS) {
    throw providerError('budget_restriction', 'Content retrieval must request between 1 and 5 items.', { retryable: false });
  }
  return value;
}

function mapRunStatus(status) {
  if (status === 'SUCCEEDED') return 'succeeded';
  if (status === 'FAILED') return 'failed';
  if (status === 'ABORTED') return 'aborted';
  if (status === 'TIMED-OUT' || status === 'TIMING-OUT') return 'timed_out';
  return 'pending';
}

function actualCharge(run) {
  const value = run && run.usageTotalUsd;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

function isTimeout(err) {
  return Boolean(err && (err.code === 'network_timeout' || err.code === 'timeout' || err.name === 'AbortError' || /timeout/i.test(err.message || '')));
}

function operationName(mode) {
  if (mode === 'profile') return 'instagram_profile';
  return mode === 'history' ? 'instagram_content_history' : 'instagram_content';
}

function rejectionError(response, mode) {
  const status = response && Number.isInteger(response.status) ? response.status : null;
  const bodyError = response && response.body && response.body.error;
  const providerErrorType = bodyError && typeof bodyError.type === 'string' ? bodyError.type : null;
  const rawMessage = bodyError && typeof bodyError.message === 'string' && bodyError.message.trim()
    ? bodyError.message
    : 'The provider did not accept the run.';
  const message = rawMessage
    .replace(/bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'bearer [redacted]')
    .replace(/(api[_-]?key|token|key)=([^&\s]+)/gi, '$1=[redacted]')
    .replace(/https?:\/\/\S+/gi, '[url]')
    .slice(0, 300);
  const type = String(providerErrorType || '').toLowerCase();
  let code = 'temporary_provider_failure';
  let retryable = false;
  if (status === 401 || type.includes('token') || type.includes('unauth')) code = 'invalid_api_key';
  else if (status === 403) code = 'authorization_failure';
  else if (type === 'invalid-input' || type.includes('schema')) code = 'invalid_input';
  else if (type === 'invalid-header' || type === 'invalid-request') code = 'invalid_request';
  else if (status === 402 || type.includes('plan') || type.includes('billing') || type.includes('payment')) code = 'plan_restriction';
  else if (type.includes('charge') || type.includes('budget') || type.includes('insufficient')) code = 'budget_restriction';
  else if (status === 429 || type.includes('rate')) {
    code = 'rate_limited';
    retryable = true;
  } else if (status >= 500) {
    code = 'temporary_provider_failure';
    retryable = true;
  }
  return providerError(code, message, {
    retryable,
    retryAfterMs: response && response.retryAfterMs,
    httpStatus: status,
    providerErrorType,
    requestId: response && response.requestId,
    operation: operationName(mode),
    submission: 'rejected',
  });
}

function createInstagramAdapter({ request, actorId = PRIMARY_ACTOR } = {}) {
  if (actorId === FALLBACK_ACTOR) {
    throw providerError('fallback_disabled', 'The Instagram fallback provider is disabled.', { retryable: false });
  }
  if (actorId !== PRIMARY_ACTOR) {
    throw providerError('invalid_configuration', 'The Instagram provider is not the approved primary Actor.', { retryable: false });
  }
  if (typeof request !== 'function') {
    throw providerError('invalid_configuration', 'An Instagram transport is required.', { retryable: false });
  }

  async function submitRun({ profileUrl, mode, maxTotalChargeUsd, resultsLimit, executionId, olderThanDate }) {
    let limit;
    if (mode === 'profile') limit = 1;
    else if (mode === 'history') limit = readHistoryLimit(resultsLimit);
    else limit = readContentLimit(resultsLimit);
    const cap = readChargeCap(maxTotalChargeUsd);
    let input;
    if (mode === 'profile') input = profileInput(profileUrl);
    else if (mode === 'history') input = historyInput(profileUrl, limit, readOlderThan(olderThanDate));
    else input = contentInput(profileUrl, limit);
    const headers = executionId ? { 'user-agent': `GuideXpertUGC/${executionId}` } : undefined;
    let response;
    try {
      response = await request({
        method: 'POST',
        path: `/acts/${actorPathId(actorId)}/runs`,
        query: { maxItems: limit, ...(cap == null ? {} : { maxTotalChargeUsd: cap }), memory: 256, timeout: RUN_TIMEOUT_SECONDS },
        headers,
        body: input,
      });
    } catch (err) {
      const noResponse = !err || err.httpStatus == null;
      if (noResponse && (isTimeout(err) || (err && err.code === 'temporary_provider_failure'))) {
        return {
          outcome: 'ambiguous_submission',
          retryable: false,
          runId: null,
          estimatedUsd: estimateInstagramUsd(mode === 'history' ? 'content' : mode, limit),
          actualChargedUsd: null,
          submission: 'ambiguous',
        };
      }
      throw err;
    }
    if (!response || response.status >= 400) {
      throw rejectionError(response, mode);
    }
    const data = response.body && response.body.data;
    if (!data || typeof data.id !== 'string') {
      throw providerError('invalid_provider_response', 'The provider did not return a run id.', { retryable: false });
    }
    return {
      outcome: mapRunStatus(data.status),
      retryable: false,
      runId: data.id,
      datasetId: data.defaultDatasetId || null,
      estimatedUsd: estimateInstagramUsd(mode === 'history' ? 'content' : mode, limit),
      actualChargedUsd: actualCharge(data),
      input,
    };
  }

  function runRecord(data) {
    const input = data && (data.input || (data.options && data.options.input));
    const profileUrls = input && Array.isArray(input.directUrls)
      ? input.directUrls.filter((url) => typeof url === 'string')
      : [];
    const actor = data && (typeof data.actId === 'string' ? data.actId : data.actorId);
    const userAgent = data && data.meta && typeof data.meta.userAgent === 'string' ? data.meta.userAgent : null;
    return {
      outcome: mapRunStatus(data.status),
      runId: data.id,
      datasetId: data.defaultDatasetId || null,
      actualChargedUsd: actualCharge(data),
      retryable: false,
      actorId: typeof actor === 'string' ? actor : null,
      profileUrls,
      executionMarker: userAgent,
    };
  }

  async function readRun(runId) {
    const response = await request({ method: 'GET', path: `/actor-runs/${encodeURIComponent(runId)}` });
    if (!response || response.status >= 400 || !response.body || !response.body.data) {
      throw providerError('invalid_provider_response', 'The provider run could not be read.', { retryable: false });
    }
    return runRecord(response.body.data);
  }

  async function getRun(runId) {
    const record = await readRun(runId);
    return {
      outcome: record.outcome,
      runId: record.runId,
      datasetId: record.datasetId,
      actualChargedUsd: record.actualChargedUsd,
      retryable: false,
    };
  }

  async function inspectRun(runId) {
    return readRun(runId);
  }

  async function getDatasetItems(run) {
    if (!run || run.outcome !== 'succeeded' || !run.datasetId) {
      throw providerError('invalid_provider_response', 'Dataset items are available only after a succeeded run.', { retryable: false });
    }
    const response = await request({
      method: 'GET',
      path: `/datasets/${encodeURIComponent(run.datasetId)}/items`,
    });
    if (!response || response.status >= 400 || !Array.isArray(response.body)) {
      throw providerError('invalid_provider_response', 'The provider dataset could not be read.', { retryable: false });
    }
    return response.body;
  }

  async function resolveAccount(profileUrl, options) {
    const submitted = await submitRun({ profileUrl, mode: 'profile', ...options });
    if (submitted.outcome !== 'succeeded') return { operation: 'resolveAccount', ...submitted, profile: null };
    const items = await getDatasetItems(submitted);
    const presented = await presentInstagramItem(items[0], actorId, new Date().toISOString(), {
      actorId,
      runId: submitted.runId,
    });
    if (!presented.ok || !presented.profile) {
      throw providerError('invalid_provider_response', 'The provider profile could not be normalized.', { retryable: false });
    }
    return { operation: 'resolveAccount', ...submitted, profile: presented.profile };
  }

  async function fetchContentPage(profileUrl, options) {
    const submitted = await submitRun({ profileUrl, mode: 'content', ...options });
    if (submitted.outcome !== 'succeeded') {
      return { operation: 'fetchContentPage', ...submitted, content: [], pagination: { nextPageToken: null } };
    }
    const items = await getDatasetItems(submitted);
    const content = [];
    for (const item of items) {
      const presented = await presentInstagramItem(item, actorId, new Date().toISOString(), {
        actorId,
        runId: submitted.runId,
      });
      if (presented.ok && presented.content) {
        const ownerId = presented.content.platformAccountId.value;
        presented.content.collaboratorOwned = Boolean(options.trackedAccountId) && ownerId != null && ownerId !== options.trackedAccountId;
        content.push(presented.content);
      }
    }
    return {
      operation: 'fetchContentPage',
      ...submitted,
      content,
      pagination: { nextPageToken: null, returned: content.length },
    };
  }

  return {
    provider: PRIMARY_ACTOR,
    submitRun,
    getRun,
    inspectRun,
    getDatasetItems,
    resolveAccount,
    fetchProfile: resolveAccount,
    fetchContentPage,
  };
}

function createLiveInstagramAdapter(env = process.env, options = {}) {
  assertLiveProviderAllowed(env);
  if (!env.APIFY_API_TOKEN || !env.UGC_INSTAGRAM_PRIMARY_ACTOR) {
    throw providerError('invalid_configuration', 'Instagram provider configuration is incomplete.', { retryable: false });
  }
  if (env.UGC_INSTAGRAM_PRIMARY_ACTOR === FALLBACK_ACTOR) {
    throw providerError('fallback_disabled', 'The Instagram fallback provider is disabled.', { retryable: false });
  }
  if (env.UGC_PROVIDER_FALLBACK_ENABLED === 'true') {
    throw providerError('fallback_disabled', 'Provider fallback must stay disabled.', { retryable: false });
  }
  const { createProductionInstagramTransport } = require('./productionTransport');
  const transport = createProductionInstagramTransport(env, fetch, options.requestTimeoutMs);
  return createInstagramAdapter({
    request: transport.instagramRequest.bind(transport),
    actorId: env.UGC_INSTAGRAM_PRIMARY_ACTOR,
  });
}

module.exports = {
  PRIMARY_ACTOR,
  FALLBACK_ACTOR,
  estimateInstagramUsd,
  profileInput,
  contentInput,
  historyInput,
  START_USD,
  POST_EVENT_USD,
  MAX_CONTENT_ITEMS,
  MAX_HISTORY_ITEMS,
  createInstagramAdapter,
  createLiveInstagramAdapter,
};
