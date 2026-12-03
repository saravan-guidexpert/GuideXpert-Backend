'use strict';

const { parseProfileUrl } = require('../profileUrl');
const { failure } = require('./protection');

const PRIVATE_HOST = /^(localhost|.*\.local|.*\.internal)$/i;

function privateAddress(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (PRIVATE_HOST.test(host)) return true;
  if (host === '0.0.0.0' || host.startsWith('127.') || host.startsWith('10.') || host.startsWith('192.168.') || host.startsWith('169.254.')) return true;
  const parts = host.split('.').map(Number);
  if (parts.length === 4 && parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  return host.includes(':') && (host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80'));
}

function parseInstagramIdentity(input) {
  if (typeof input !== 'string') return failure('invalid_profile_url', 'Enter an Instagram username or profile URL.');
  const raw = input.trim();
  if (!raw || raw.length > 500) return failure('invalid_profile_url', 'Enter an Instagram username or profile URL.');
  if (/[\u0000-\u001f\u007f\s\\]/.test(raw)) return failure('invalid_profile_url', 'That Instagram identity contains unsupported characters.');
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^https:\/\//i.test(raw)) {
    return failure('invalid_profile_url', 'Only an HTTPS Instagram profile URL is accepted.');
  }

  let candidate = raw;
  if (!/^https:\/\//i.test(raw)) {
    const handle = raw.replace(/^@/, '');
    if (!/^[A-Za-z0-9._]{1,30}$/.test(handle) || handle.startsWith('.') || handle.endsWith('.') || handle.includes('..')) {
      return failure('invalid_profile_url', 'That Instagram username is not supported.');
    }
    candidate = `https://www.instagram.com/${handle}/`;
  }

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return failure('invalid_profile_url', 'That Instagram profile URL is not valid.');
  }
  if (parsed.username || parsed.password) return failure('invalid_profile_url', 'Profile URL must not include credentials.');
  if (privateAddress(parsed.hostname)) return failure('invalid_profile_url', 'That address is not an Instagram profile.');
  if (parsed.hostname.toLowerCase().endsWith('youtube.com')) {
    return failure('youtube_operational_restricted', 'YouTube onboarding stays restricted.');
  }

  try {
    const identity = parseProfileUrl(candidate);
    if (identity.platform !== 'instagram') return failure('youtube_operational_restricted', 'YouTube onboarding stays restricted.');
    return { ok: true, identity, providerRequests: 0 };
  } catch (err) {
    return failure(err.code || 'invalid_profile_url', err.message || 'That Instagram profile URL is not supported.');
  }
}

module.exports = { parseInstagramIdentity };
