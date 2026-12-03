'use strict';

const { UgcError } = require('./errors');

const MAX_URL_LENGTH = 500;

const INSTAGRAM_HOSTS = new Set(['instagram.com', 'www.instagram.com', 'm.instagram.com']);
const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com']);

const INSTAGRAM_RESERVED = new Set([
  'p', 'reel', 'reels', 'stories', 'explore', 'accounts', 'direct', 'tv',
  'about', 'legal', 'directory', 'emails', 'privacy', 'safety', 'developer',
  'oauth', 'challenge', 'share', 'nametag',
]);

const YOUTUBE_CONTENT_PATHS = new Set([
  'watch', 'shorts', 'short', 'live', 'embed', 'playlist', 'feed', 'results',
  'clip', 'post', 'hashtag', 'premium',
]);

function invalid(message) {
  return new UgcError('invalid_profile_url', 400, message);
}

function pathParts(url) {
  return url.pathname.split('/').filter(Boolean);
}

function normalizeInstagram(url) {
  const parts = pathParts(url);
  if (parts.length !== 1) {
    throw invalid('Use an Instagram profile URL, not a post, Reel, or other page.');
  }
  const handle = parts[0];
  if (
    !/^[A-Za-z0-9._]{1,30}$/.test(handle)
    || handle.startsWith('.')
    || handle.endsWith('.')
    || handle.includes('..')
  ) {
    throw invalid('That Instagram profile URL is not supported.');
  }
  const normalized = handle.toLowerCase();
  if (INSTAGRAM_RESERVED.has(normalized)) {
    throw invalid('Use an Instagram profile URL, not a post, Reel, or other page.');
  }
  return {
    platform: 'instagram',
    handle: normalized,
    platformAccountId: null,
    canonicalProfileUrl: `https://www.instagram.com/${normalized}/`,
    normalizedAccountKey: `instagram:handle:${normalized}`,
    identityStatus: 'pending_verification',
  };
}

function normalizeYouTube(url) {
  const parts = pathParts(url);
  if (parts.length === 0) {
    throw invalid('Use a YouTube channel URL, not a video or Short.');
  }
  const head = parts[0];
  const headKey = head.toLowerCase();
  if (YOUTUBE_CONTENT_PATHS.has(headKey)) {
    throw invalid('Use a YouTube channel URL, not a video or Short.');
  }

  if (head.startsWith('@')) {
    if (parts.length !== 1) {
      throw invalid('That YouTube channel URL form is not supported.');
    }
    const handle = head.slice(1);
    if (!/^[A-Za-z0-9._-]{3,30}$/.test(handle)) {
      throw invalid('That YouTube handle is not supported.');
    }
    const normalized = handle.toLowerCase();
    return {
      platform: 'youtube',
      handle: normalized,
      platformAccountId: null,
      canonicalProfileUrl: `https://www.youtube.com/@${normalized}`,
      normalizedAccountKey: `youtube:handle:${normalized}`,
      identityStatus: 'pending_verification',
    };
  }

  if (headKey === 'channel') {
    if (parts.length !== 2 || !/^UC[A-Za-z0-9_-]{22}$/.test(parts[1])) {
      throw invalid('That YouTube channel URL is not supported.');
    }
    const channelId = parts[1];
    return {
      platform: 'youtube',
      handle: null,
      platformAccountId: null,
      canonicalProfileUrl: `https://www.youtube.com/channel/${channelId}`,
      normalizedAccountKey: `youtube:channel:${channelId}`,
      identityStatus: 'pending_verification',
    };
  }

  if (headKey === 'c' || headKey === 'user') {
    if (parts.length !== 2 || !/^[A-Za-z0-9._-]{1,80}$/.test(parts[1])) {
      throw invalid('That YouTube channel URL is not supported.');
    }
    const name = parts[1].toLowerCase();
    return {
      platform: 'youtube',
      handle: name,
      platformAccountId: null,
      canonicalProfileUrl: `https://www.youtube.com/${headKey}/${name}`,
      normalizedAccountKey: `youtube:${headKey}:${name}`,
      identityStatus: 'pending_verification',
    };
  }

  throw invalid('That YouTube channel URL form is not supported.');
}

function parseProfileUrl(input) {
  if (typeof input !== 'string') throw invalid('Profile URL must be text.');
  const raw = input.trim();
  if (!raw) throw invalid('Profile URL is required.');
  if (raw.length > MAX_URL_LENGTH) throw invalid('Profile URL is too long.');
  if (/[\u0000-\u001f\u007f\\]/.test(raw)) {
    throw invalid('Profile URL contains unsupported characters.');
  }

  let url;
  try {
    url = new URL(raw);
  } catch {
    throw invalid('Profile URL is not a valid URL.');
  }
  if (url.protocol !== 'https:') throw invalid('Profile URL must use HTTPS.');
  if (url.username || url.password) throw invalid('Profile URL must not include credentials.');
  if (url.port && url.port !== '443') throw invalid('Profile URL uses an unsupported port.');

  const host = url.hostname.toLowerCase();
  if (INSTAGRAM_HOSTS.has(host)) return normalizeInstagram(url);
  if (YOUTUBE_HOSTS.has(host)) return normalizeYouTube(url);
  throw invalid('Profile URL host is not a supported Instagram or YouTube host.');
}

module.exports = {
  MAX_URL_LENGTH,
  parseProfileUrl,
};
