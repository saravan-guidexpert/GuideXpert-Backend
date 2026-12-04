'use strict';

/**
 * Canonical public permalinks for UGC content.
 *
 * A permalink is the permanent, public page of an Instagram post/reel or a
 * YouTube video. It is deliberately separate from the temporary, encrypted
 * media download reference (services/ugc/media/handoff.js): a permalink is
 * never a media URL, never needs a signature and never touches a provider.
 *
 * Everything here is pure (no I/O, no provider calls, no MongoDB ids).
 */

const MAX_URL_LENGTH = 300;

const INSTAGRAM_HOSTS = new Set(['instagram.com', 'www.instagram.com', 'm.instagram.com']);
const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com']);
const YOUTUBE_SHORT_HOSTS = new Set(['youtu.be', 'www.youtu.be']);

const INSTAGRAM_CODE = /^[A-Za-z0-9_-]{5,30}$/;
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;
const NUMERIC_ID = /^[0-9]{1,25}$/;

const BASE64_URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

const PERMALINK_SOURCES = Object.freeze([
  'provider',
  'shortcode',
  'media_id',
  'video_id',
  'execution_dataset',
  'unavailable',
]);

const REJECTION_CODES = Object.freeze([
  'not_a_string',
  'too_long',
  'invalid_url',
  'https_required',
  'credentials_not_allowed',
  'port_not_allowed',
  'host_not_allowed',
  'platform_mismatch',
  'unsupported_path',
  'identity_mismatch',
]);

/**
 * Instagram encodes the numeric media id as a base64-url string (the
 * shortcode). The mapping is deterministic and lossless, so a shortcode can
 * be derived from a verified media id without asking the provider anything.
 */
