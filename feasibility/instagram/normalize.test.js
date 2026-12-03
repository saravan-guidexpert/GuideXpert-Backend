'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  PRIMARY_ACTOR,
  FALLBACK_ACTOR,
  normalizeItem,
  dedupe,
  classifyProviderError,
  buildBoundedInput,
} = require('./normalize');

const COLLECTED_AT = '2026-11-30T00:00:00.000Z';

test('valid primary profile keeps nulls and does not invent zero', () => {
  const record = normalizeItem(PRIMARY_ACTOR, {
    type: 'profile',
    id: '1001',
    username: 'example_creator',
    fullName: 'Example Creator',
    biography: 'Public fixture',
    followers: 1200,
    following: null,
    postsCount: 10,
    ownerPrivate: false,
    ownerVerified: true,
    url: 'https://www.instagram.com/example_creator/',
  }, COLLECTED_AT);
  assert.equal(record.recordType, 'profile');
  assert.equal(record.followersCount.value, 1200);
  assert.equal(record.followersCount.availability, 'present');
  assert.equal(record.followingCount.value, null);
  assert.equal(record.followingCount.availability, 'null_from_provider');
  assert.notEqual(record.followingCount.value, 0);
  assert.equal(record.profileImageUrl.availability, 'missing');
});

test('valid primary reel keeps views separate from plays', () => {
  const record = normalizeItem(PRIMARY_ACTOR, {
    type: 'reel',
    productType: 'clips',
    id: 'reel-1',
    shortCode: 'ABC123',
    ownerUsername: 'example_creator',
    url: 'https://www.instagram.com/reel/ABC123/',
    takenAt: '2026-10-15T19:00:02Z',
    views: 10,
    likes: 2,
    comments: null,
    durationSec: 12.5,
    caption: 'Fixture reel',
    videoUrl: 'https://example.cdninstagram.com/video.mp4?oe=ABCDEF&oh=1',
    coverUrl: 'https://example.cdninstagram.com/cover.jpg',
  }, COLLECTED_AT);
  assert.equal(record.contentType.value, 'reel');
  assert.equal(record.isReel.value, true);
  assert.equal(record.isReel.derived, false);
  assert.equal(record.views.value, 10);
  assert.equal(record.views.sourceMetric, 'views');
  assert.equal(record.plays.availability, 'missing');
  assert.equal(record.commentsCount.availability, 'null_from_provider');
  assert.equal(record.videoUrl.signedOrTemporary, 'appears_signed');
  assert.equal(record.videoUrl.expiry, new Date(Number.parseInt('ABCDEF', 16) * 1000).toISOString());
  assert.equal(record.videoUrl.geminiCompatibility, 'not_tested');
  assert.equal(record.publishedAt.value, '2026-10-15T19:00:02.000Z');
});

test('fallback image post and sidecar carousel use documented field names', () => {
  const image = normalizeItem(FALLBACK_ACTOR, {
    id: 'post-1',
    type: 'Image',
    shortCode: 'IMG001',
    caption: 'Still',
    url: 'https://www.instagram.com/p/IMG001/',
    commentsCount: 3,
    likesCount: 4,
    timestamp: '2026-06-20T10:00:04.000Z',
    ownerUsername: 'example_creator',
    ownerId: '55',
    displayUrl: 'https://example.cdninstagram.com/still.jpg',
  }, COLLECTED_AT);
  assert.equal(image.contentType.value, 'image');
  assert.equal(image.isReel.value, false);
  assert.equal(image.likesCount.sourceMetric, 'likesCount');
  assert.equal(image.views.availability, 'missing');
  assert.equal(image.plays.availability, 'missing');

  const carousel = normalizeItem(FALLBACK_ACTOR, {
    id: 'side-1',
    type: 'Sidecar',
    shortCode: 'SIDE01',
    url: 'https://www.instagram.com/p/SIDE01/',
    timestamp: '2026-01-01T00:00:00.000Z',
    ownerUsername: 'example_creator',
  }, COLLECTED_AT);
  assert.equal(carousel.isCarousel.value, true);
  assert.equal(carousel.caption.availability, 'missing');
});

