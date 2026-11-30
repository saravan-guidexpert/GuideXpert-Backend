'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseProfileUrl } = require('../services/ugc/profileUrl');

const channelId = `UC${'a'.repeat(22)}`;

test('accepts an Instagram profile and folds host, case, and query variants', () => {
  const first = parseProfileUrl('https://www.instagram.com/Example/');
  const second = parseProfileUrl('https://instagram.com/example?hl=en');
  assert.equal(first.platform, 'instagram');
  assert.equal(first.handle, 'example');
  assert.equal(first.platformAccountId, null);
  assert.equal(first.identityStatus, 'pending_verification');
  assert.equal(first.canonicalProfileUrl, 'https://www.instagram.com/example/');
  assert.equal(first.normalizedAccountKey, second.normalizedAccountKey);
});

test('accepts a YouTube handle and a channel id without treating them as the same account', () => {
  const handle = parseProfileUrl('https://m.youtube.com/@Example');
  const channel = parseProfileUrl(`https://www.youtube.com/channel/${channelId}`);
  const custom = parseProfileUrl('https://www.youtube.com/c/Example');
  assert.equal(handle.normalizedAccountKey, 'youtube:handle:example');
  assert.equal(handle.platformAccountId, null);
  assert.equal(channel.handle, null);
  assert.equal(channel.platformAccountId, null);
  assert.equal(channel.normalizedAccountKey, `youtube:channel:${channelId}`);
  assert.equal(custom.normalizedAccountKey, 'youtube:c:example');
  assert.notEqual(handle.normalizedAccountKey, channel.normalizedAccountKey);
  assert.notEqual(handle.normalizedAccountKey, custom.normalizedAccountKey);
});

test('rejects insecure, misleading, credentialed, and content URLs', () => {
  const rejected = [
    'http://www.instagram.com/example/',
    'https://user:pass@www.instagram.com/example/',
    'https://www.instagram.com.evil.example/example/',
    'https://evil.youtube.com/@example',
    'https://youtu.be/abcdefghijk',
    'https://www.instagram.com/reel/abcdefghijk/',
    'https://www.instagram.com/p/abcdefghijk/',
    'https://www.youtube.com/shorts/abcdefghijk',
    'https://www.youtube.com/watch?v=abcdefghijk',
    'https://www.youtube.com/@example/videos',
    `https://www.instagram.com/${'a'.repeat(501)}`,
  ];
  for (const value of rejected) {
    assert.throws(() => parseProfileUrl(value), (err) => err.code === 'invalid_profile_url');
  }
});
