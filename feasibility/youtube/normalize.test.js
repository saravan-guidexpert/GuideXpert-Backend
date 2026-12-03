'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeChannel,
  normalizeVideo,
  parseChannelUrl,
  dedupeVideos,
  classifyApiError,
  documentedQuota,
  projectedDailyUnits,
} = require('./normalize');

const COLLECTED_AT = '2026-11-30T00:00:00.000Z';

test('valid public channel keeps rounded subscriber count separate from a hidden flag', () => {
  const record = normalizeChannel({
    id: 'UCexamplechannelid000001',
    snippet: {
      title: 'Example Channel',
      customUrl: '@example',
      description: 'Public fixture',
      publishedAt: '2018-01-02T03:04:05Z',
      country: 'IN',
      thumbnails: { default: { url: 'https://example.invalid/photo.jpg' } },
    },
    statistics: {
      subscriberCount: '123000',
      hiddenSubscriberCount: false,
      viewCount: '4567',
      videoCount: '8',
    },
    contentDetails: { relatedPlaylists: { uploads: 'UUexamplechannelid000001' } },
  }, COLLECTED_AT);
  assert.equal(record.sourceId.value, 'UCexamplechannelid000001');
  assert.equal(record.subscriberCount.value, 123000);
  assert.equal(record.subscriberCount.sourceMetric, 'statistics.subscriberCount');
  assert.equal(record.hiddenSubscriberCount.value, false);
  assert.equal(record.uploadsPlaylistId.value, 'UUexamplechannelid000001');
  assert.equal(record.publishedAt.value, '2018-01-02T03:04:05.000Z');
  assert.equal(record.country.value, 'IN');
});

test('hidden subscriber count is not returned as zero', () => {
  const record = normalizeChannel({
    id: 'UCexamplechannelid000002',
    statistics: { hiddenSubscriberCount: true },
  }, COLLECTED_AT);
  assert.equal(record.subscriberCount.availability, 'hidden');
  assert.equal(record.subscriberCount.value, null);
  assert.notEqual(record.subscriberCount.value, 0);
  assert.equal(record.viewCount.availability, 'missing');
  assert.equal(record.viewCount.value, null);
});

test('valid public video parses counts and ISO duration without inventing likes', () => {
  const record = normalizeVideo({
    id: 'abcdefghijk',
    snippet: {
      channelId: 'UCexamplechannelid000001',
      title: 'Fixture',
      description: 'Text',
      publishedAt: '2026-06-01T00:00:00Z',
      categoryId: '27',
      liveBroadcastContent: 'none',
      thumbnails: { high: { url: 'https://example.invalid/frame.jpg' } },
    },
    contentDetails: { duration: 'PT1H2M3S' },
    statistics: { viewCount: '42', commentCount: '0' },
    status: { privacyStatus: 'public', uploadStatus: 'processed' },
  }, COLLECTED_AT);
  assert.equal(record.durationSeconds.value, 3723);
  assert.equal(record.viewCount.value, 42);
  assert.equal(record.commentCount.value, 0);
  assert.equal(record.likeCount.availability, 'missing');
  assert.equal(record.likeCount.value, null);
  assert.equal(record.tags.availability, 'missing');
  assert.equal(record.shorts.availability, 'unsupported');
  assert.equal(record.shorts.inferred, false);
  assert.equal(record.sourceUrl.value, 'https://www.youtube.com/watch?v=abcdefghijk');
});

test('missing comment count and invalid timestamp stay explicit', () => {
  const record = normalizeVideo({
    id: 'abcdefghij0',
    snippet: { publishedAt: 'not-a-date', channelId: 'UCexamplechannelid000001' },
    statistics: { viewCount: '5', likeCount: null },
  }, COLLECTED_AT);
  assert.equal(record.commentCount.availability, 'missing');
  assert.equal(record.likeCount.availability, 'null_from_provider');
  assert.equal(record.likeCount.value, null);
  assert.equal(record.publishedAt.availability, 'invalid');
  assert.equal(record.publishedAt.reason, 'invalid_timestamp');
});

