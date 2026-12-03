'use strict';

const {
  parseChannelUrl,
  documentedQuota,
  classifyApiError,
  PROVIDER,
} = require('../../../../feasibility/youtube/normalize');
const { presentChannel, presentVideos } = require('../../normalizers/youtube');
const { providerError } = require('../shared/errors');
const { assertLiveProviderAllowed } = require('../shared/execution');

const VIDEO_BATCH = 50;

function quotaFor(calls) {
  return documentedQuota(calls);
}

function classifyYouTube(response) {
  const reason = response && response.body && response.body.error && response.body.error.errors && response.body.error.errors[0]
    ? response.body.error.errors[0].reason
    : '';
  const classified = classifyApiError({
    status: response && response.status,
    reason,
    message: response && response.body && response.body.error && response.body.error.message,
  });
  const codeByClass = {
    invalid_api_key: 'invalid_api_key',
    api_not_enabled: 'authorization_failure',
    quota_exhausted: 'quota_exhausted',
    rate_limit: 'rate_limited',
    temporary_failure: 'temporary_provider_failure',
    not_found: 'account_not_found',
    unknown: 'invalid_provider_response',
  };
  return providerError(codeByClass[classified.code] || 'invalid_provider_response', 'The YouTube request was not accepted.', {
    retryable: false,
    retryAfterMs: response && response.retryAfterMs,
  });
}

function createYouTubeAdapter({ request } = {}) {
  if (typeof request !== 'function') {
    throw providerError('invalid_configuration', 'A YouTube transport is required.', { retryable: false });
  }

  async function call(path, params) {
    if (Object.prototype.hasOwnProperty.call(params, 'key')) {
      throw providerError('invalid_configuration', 'The YouTube key must not be sent as a query parameter.', { retryable: false });
    }
    const response = await request({ method: 'GET', path, query: params });
    if (!response || response.status >= 400) throw classifyYouTube(response);
    return response.body;
  }

  async function resolveAccount(profileUrl) {
    const parsed = parseChannelUrl(profileUrl);
    if (!parsed.ok) {
      return {
        operation: 'resolveAccount',
        outcome: 'unresolved',
        reason: parsed.reason,
        profile: null,
        quota: quotaFor([]),
      };
    }
    const body = await call('/youtube/v3/channels', {
      part: 'snippet,statistics,contentDetails',
      [parsed.filter]: parsed.value,
    });
    const raw = body && Array.isArray(body.items) ? body.items[0] : null;
    if (!raw) {
      return {
        operation: 'resolveAccount',
        outcome: 'not_found',
        profile: null,
        quota: quotaFor([{ endpoint: 'channels.list', count: 1 }]),
      };
    }
    return {
      operation: 'resolveAccount',
      outcome: 'succeeded',
      profile: presentChannel(raw, new Date().toISOString(), { endpoint: 'channels.list' }),
      quota: quotaFor([{ endpoint: 'channels.list', count: 1 }]),
    };
  }

  async function fetchContentPage({ uploadsPlaylistId, pageToken, maxResults = 5 }) {
    if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 50) {
      throw providerError('budget_restriction', 'A YouTube page must request between 1 and 50 videos.', { retryable: false });
    }
    const playlist = await call('/youtube/v3/playlistItems', {
      part: 'contentDetails',
      playlistId: uploadsPlaylistId,
      maxResults,
      ...(pageToken ? { pageToken } : {}),
    });
    const entries = Array.isArray(playlist.items) ? playlist.items : [];
    const ids = [];
    const missing = [];
    const seen = new Set();
    let playlistDuplicates = 0;
    for (const entry of entries) {
      const id = entry && entry.contentDetails && entry.contentDetails.videoId;
      if (typeof id !== 'string' || !id) {
        missing.push(entry && entry.id);
        continue;
      }
      if (seen.has(id)) playlistDuplicates += 1;
      else {
        seen.add(id);
        ids.push(id);
      }
    }
    const videos = [];
    const batches = Math.ceil(ids.length / VIDEO_BATCH) || 0;
    for (let index = 0; index < ids.length; index += VIDEO_BATCH) {
      const batch = ids.slice(index, index + VIDEO_BATCH);
      const listed = await call('/youtube/v3/videos', {
        part: 'snippet,contentDetails,statistics,status',
        id: batch.join(','),
        maxResults: VIDEO_BATCH,
      });
      const returned = new Set((listed.items || []).map((item) => item.id));
      for (const id of batch) {
        if (!returned.has(id)) missing.push(id);
      }
      videos.push(...(listed.items || []));
    }
    const presented = presentVideos(videos, new Date().toISOString(), { endpoint: 'videos.list' });
    return {
      operation: 'fetchContentPage',
      outcome: 'succeeded',
      content: presented.videos,
      missingVideoIds: missing.filter(Boolean),
      duplicateCount: presented.duplicateCount + playlistDuplicates,
      pagination: { nextPageToken: playlist.nextPageToken || null },
      quota: quotaFor([
        { endpoint: 'playlistItems.list', count: 1 },
        { endpoint: 'videos.list', count: batches },
      ]),
    };
  }

  return {
    provider: PROVIDER,
    resolveAccount,
    fetchProfile: resolveAccount,
    fetchContentPage,
  };
}

function createLiveYouTubeAdapter(env = process.env) {
  assertLiveProviderAllowed(env);
  if (!env.YOUTUBE_API_KEY) {
    throw providerError('invalid_configuration', 'YouTube provider configuration is incomplete.', { retryable: false });
  }
  throw providerError('provider_execution_disabled', 'Live YouTube execution is not wired in this phase.', { retryable: false });
}

module.exports = {
  createYouTubeAdapter,
  createLiveYouTubeAdapter,
};
