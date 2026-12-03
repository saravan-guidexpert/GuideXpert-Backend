'use strict';

const dns = require('dns').promises;
const net = require('net');

const MEDIA_HOST_SUFFIXES = ['cdninstagram.com', 'fbcdn.net'];
const PAGE_HOSTS = new Set(['instagram.com', 'www.instagram.com']);

function ipv4ToInt(address) {
  return address.split('.').reduce((total, part) => (total * 256) + Number(part), 0);
}

function inRange(address, base, bits) {
  const mask = bits === 0 ? 0 : ((0xffffffff << (32 - bits)) >>> 0);
  return (ipv4ToInt(address) & mask) === (ipv4ToInt(base) & mask);
}

function isPrivateAddress(address) {
  const version = net.isIP(address);
  if (version === 4) {
    return inRange(address, '0.0.0.0', 8)
      || inRange(address, '10.0.0.0', 8)
      || inRange(address, '100.64.0.0', 10)
      || inRange(address, '127.0.0.0', 8)
      || inRange(address, '169.254.0.0', 16)
      || inRange(address, '172.16.0.0', 12)
      || inRange(address, '192.0.2.0', 24)
      || inRange(address, '192.168.0.0', 16)
      || inRange(address, '198.18.0.0', 15)
      || inRange(address, '198.51.100.0', 24)
      || inRange(address, '203.0.113.0', 24)
      || inRange(address, '224.0.0.0', 4)
      || address === '255.255.255.255';
  }
  if (version === 6) {
    const value = address.toLowerCase();
    return value === '::1'
      || value === '::'
      || value.startsWith('fc')
      || value.startsWith('fd')
      || value.startsWith('fe80:')
      || value.startsWith('ff');
  }
  return true;
}

function hostAllowed(hostname, suffixes = MEDIA_HOST_SUFFIXES) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  return suffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

function isInstagramPermalink(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === 'https:' && PAGE_HOSTS.has(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

async function resolveAddresses(hostname, lookup = dns.lookup) {
  if (net.isIP(hostname)) return [hostname];
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((record) => record.address);
}

async function validateMediaUrl(value, options = {}) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    return { ok: false, code: 'invalid_url' };
  }
  if (url.protocol !== 'https:') return { ok: false, code: 'https_required' };
  if (url.username || url.password) return { ok: false, code: 'credentials_in_url' };
  if (isInstagramPermalink(url.href)) return { ok: false, code: 'permalink_is_not_media' };
  if (!hostAllowed(url.hostname, options.hostSuffixes)) return { ok: false, code: 'host_not_approved' };
  let addresses;
  try {
    addresses = await resolveAddresses(url.hostname, options.lookup);
  } catch {
    return { ok: false, code: 'dns_failed' };
  }
  if (!addresses.length || addresses.some((address) => isPrivateAddress(address))) {
    return { ok: false, code: 'private_address' };
  }
  return { ok: true, url, addresses, host: url.hostname };
}

const SIGNATURES = [
  { type: 'image/jpeg', extension: 'jpg', test: (bytes) => bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff },
  { type: 'image/png', extension: 'png', test: (bytes) => bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 },
  { type: 'image/webp', extension: 'webp', test: (bytes) => bytes.length > 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' },
  { type: 'video/mp4', extension: 'mp4', test: (bytes) => bytes.length > 12 && bytes.toString('ascii', 4, 8) === 'ftyp' },
];

function signatureOf(bytes) {
  const found = SIGNATURES.find((item) => item.test(bytes));
  return found ? { type: found.type, extension: found.extension } : null;
}

function contentTypeMatches(header, signature) {
  if (!signature) return false;
  const value = String(header || '').split(';')[0].trim().toLowerCase();
  if (!value) return true;
  if (value === 'application/octet-stream') return true;
  return value === signature.type;
}

module.exports = {
  MEDIA_HOST_SUFFIXES,
  isPrivateAddress,
  hostAllowed,
  isInstagramPermalink,
  validateMediaUrl,
  signatureOf,
  contentTypeMatches,
};