function instagramShortcodeFromMediaId(mediaId) {
  const text = String(mediaId == null ? '' : mediaId).trim();
  const base = text.includes('_') ? text.split('_')[0] : text;
  if (!NUMERIC_ID.test(base)) return null;
  let value;
  try {
    value = BigInt(base);
  } catch (err) {
    return null;
  }
  if (value <= 0n) return null;
  let out = '';
  while (value > 0n) {
    out = BASE64_URL[Number(value % 64n)] + out;
    value /= 64n;
  }
  return out;
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function pathSegments(pathname) {
  return pathname.split('/').filter(Boolean).map((part) => {
    try { return decodeURIComponent(part); } catch (err) { return part; }
  });
}

function parseInstagramPath(pathname) {
  let segments = pathSegments(pathname);
  // /{username}/p/{code}/ and /{username}/reel/{code}/ are older share forms.
  if (segments.length === 3 && ['p', 'reel', 'reels', 'tv'].includes(segments[1])) segments = segments.slice(1);
  if (segments.length !== 2) return null;
  const kind = segments[0] === 'reels' ? 'reel' : segments[0];
  if (!['p', 'reel', 'tv'].includes(kind)) return null;
  if (!INSTAGRAM_CODE.test(segments[1])) return null;
  return { platform: 'instagram', kind, code: segments[1] };
}

function parseYouTube(url, host) {
  if (YOUTUBE_SHORT_HOSTS.has(host)) {
    const segments = pathSegments(url.pathname);
    if (segments.length !== 1 || !YOUTUBE_ID.test(segments[0])) return null;
    return { platform: 'youtube', kind: 'watch', code: segments[0] };
  }
  const segments = pathSegments(url.pathname);
  if (segments.length === 1 && segments[0] === 'watch') {
    const id = url.searchParams.get('v');
    if (!id || !YOUTUBE_ID.test(id)) return null;
    return { platform: 'youtube', kind: 'watch', code: id };
  }
  if (segments.length === 2 && segments[0] === 'shorts' && YOUTUBE_ID.test(segments[1])) {
    return { platform: 'youtube', kind: 'shorts', code: segments[1] };
  }
  return null;
}

function canonicalUrl(parsed) {
  if (parsed.platform === 'instagram') return `https://www.instagram.com/${parsed.kind}/${parsed.code}/`;
  if (parsed.kind === 'shorts') return `https://www.youtube.com/shorts/${parsed.code}`;
  return `https://www.youtube.com/watch?v=${parsed.code}`;
}

function rejected(code) {
  return { ok: false, code };
}

function identityMatches(parsed, platformContentId) {
  const id = text(platformContentId == null ? '' : String(platformContentId));
  if (!id) return true;
  if (parsed.platform === 'youtube') {
    return !YOUTUBE_ID.test(id) || id === parsed.code;
  }
  if (id === parsed.code) return true;
  const derived = instagramShortcodeFromMediaId(id);
  // A non-numeric id cannot be verified; it is not evidence of a mismatch.
  return derived == null || derived === parsed.code;
}

/**
 * Validate and canonicalize a public permalink.
 *
 * Accepts only https links to the official page of one Instagram or YouTube
 * item. Query strings, fragments, credentials, ports and tracking parameters
 * are removed. When the item's platform and platform id are known, the link
 * must point at that same item.
 */
function validatePermalink(value, context = {}) {
  if (typeof value !== 'string') return rejected('not_a_string');
  const raw = value.trim();
  if (!raw) return rejected('not_a_string');
  if (raw.length > MAX_URL_LENGTH) return rejected('too_long');
  let url;
  try {
    url = new URL(raw);
  } catch (err) {
    return rejected('invalid_url');
  }
  if (url.protocol !== 'https:') return rejected('https_required');
  if (url.username || url.password) return rejected('credentials_not_allowed');
  if (url.port) return rejected('port_not_allowed');
  const host = url.hostname.toLowerCase();
  const hostPlatform = INSTAGRAM_HOSTS.has(host)
    ? 'instagram'
    : (YOUTUBE_HOSTS.has(host) || YOUTUBE_SHORT_HOSTS.has(host) ? 'youtube' : null);
  if (!hostPlatform) return rejected('host_not_allowed');
  if (context.platform && context.platform !== hostPlatform) return rejected('platform_mismatch');
  const parsed = hostPlatform === 'instagram' ? parseInstagramPath(url.pathname) : parseYouTube(url, host);
  if (!parsed) return rejected('unsupported_path');
  if (!identityMatches(parsed, context.platformContentId)) return rejected('identity_mismatch');
  return {
    ok: true,
    url: canonicalUrl(parsed),
    platform: parsed.platform,
    kind: parsed.kind,
    code: parsed.code,
  };
}

/**
 * Build a link from a verified platform identifier. Returns null whenever the
 * identifier is not enough to prove the target.
 */
function reconstructPermalink(input = {}) {
  const platform = input.platform;
  const contentType = input.contentType || input.format || null;
  if (platform === 'youtube') {
    const id = text(input.platformContentId == null ? '' : String(input.platformContentId));
    if (!YOUTUBE_ID.test(id)) return null;
    return { url: `https://www.youtube.com/watch?v=${id}`, source: 'video_id' };
  }
  if (platform !== 'instagram') return null;
  const mediaId = text(input.platformContentId == null ? '' : String(input.platformContentId));
  const derived = instagramShortcodeFromMediaId(mediaId);
  const supplied = text(input.shortCode);
  let code = null;
  let source = null;
  if (supplied && INSTAGRAM_CODE.test(supplied)) {
    // A supplied shortcode is only trusted when it agrees with the media id.
    if (derived && derived !== supplied) return null;
    code = supplied;
    source = 'shortcode';
  } else if (derived && INSTAGRAM_CODE.test(derived)) {
    code = derived;
    source = 'media_id';
  }
  if (!code) return null;
  const kind = contentType === 'reel' ? 'reel' : 'p';
  return { url: `https://www.instagram.com/${kind}/${code}/`, source };
}

function metricValue(field) {
  if (typeof field === 'string') return { value: field, availability: 'present' };
  if (field && typeof field === 'object') return field;
  return { value: null, availability: 'missing' };
}

function absent(availability) {
  return { value: null, availability };
}

/**
 * Decide the permalink to persist for one provider item.
 *
 *  1. The provider's own link, when it validates for this item.
 *  2. A link rebuilt from a verified shortcode / media id / video id.
 *  3. Otherwise explicitly unavailable. Never fabricated.
 */
function resolvePermalink(input = {}) {
  const provided = metricValue(input.provided);
  const context = { platform: input.platform, platformContentId: input.platformContentId };
  let rejection = null;
  if (provided.availability === 'present') {
    const checked = validatePermalink(provided.value, context);
    if (checked.ok) {
      return { metric: { value: checked.url, availability: 'present' }, source: 'provider', rejection: null };
    }
    rejection = checked.code;
  }
  const shortCode = metricValue(input.shortCode);
  const rebuilt = reconstructPermalink({
    platform: input.platform,
    platformContentId: input.platformContentId,
    contentType: input.contentType,
    shortCode: shortCode.availability === 'present' ? shortCode.value : null,
  });
  if (rebuilt) {
    const checked = validatePermalink(rebuilt.url, context);
    if (checked.ok) {
      return { metric: { value: checked.url, availability: 'present' }, source: rebuilt.source, rejection };
    }
  }
  const availability = provided.availability === 'unsupported' ? 'unsupported' : 'missing';
  return { metric: absent(availability), source: null, rejection };
}

/**
 * The stored permalink as the admin API exposes it: a metric with the
 * canonical URL when it is valid for this exact item, otherwise unavailable.
 */
function publicPermalink(metric, content) {
  const base = metric && typeof metric === 'object' ? metric : { value: null, availability: 'missing' };
  if (base.availability !== 'present') return { value: null, availability: base.availability || 'missing' };
  const context = content ? { platform: content.platform, platformContentId: content.platformContentId } : {};
  const checked = validatePermalink(base.value, context);
  if (!checked.ok) return { value: null, availability: 'missing' };
  return { value: checked.url, availability: 'present' };
}

function isUsablePermalink(metric, context = {}) {
  if (!metric || metric.availability !== 'present') return false;
  return validatePermalink(metric.value, context).ok;
}

module.exports = {
  MAX_URL_LENGTH,
  PERMALINK_SOURCES,
  REJECTION_CODES,
  instagramShortcodeFromMediaId,
  validatePermalink,
  reconstructPermalink,
  resolvePermalink,
  isUsablePermalink,
  publicPermalink,
};
