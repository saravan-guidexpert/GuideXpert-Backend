'use strict';

const PROVIDER = 'youtube-data-api-v3';
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

const DOCUMENTED_METHOD_COST = {
  'channels.list': { units: 1, bucket: 'shared' },
  'playlistItems.list': { units: 1, bucket: 'shared' },
  'videos.list': { units: 1, bucket: 'shared' },
  'videoCategories.list': { units: 1, bucket: 'shared' },
  'search.list': { units: 1, bucket: 'search' },
};

function hasOwn(obj, key) {
  return obj != null && Object.prototype.hasOwnProperty.call(obj, key);
}

function getPath(obj, path) {
  let current = obj;
  for (const part of path.split('.')) {
    if (current == null || !hasOwn(current, part)) return undefined;
    current = current[part];
  }
  return current;
}

function field(sourceMetric, value, extra) {
  return {
    value,
    availability: extra.availability,
    sourceMetric,
    derived: false,
    inferred: false,
    reason: extra.reason || null,
    ...(extra.sourceValue !== undefined ? { sourceValue: extra.sourceValue } : {}),
  };
}

function textField(raw, path) {
  const value = getPath(raw, path);
  if (value === undefined) return field(path, null, { availability: 'missing', reason: 'field_absent' });
  if (value === null) return field(path, null, { availability: 'null_from_provider', reason: 'provider_null' });
  return field(path, value, { availability: 'present' });
}

function countField(raw, path, options) {
  const value = getPath(raw, path);
  if (options && options.hidden) {
    return field(path, null, {
      availability: 'hidden',
      reason: 'hidden_subscriber_count',
      sourceValue: value === undefined ? null : value,
    });
  }
  if (value === undefined) return field(path, null, { availability: 'missing', reason: 'field_absent' });
  if (value === null) return field(path, null, { availability: 'null_from_provider', reason: 'provider_null' });
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      return field(path, null, { availability: 'invalid', reason: 'unsafe_number' });
    }
    return field(path, value, { availability: 'present' });
  }
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const asBig = BigInt(value);
    if (asBig > MAX_SAFE) {
      return field(path, value, { availability: 'present', reason: 'preserved_as_string' });
    }
    return field(path, Number(value), { availability: 'present' });
  }
  return field(path, null, { availability: 'invalid', reason: 'invalid_count' });
}

function timestampField(raw, path) {
  const value = getPath(raw, path);
  if (value === undefined) return field(path, null, { availability: 'missing', reason: 'field_absent' });
  if (value === null) return field(path, null, { availability: 'null_from_provider', reason: 'provider_null' });
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return field(path, null, { availability: 'invalid', reason: 'invalid_timestamp' });
  }
  return field(path, date.toISOString(), { availability: 'present' });
}

function parseIsoDuration(value) {
  if (typeof value !== 'string') return null;
  const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value);
  if (!match || value === 'P' || value === 'PT') return null;
  if (!match[1] && !match[2] && !match[3] && !match[4]) return null;
  const days = Number(match[1] || 0);
  const hours = Number(match[2] || 0);
  const minutes = Number(match[3] || 0);
  const seconds = Number(match[4] || 0);
  return ((days * 24 + hours) * 60 + minutes) * 60 + seconds;
}

function durationField(raw) {
  const path = 'contentDetails.duration';
  const value = getPath(raw, path);
  if (value === undefined) return field(path, null, { availability: 'missing', reason: 'field_absent' });
  if (value === null) return field(path, null, { availability: 'null_from_provider', reason: 'provider_null' });
  const seconds = parseIsoDuration(value);
  if (seconds === null) return field(path, null, { availability: 'invalid', reason: 'invalid_duration' });
  return field(path, seconds, { availability: 'present' });
}