test('ISO durations and duplicates', () => {
  assert.equal(normalizeVideo({ id: 'a', contentDetails: { duration: 'PT45S' } }, COLLECTED_AT).durationSeconds.value, 45);
  assert.equal(normalizeVideo({ id: 'b', contentDetails: { duration: 'PT15M' } }, COLLECTED_AT).durationSeconds.value, 900);
  assert.equal(normalizeVideo({ id: 'c', contentDetails: { duration: '1:30' } }, COLLECTED_AT).durationSeconds.availability, 'invalid');
  const first = normalizeVideo({ id: 'samevideo01' }, COLLECTED_AT);
  const second = normalizeVideo({ id: 'samevideo01' }, COLLECTED_AT);
  const result = dedupeVideos([first, second]);
  assert.equal(result.unique.length, 1);
  assert.equal(result.duplicates.length, 1);
});

test('channel URL shapes', () => {
  assert.deepEqual(parseChannelUrl('https://www.youtube.com/channel/UCexamplechannelid000001'), {
    ok: true,
    filter: 'id',
    value: 'UCexamplechannelid000001',
  });
  assert.equal(parseChannelUrl('https://www.youtube.com/@ExampleHandle').filter, 'forHandle');
  assert.equal(parseChannelUrl('https://www.youtube.com/user/legacyname').filter, 'forUsername');
  assert.equal(parseChannelUrl('https://example.com/channel/UCexamplechannelid000001').ok, false);
  assert.equal(parseChannelUrl('https://www.youtube.com/c/LegacyCustom').reason, 'unsupported_channel_url');
  assert.equal(parseChannelUrl('https://youtu.be/abcdefghijk').ok, false);
});

test('private, deleted, and large counters', () => {
  const privateVideo = normalizeVideo({
    id: 'privatevideo',
    status: { privacyStatus: 'private' },
  }, COLLECTED_AT);
  assert.equal(privateVideo.viewCount.availability, 'unavailable');
  assert.equal(privateVideo.viewCount.value, null);
  const deleted = normalizeVideo({
    id: 'deletedvideo',
    status: { uploadStatus: 'deleted', privacyStatus: 'public' },
    statistics: {},
  }, COLLECTED_AT);
  assert.equal(deleted.viewCount.reason, 'unavailable_video');
  const huge = normalizeVideo({
    id: 'hugevideo001',
    statistics: { viewCount: '9007199254740993' },
  }, COLLECTED_AT);
  assert.equal(huge.viewCount.value, '9007199254740993');
  assert.equal(huge.viewCount.reason, 'preserved_as_string');
});

test('a short duration is not classified as a Short', () => {
  const record = normalizeVideo({
    id: 'shortmaybe01',
    contentDetails: { duration: 'PT20S' },
    snippet: { title: 'Vertical clip' },
  }, COLLECTED_AT);
  assert.equal(record.durationSeconds.value, 20);
  assert.equal(record.shorts.value, null);
  assert.equal(record.shorts.reason, 'no_official_shorts_field');
  assert.equal(record.shorts.inferred, false);
});

test('mocked provider errors do not schedule a retry', () => {
  const cases = [
    [{ status: 400, reason: 'keyInvalid' }, 'invalid_api_key'],
    [{ status: 403, reason: 'accessNotConfigured' }, 'api_not_enabled'],
    [{ status: 403, reason: 'quotaExceeded' }, 'quota_exhausted'],
    [{ status: 403, reason: 'rateLimitExceeded' }, 'rate_limit'],
    [{ status: 503, reason: 'backendError' }, 'temporary_failure'],
  ];
  for (const [error, code] of cases) {
    const classified = classifyApiError(error);
    assert.equal(classified.code, code);
    assert.equal(classified.retry, false);
  }
});

test('documented quota stays in the shared bucket and is not a project measurement', () => {
  const oneChannel = documentedQuota([
    { endpoint: 'channels.list' },
    { endpoint: 'playlistItems.list' },
    { endpoint: 'videos.list' },
  ]);
  assert.equal(oneChannel.sharedUnits, 3);
  assert.equal(oneChannel.searchCalls, 0);
  assert.equal(oneChannel.projectQuota, 'unverified');
  assert.equal(projectedDailyUnits(300, 5).sharedUnits, 630);
  assert.equal(projectedDailyUnits(600, 5).sharedUnits, 1260);
});
