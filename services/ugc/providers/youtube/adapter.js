'use strict';

const {
  parseChannelUrl,
  documentedQuota,
  classifyApiError,
  PROVIDER,
} = require('../../../../feasibility/youtube/normalize');
const { presentChannel, presentVideos } = require('../../normalizers/youtube');
const { providerError } = require('../shared/errors');
const { assertLiveProviderAllowed, createLiveTransport } = require('../shared/execution');

const VIDEO_BATCH = 50;

function quotaFor(calls) {
  return documentedQuota(calls);
}

function classifyYouTube(response) {
  const reason = response && response.body && response.body.error && response.body.error.errors && response.body.error.errors[0]
    ? response.body.error.errors[0].reason
    : '';
  if (['invalidPageToken', 'pageTokenInvalid'].includes(reason)) {
    return providerError('youtube_invalid_page_token', 'The YouTube uploads page token is no longer valid.', { retryable: false });
  }
  const classified = classifyApiError({
    status: response && response.status,
    // An invalid key arrives as reason "badRequest"; only the message names the key.
    reason: `${reason} ${response?.body?.error?.message || ''}`,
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

// The uploader's tags and YouTube's own topic links, kept as supplementary metadata. Neither is a genre.
function nativeMetadata(raw, retrievedAt) {
  const clean = (values) => [...new Set((Array.isArray(values) ? values : [])
    .filter((value) => typeof value === 'string').map((value) => value.trim().slice(0, 100)).filter(Boolean))].slice(0, 30);
  // A topic arrives as an encyclopedia link; its last segment is the topic name.
  const topics = (raw?.topicDetails?.topicCategories || []).map((link) => String(link).split('/').pop().replace(/_/g, ' '));
  return { tags: clean(raw?.snippet?.tags), topics: clean(topics), retrievedAt };
}

function createYouTubeAdapter({ request, resolveCategories = false } = {}) {
  if (typeof request !== 'function') {
    throw providerError('invalid_configuration', 'A YouTube transport is required.', { retryable: false });
  }

  async function call(path, params, signal) {
    if (Object.prototype.hasOwnProperty.call(params, 'key')) {
      throw providerError('invalid_configuration', 'The YouTube key must not be sent as a query parameter.', { retryable: false });
    }
    const response = await request({ method: 'GET', path, query: params, signal });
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
    const signal = AbortSignal.timeout(5000);
    const playlist = await call('/youtube/v3/playlistItems', {
      part: 'contentDetails',
      playlistId: uploadsPlaylistId,
      maxResults,
      ...(pageToken ? { pageToken } : {}),
    }, signal);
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
        part: 'snippet,contentDetails,statistics,status,topicDetails',
        id: batch.join(','),
        maxResults: VIDEO_BATCH,
      }, signal);
      const listedItems = Array.isArray(listed.items) ? listed.items : [];
      const accessible = resolveCategories ? listedItems.filter((item) => item.status?.privacyStatus === 'public'
        && !['deleted', 'failed', 'rejected'].includes(item.status?.uploadStatus)) : listedItems;
      const returned = new Set(accessible.map((item) => item.id));
      for (const id of batch) {
        if (!returned.has(id)) missing.push(id);
      }
      videos.push(...accessible);
    }
    const presented = presentVideos(videos, new Date().toISOString(), { endpoint: 'videos.list' });
    const idsToResolve = [...new Set(presented.videos.map((video) => video.categoryId?.value)
      .filter((id) => typeof id === 'string' && /^\d{1,10}$/.test(id)))];
    let categoryCalls = 0;
    let labels = new Map();
    if (resolveCategories && idsToResolve.length) {
      const catalog = await call('/youtube/v3/videoCategories', { part: 'snippet', id: idsToResolve.join(','), hl: 'en' }, signal);
      categoryCalls = 1;
      labels = new Map((catalog?.items || []).map((item) => [item.id, item.snippet?.title]));
    }
    if (resolveCategories) {
      const retrievedAt = new Date().toISOString();
      const rawById = new Map(videos.map((item) => [item.id, item]));
      for (const video of presented.videos) {
        video.nativeMetadata = nativeMetadata(rawById.get(video.platformContentId?.value), retrievedAt);
        const id = video.categoryId?.value || null;
        const title = labels.get(id);
        const label = typeof title === 'string' ? title.trim().slice(0, 120) || null : null;
        video.officialCategory = { id, label, source: 'youtube', retrievedAt, status: label ? 'available' : 'unavailable' };
      }
    }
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
        ...(categoryCalls ? [{ endpoint: 'videoCategories.list', count: categoryCalls }] : []),
      ]),
    };
  }

  async function fetchCategory(categoryId) {
    if (typeof categoryId !== 'string' || !/^\d{1,10}$/.test(categoryId)) {
      throw providerError('invalid_configuration', 'A valid YouTube category id is required.', { retryable: false });
    }
    const body = await call('/youtube/v3/videoCategories', { part: 'snippet', id: categoryId, hl: 'en' });
    const category = Array.isArray(body?.items) ? body.items.find((item) => item.id === categoryId) : null;
    const label = typeof category?.snippet?.title === 'string' ? category.snippet.title.trim() : '';
    return {
      id: categoryId,
      label: label || null,
      source: 'youtube',
      status: label ? 'available' : 'unavailable',
      retrievedAt: new Date().toISOString(),
      quota: { sharedUnits: 1 },
    };
  }

  return {
    provider: PROVIDER,
    resolveAccount,
    fetchProfile: resolveAccount,
    fetchContentPage,
    fetchCategory,
  };
}

function createLiveYouTubeAdapter(env = process.env) {
  assertLiveProviderAllowed(env);
  const key = String(env.YOUTUBE_API_KEY || '').trim();
  if (!key) {
    throw providerError('invalid_configuration', 'YouTube provider configuration is incomplete.', { retryable: false });
  }
  if (env.UGC_YOUTUBE_PUBLIC_COLLECTION_ENABLED !== 'true'
    || env.UGC_YOUTUBE_PROJECT_QUOTA_VERIFIED !== 'true'
    || env.VERCEL !== '1' || env.VERCEL_ENV !== 'production'
    || (env.VERCEL_TARGET_ENV && env.VERCEL_TARGET_ENV !== 'production')
    || (process.env.VERCEL && process.env.VERCEL_ENV !== 'production')) {
    throw providerError('provider_execution_disabled', 'YouTube public collection requires production activation.', { retryable: false });
  }
  const transport = createLiveTransport(env);
  return createYouTubeAdapter({
    resolveCategories: true,
    request({ path, query, signal }) {
      const url = new URL(path, 'https://www.googleapis.com');
      for (const [name, value] of Object.entries(query)) url.searchParams.set(name, String(value));
      return transport({ method: 'GET', url, signal: signal || AbortSignal.timeout(5000), headers: { 'X-Goog-Api-Key': key } });
    },
  });
}

module.exports = {
  createYouTubeAdapter,
  createLiveYouTubeAdapter,
};
