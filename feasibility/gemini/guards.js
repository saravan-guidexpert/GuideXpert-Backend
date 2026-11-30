'use strict';

const DEFAULT_ALLOW_HOSTS = ['cdninstagram.com', 'fbcdn.net'];
const MAX_INLINE_BYTES = 20 * 1024 * 1024;

function ipv4Private(host) {
  const parts = host.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b] = parts;
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

function hostAllowed(host, allowHosts) {
  const name = host.toLowerCase().replace(/\.$/, '');
  return allowHosts.some((suffix) => name === suffix || name.endsWith(`.${suffix}`));
}

function inspectMediaUrl(options) {
  const allowHosts = options.allowHosts || DEFAULT_ALLOW_HOSTS;
  const maxBytes = options.maxBytes || MAX_INLINE_BYTES;
  const maxDurationSeconds = options.maxDurationSeconds || 30;
  let parsed;
  try {
    parsed = new URL(options.url);
  } catch {
    return { ok: false, reason: 'invalid_url', fallbackToCaption: false };
  }
  if (parsed.protocol !== 'https:') return { ok: false, reason: 'unsupported_scheme', fallbackToCaption: false };
  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || ipv4Private(host)) {
    return { ok: false, reason: 'private_network', fallbackToCaption: false };
  }
  if (!hostAllowed(host, allowHosts)) return { ok: false, reason: 'untrusted_host', fallbackToCaption: false };
  const hops = options.redirects || [];
  for (const hop of hops) {
    if (!hostAllowed(String(hop).toLowerCase(), allowHosts)) {
      return { ok: false, reason: 'untrusted_redirect', fallbackToCaption: false };
    }
  }
  if (options.expireAt) {
    const expiry = new Date(options.expireAt);
    const now = options.now ? new Date(options.now) : new Date();
    if (Number.isNaN(expiry.getTime()) || expiry.getTime() <= now.getTime()) {
      return { ok: false, reason: 'expired_url', fallbackToCaption: false };
    }
  }
  if (typeof options.sizeBytes === 'number' && options.sizeBytes > maxBytes) {
    return { ok: false, reason: 'excessive_file_size', fallbackToCaption: false };
  }
  if (typeof options.durationSeconds === 'number' && options.durationSeconds > maxDurationSeconds) {
    return { ok: false, reason: 'excessive_duration', fallbackToCaption: false };
  }
  if (options.contentType && options.contentType !== 'video/mp4' && options.contentType !== 'video/quicktime') {
    return { ok: false, reason: 'unsupported_video_format', fallbackToCaption: false };
  }
  return { ok: true, reason: null, fallbackToCaption: false };
}

module.exports = { inspectMediaUrl, DEFAULT_ALLOW_HOSTS, MAX_INLINE_BYTES };