test('fallback video with a clips product type is a reel and does not merge view counts', () => {
  const record = normalizeItem(FALLBACK_ACTOR, {
    id: 'vid-1',
    type: 'Video',
    productType: 'clips',
    shortCode: 'REEL01',
    url: 'https://www.instagram.com/reel/REEL01/',
    videoViewCount: 8,
    videoPlayCount: 20,
    videoDuration: 15,
    timestamp: '2026-06-05T19:58:30.000Z',
    ownerUsername: 'example_creator',
    videoUrl: 'https://example.invalid/video.mp4',
  }, COLLECTED_AT);
  assert.equal(record.contentType.value, 'reel');
  assert.equal(record.isReel.derived, true);
  assert.equal(record.views.value, 8);
  assert.equal(record.views.sourceMetric, 'videoViewCount');
  assert.equal(record.plays.value, 20);
  assert.equal(record.plays.sourceMetric, 'videoPlayCount');
  assert.notEqual(record.views.value, record.plays.value);
});

test('missing metrics stay missing and invalid timestamps are rejected', () => {
  const record = normalizeItem(FALLBACK_ACTOR, {
    id: 'bad-time',
    type: 'Image',
    shortCode: 'BADTIME',
    url: 'https://www.instagram.com/p/BADTIME/',
    timestamp: 'not-a-date',
    ownerUsername: 'example_creator',
  }, COLLECTED_AT);
  assert.equal(record.likesCount.availability, 'missing');
  assert.equal(record.likesCount.value, null);
  assert.equal(record.publishedAt.availability, 'invalid');
  assert.equal(record.publishedAt.reason, 'invalid_timestamp');
  assert.equal(record.publishedAt.value, null);
});

test('duplicate content is detected without dropping the first copy', () => {
  const first = normalizeItem(FALLBACK_ACTOR, {
    id: 'same',
    type: 'Image',
    shortCode: 'DUP001',
    url: 'https://www.instagram.com/p/DUP001/',
    timestamp: '2026-01-01T00:00:00.000Z',
  }, COLLECTED_AT);
  const second = normalizeItem(PRIMARY_ACTOR, {
    id: 'same',
    type: 'photo',
    shortCode: 'DUP001',
    url: 'https://www.instagram.com/p/DUP001/',
    takenAt: '2026-01-01T00:00:00.000Z',
  }, COLLECTED_AT);
  const result = dedupe([first, second]);
  assert.equal(result.unique.length, 1);
  assert.equal(result.duplicates.length, 1);
  assert.equal(result.unique[0].sourceId.value, 'same');
});

test('unsupported content type is recorded and not coerced', () => {
  const record = normalizeItem(PRIMARY_ACTOR, {
    id: 'story-1',
    type: 'story',
    url: 'https://www.instagram.com/stories/example_creator/1/',
  }, COLLECTED_AT);
  assert.equal(record.contentType.value, 'unsupported');
  assert.equal(record.contentType.reason, 'unsupported_content_type');
});

test('provider errors do not authorize fallback from mocked failures', () => {
  const cases = [
    [{ code: 'invalid_credentials', status: 401 }, 'invalid_credentials'],
    [{ code: 'insufficient_credits', message: 'not enough credit' }, 'insufficient_credits'],
    [{ code: 'rate_limit', status: 429 }, 'rate_limit'],
    [{ code: 'timeout', message: 'Actor run timed out' }, 'timeout'],
    [{ status: 503, code: 'temporary_failure' }, 'temporary_failure'],
    [{ code: 'invalid_profile_url' }, 'invalid_input'],
    [{ code: 'profile_unavailable' }, 'profile_unavailable'],
    [{ code: 'empty_results' }, 'empty_results'],
  ];
  for (const [error, expected] of cases) {
    const classified = classifyProviderError(error);
    assert.equal(classified.code, expected);
    assert.equal(classified.fallbackEligible, false);
  }
});

test('bounded inputs keep contacts, comments, and views off and cap the sample', () => {
  const primary = buildBoundedInput(PRIMARY_ACTOR, 'https://www.instagram.com/example_creator/', 'posts');
  assert.equal(primary.resultsLimit, 5);
  assert.equal(primary.includeContacts, false);
  assert.equal(primary.includeNestedComments, false);
  assert.equal(primary.includeViews, false);
  assert.deepEqual(primary.directUrls, ['https://www.instagram.com/example_creator/']);

  const profile = buildBoundedInput(FALLBACK_ACTOR, 'https://www.instagram.com/example_creator/', 'profile');
  assert.equal(profile.resultsType, 'details');
  assert.equal(profile.resultsLimit, 1);
  assert.equal(Object.hasOwn(profile, 'search'), false);
});
