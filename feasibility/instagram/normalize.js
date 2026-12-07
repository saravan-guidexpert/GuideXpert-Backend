'use strict';

const PRIMARY_ACTOR = 'instagram-data-api/instagram-scraper';
const FALLBACK_ACTOR = 'apify/instagram-scraper';

const CONTENT_TYPES = new Set([
  'reel',
  'photo',
  'carousel',
  'video',
  'image',
  'sidecar',
  'clips',
]);

function isBlank(value) {
  return value === undefined || value === null || value === '';
}

function hasOwn(raw, name) {
  return raw != null && Object.prototype.hasOwnProperty.call(raw, name);
}

function pick(raw, names) {
  for (const name of names) {
    if (hasOwn(raw, name)) {
      return { sourceMetric: name, value: raw[name] };
    }
  }
  return { sourceMetric: names[0], value: undefined };
}

function metric(raw, names) {
  const found = pick(raw, names);
  if (found.value === undefined) {
    return {
      value: null,
      availability: 'missing',
      sourceMetric: found.sourceMetric,
      derived: false,
      reason: 'field_absent',
    };
  }
  if (found.value === null) {
    return {
      value: null,
      availability: 'null_from_provider',
      sourceMetric: found.sourceMetric,
      derived: false,
      reason: 'provider_null',
    };
  }
  return {
    value: found.value,
    availability: 'present',
    sourceMetric: found.sourceMetric,
    derived: false,
    reason: null,
  };
}

function parseTimestamp(raw) {
  const found = pick(raw, ['takenAt', 'timestamp']);
  if (found.value === undefined) {
    return { ...metric(raw, ['takenAt', 'timestamp']) };
  }
  if (found.value === null) {
    return { ...metric(raw, ['takenAt', 'timestamp']) };
  }
  const date = new Date(found.value);
  if (Number.isNaN(date.getTime())) {
    return {
      value: null,
      availability: 'invalid',
      sourceMetric: found.sourceMetric,
      derived: false,
      reason: 'invalid_timestamp',
    };
  }
  return {
    value: date.toISOString(),
    availability: 'present',
    sourceMetric: found.sourceMetric,
    derived: false,
    reason: null,
  };
}

function contentType(raw) {
  const type = String(raw.type || '').toLowerCase();
  const product = String(raw.productType || '').toLowerCase();
  if (type === 'reel' || product === 'clips' || product === 'reel') return 'reel';
  if (type === 'sidecar' || type === 'carousel') return 'carousel';
  if (type === 'video') return 'video';
  if (type === 'image' || type === 'photo') return 'image';
  if (type) return 'unsupported';
  return null;
}

function isProfile(raw) {
  const type = String(raw.type || '').toLowerCase();
  if (type === 'profile') return true;
  if (contentType(raw) || raw.shortCode) return false;
  return (
    hasOwn(raw, 'biography') ||
    hasOwn(raw, 'followersCount') ||
    hasOwn(raw, 'followers') ||
    hasOwn(raw, 'postsCount')
  );
}

function parseSignedExpiry(parsed) {
  const oe = parsed.searchParams.get('oe');
  if (!oe || !/^[0-9a-fA-F]+$/.test(oe)) return null;
  const seconds = Number.parseInt(oe, 16);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return new Date(seconds * 1000).toISOString();
}

function inspectMediaUrl(url) {
  if (isBlank(url)) {
    return {
      value: null,
      availability: 'missing',
      signedOrTemporary: null,
      expiry: null,
      geminiCompatibility: 'not_tested',
    };
  }
  let signedOrTemporary = 'unknown';
  let expiry = null;
  try {
    const parsed = new URL(String(url));
    const host = parsed.hostname.toLowerCase();
    const hasSignatureHint =
      parsed.searchParams.has('oe') ||
      parsed.searchParams.has('oh') ||
      parsed.searchParams.has('_nc_ht');
    if (host.includes('cdninstagram.com') || hasSignatureHint) {
      signedOrTemporary = hasSignatureHint ? 'appears_signed' : 'cdn_host_expiry_unknown';
    }
    expiry = parseSignedExpiry(parsed);
  } catch {
    signedOrTemporary = 'unparseable';
  }
  return {
    value: String(url),
    availability: 'present',
    signedOrTemporary,
    expiry,
    geminiCompatibility: 'not_tested',
  };
}

function normalizeProfile(provider, raw, collectedAt) {
  return {
    recordType: 'profile',
    provider,
    collectedAt,
    sourceId: metric(raw, ['id']),
    username: metric(raw, ['username']),
    displayName: metric(raw, ['fullName', 'full_name']),
    biography: metric(raw, ['biography']),
    profileImageUrl: metric(raw, ['profilePicUrl', 'profilePicUrlHD', 'ownerProfilePicUrl']),
    followersCount: metric(raw, ['followersCount', 'followers']),
    followingCount: metric(raw, ['followsCount', 'following']),
    postsCount: metric(raw, ['postsCount', 'posts']),
    isPrivate: metric(raw, ['private', 'isPrivate', 'ownerPrivate', 'is_private']),
    verified: metric(raw, ['verified', 'ownerVerified', 'is_verified']),
    profileUrl: metric(raw, ['url', 'inputUrl']),
    sourceUrl: metric(raw, ['inputUrl', 'url']),
  };
}