function thumbnailField(raw, path) {
  const thumbs = getPath(raw, path);
  if (thumbs === undefined) return field(path, null, { availability: 'missing', reason: 'field_absent' });
  if (thumbs == null || typeof thumbs !== 'object') {
    return field(path, null, { availability: 'null_from_provider', reason: 'provider_null' });
  }
  const order = ['maxres', 'standard', 'high', 'medium', 'default'];
  for (const name of order) {
    const url = thumbs[name] && thumbs[name].url;
    if (url) return field(`${path}.${name}.url`, url, { availability: 'present' });
  }
  return field(path, null, { availability: 'missing', reason: 'field_absent' });
}

function shortsField() {
  return {
    value: null,
    availability: 'unsupported',
    sourceMetric: null,
    derived: false,
    inferred: false,
    reason: 'no_official_shorts_field',
  };
}

function normalizeChannel(raw, collectedAt) {
  const hidden = getPath(raw, 'statistics.hiddenSubscriberCount') === true;
  const id = textField(raw, 'id');
  return {
    recordType: 'channel',
    provider: PROVIDER,
    collectedAt,
    sourceId: id,
    title: textField(raw, 'snippet.title'),
    handle: textField(raw, 'snippet.customUrl'),
    description: textField(raw, 'snippet.description'),
    thumbnailUrl: thumbnailField(raw, 'snippet.thumbnails'),
    publishedAt: timestampField(raw, 'snippet.publishedAt'),
    country: textField(raw, 'snippet.country'),
    subscriberCount: countField(raw, 'statistics.subscriberCount', { hidden }),
    hiddenSubscriberCount: textField(raw, 'statistics.hiddenSubscriberCount'),
    viewCount: countField(raw, 'statistics.viewCount'),
    videoCount: countField(raw, 'statistics.videoCount'),
    uploadsPlaylistId: textField(raw, 'contentDetails.relatedPlaylists.uploads'),
    sourceUrl: id.value
      ? field('id', `https://www.youtube.com/channel/${id.value}`, { availability: 'present' })
      : field('id', null, { availability: 'missing', reason: 'field_absent' }),
  };
}

function normalizeVideo(raw, collectedAt) {
  const privacy = getPath(raw, 'status.privacyStatus');
  const uploadStatus = getPath(raw, 'status.uploadStatus');
  const unavailable = privacy === 'private' || uploadStatus === 'deleted' || uploadStatus === 'failed' || uploadStatus === 'rejected';
  const id = textField(raw, 'id');
  const stats = (path) => {
    if (unavailable && getPath(raw, path) === undefined) {
      return field(path, null, { availability: 'unavailable', reason: privacy === 'private' ? 'private_video' : 'unavailable_video' });
    }
    return countField(raw, path);
  };
  return {
    recordType: 'video',
    provider: PROVIDER,
    collectedAt,
    sourceId: id,
    channelId: textField(raw, 'snippet.channelId'),
    title: textField(raw, 'snippet.title'),
    description: textField(raw, 'snippet.description'),
    publishedAt: timestampField(raw, 'snippet.publishedAt'),
    thumbnailUrl: thumbnailField(raw, 'snippet.thumbnails'),
    durationSeconds: durationField(raw),
    categoryId: textField(raw, 'snippet.categoryId'),
    tags: (() => {
      const value = getPath(raw, 'snippet.tags');
      if (value === undefined) return field('snippet.tags', null, { availability: 'missing', reason: 'field_absent' });
      if (value === null) return field('snippet.tags', null, { availability: 'null_from_provider', reason: 'provider_null' });
      return field('snippet.tags', value, { availability: 'present' });
    })(),
    viewCount: stats('statistics.viewCount'),
    likeCount: stats('statistics.likeCount'),
    commentCount: stats('statistics.commentCount'),
    liveBroadcastContent: textField(raw, 'snippet.liveBroadcastContent'),
    privacyStatus: textField(raw, 'status.privacyStatus'),
    uploadStatus: textField(raw, 'status.uploadStatus'),
    shorts: shortsField(),
    sourceUrl: id.value
      ? field('id', `https://www.youtube.com/watch?v=${id.value}`, { availability: 'present' })
      : field('id', null, { availability: 'missing', reason: 'field_absent' }),
  };
}