function normalizeContent(provider, raw, collectedAt) {
  const kind = contentType(raw);
  const views = metric(raw, ['views', 'videoViewCount']);
  const plays = metric(raw, ['videoPlayCount']);
  return {
    recordType: 'content',
    provider,
    collectedAt,
    sourceId: metric(raw, ['id', 'shortCode']),
    shortCode: metric(raw, ['shortCode']),
    creatorUsername: metric(raw, ['ownerUsername', 'username']),
    creatorId: metric(raw, ['ownerId']),
    sourceUrl: metric(raw, ['url']),
    contentType: kind
      ? {
          value: kind,
          availability: kind === 'unsupported' ? 'unsupported' : 'present',
          sourceMetric: raw.type != null ? 'type' : 'productType',
          derived: false,
          reason: kind === 'unsupported' ? 'unsupported_content_type' : null,
        }
      : metric(raw, ['type']),
    isReel: {
      value: kind === 'reel',
      availability: kind ? 'present' : 'missing',
      sourceMetric: raw.productType != null ? 'productType' : 'type',
      derived: kind === 'reel' && String(raw.type || '').toLowerCase() === 'video',
      reason: kind ? null : 'field_absent',
    },
    caption: metric(raw, ['caption']),
    publishedAt: parseTimestamp(raw),
    likesCount: metric(raw, ['likes', 'likesCount']),
    commentsCount: metric(raw, ['comments', 'commentsCount']),
    views,
    plays,
    viewsAreNotPlays: true,
    videoDuration: metric(raw, ['durationSec', 'videoDuration']),
    thumbnailUrl: inspectMediaUrl(pick(raw, ['coverUrl', 'displayUrl']).value),
    videoUrl: inspectMediaUrl(pick(raw, ['videoUrl']).value),
    isCarousel: {
      value: kind === 'carousel',
      availability: kind ? 'present' : 'missing',
      sourceMetric: 'type',
      derived: false,
      reason: kind ? null : 'field_absent',
    },
  };
}

function normalizeItem(provider, raw, collectedAt) {
  const stamp = collectedAt || new Date().toISOString();
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      recordType: 'error',
      provider,
      collectedAt: stamp,
      code: 'invalid_payload',
      fallbackEligible: false,
    };
  }
  if (isProfile(raw)) return normalizeProfile(provider, raw, stamp);
  return normalizeContent(provider, raw, stamp);
}

function dedupe(records) {
  const unique = [];
  const duplicates = [];
  const seen = new Set();
  for (const record of records) {
    const id = record.sourceId && record.sourceId.value;
    const url = record.sourceUrl && record.sourceUrl.value;
    const key = `${record.recordType}:${id || url || ''}`;
    if (!id && !url) {
      unique.push(record);
      continue;
    }
    if (seen.has(key)) duplicates.push(record);
    else {
      seen.add(key);
      unique.push(record);
    }
  }
  return { unique, duplicates };
}

function classifyProviderError(error) {
  const status = Number(error && error.status);
  const code = String((error && (error.code || error.type)) || '').toLowerCase();
  const message = String((error && error.message) || '').toLowerCase();
  if (code === 'invalid_credentials' || status === 401 || message.includes('unauthorized')) {
    return { code: 'invalid_credentials', fallbackEligible: false, action: 'stop' };
  }
  if (code === 'insufficient_credits' || message.includes('insufficient') || message.includes('credit')) {
    return { code: 'insufficient_credits', fallbackEligible: false, action: 'stop' };
  }
  if (code === 'rate_limit' || status === 429) {
    return { code: 'rate_limit', fallbackEligible: false, action: 'retry_primary' };
  }
  if (code === 'timeout' || message.includes('timeout') || message.includes('timed out')) {
    return { code: 'timeout', fallbackEligible: false, action: 'retry_primary' };
  }
  if (code === 'temporary_failure' || status === 502 || status === 503 || status === 504) {
    return { code: 'temporary_failure', fallbackEligible: false, action: 'retry_primary' };
  }
  if (code === 'invalid_profile_url' || code === 'invalid_input') {
    return { code: 'invalid_input', fallbackEligible: false, action: 'reject_input' };
  }
  if (code === 'profile_unavailable') {
    return { code: 'profile_unavailable', fallbackEligible: false, action: 'record_missing' };
  }
  if (code === 'empty_results') {
    return { code: 'empty_results', fallbackEligible: false, action: 'record_empty' };
  }
  return { code: 'unknown', fallbackEligible: false, action: 'record_and_stop' };
}

function buildBoundedInput(actorId, profileUrl, mode) {
  const shared = {
    directUrls: [profileUrl],
    resultsLimit: mode === 'profile' ? 1 : 5,
  };
  if (actorId === PRIMARY_ACTOR) {
    return {
      ...shared,
      resultsType: mode === 'profile' ? 'details' : 'posts',
      includeContacts: false,
      includeNestedComments: false,
      includeViews: false,
      includeRaw: false,
    };
  }
  if (actorId === FALLBACK_ACTOR) {
    return {
      ...shared,
      resultsType: mode === 'profile' ? 'details' : 'posts',
      addParentData: false,
    };
  }
  throw new Error('Unknown actor');
}

module.exports = {
  PRIMARY_ACTOR,
  FALLBACK_ACTOR,
  normalizeItem,
  dedupe,
  classifyProviderError,
  buildBoundedInput,
  inspectMediaUrl,
};