function parseChannelUrl(input) {
  if (typeof input !== 'string' || !input.trim()) {
    return { ok: false, reason: 'invalid_channel_url' };
  }
  let url;
  try {
    url = new URL(input);
  } catch {
    return { ok: false, reason: 'invalid_channel_url' };
  }
  const host = url.hostname.replace(/^www\./, '').toLowerCase();
  if (host !== 'youtube.com' && host !== 'm.youtube.com') {
    return { ok: false, reason: 'invalid_channel_url' };
  }
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts[0] === 'channel' && parts[1] && /^UC[\w-]{20,}$/.test(parts[1])) {
    return { ok: true, filter: 'id', value: parts[1] };
  }
  if (parts[0] && parts[0].startsWith('@') && parts[0].length > 1) {
    return { ok: true, filter: 'forHandle', value: parts[0] };
  }
  if (parts[0] === 'user' && parts[1]) {
    return { ok: true, filter: 'forUsername', value: parts[1] };
  }
  return { ok: false, reason: 'unsupported_channel_url' };
}

function dedupeVideos(records) {
  const unique = [];
  const duplicates = [];
  const seen = new Set();
  for (const record of records) {
    const id = record.sourceId && record.sourceId.value;
    if (!id) {
      unique.push(record);
      continue;
    }
    if (seen.has(id)) duplicates.push(record);
    else {
      seen.add(id);
      unique.push(record);
    }
  }
  return { unique, duplicates };
}

function classifyApiError(error) {
  const status = Number(error && (error.status || error.code));
  const reason = String((error && (error.reason || error.message)) || '').toLowerCase();
  if (reason.includes('keyinvalid') || reason.includes('api key not valid')) {
    return { code: 'invalid_api_key', retry: false };
  }
  if (reason.includes('accessnotconfigured') || reason.includes('has not been used') || reason.includes('api_not_enabled')) {
    return { code: 'api_not_enabled', retry: false };
  }
  if (reason.includes('quotaexceeded') || reason.includes('dailylimitexceeded')) {
    return { code: 'quota_exhausted', retry: false };
  }
  if (reason.includes('ratelimit') || status === 429) {
    return { code: 'rate_limit', retry: false };
  }
  if (status === 500 || status === 503 || reason.includes('backenderror') || reason.includes('internalerror')) {
    return { code: 'temporary_failure', retry: false };
  }
  if (reason.includes('videonotfound') || reason.includes('playlistnotfound')) {
    return { code: 'not_found', retry: false };
  }
  return { code: 'unknown', retry: false };
}

function documentedQuota(calls) {
  const totals = { sharedUnits: 0, searchCalls: 0, unknown: [] };
  for (const call of calls) {
    const cost = DOCUMENTED_METHOD_COST[call.endpoint];
    const count = call.count || 1;
    if (!cost) {
      totals.unknown.push(call.endpoint);
      continue;
    }
    if (cost.bucket === 'search') totals.searchCalls += cost.units * count;
    else totals.sharedUnits += cost.units * count;
  }
  return {
    ...totals,
    projectQuota: 'unverified',
    source: 'documented',
  };
}

function projectedDailyUnits(channelCount, videosPerChannel) {
  const videoCalls = Math.ceil((channelCount * videosPerChannel) / 50);
  return documentedQuota([
    { endpoint: 'channels.list', count: channelCount },
    { endpoint: 'playlistItems.list', count: channelCount },
    { endpoint: 'videos.list', count: videoCalls },
  ]);
}

module.exports = {
  PROVIDER,
  normalizeChannel,
  normalizeVideo,
  parseChannelUrl,
  parseIsoDuration,
  dedupeVideos,
  classifyApiError,
  documentedQuota,
  projectedDailyUnits,
};
