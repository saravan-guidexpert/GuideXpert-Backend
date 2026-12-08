'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const {
  createInstagramAdapter,
  createLiveInstagramAdapter,
  FALLBACK_ACTOR,
  estimateInstagramUsd,
} = require('../services/ugc/providers/instagram/adapter');
const { createYouTubeAdapter, createLiveYouTubeAdapter } = require('../services/ugc/providers/youtube/adapter');
const { assertLiveProviderAllowed, createLiveTransport } = require('../services/ugc/providers/shared/execution');

function succeededRun(id = 'run-1') {
  return { data: { id, status: 'SUCCEEDED', defaultDatasetId: 'data-1', usageTotalUsd: 0.001193 } };
}

test('instagram profile keeps a string id, a private account, and missing statistics', async () => {
  const calls = [];
  const adapter = createInstagramAdapter({
    request: async (options) => {
      calls.push(options);
      if (options.method === 'POST') return { status: 201, body: succeededRun() };
      return {
        status: 200,
        body: [{ id: '44314487500', username: 'example', private: true, followersCount: null, posts: 10, url: 'https://www.instagram.com/example/' }],
      };
    },
  });
  const result = await adapter.resolveAccount('https://www.instagram.com/example/', { maxTotalChargeUsd: 0.1 });
  assert.equal(result.profile.platformAccountId.value, '44314487500');
  assert.equal(typeof result.profile.platformAccountId.value, 'string');
  assert.equal(result.profile.accountVisibility.value, 'private');
  assert.equal(result.profile.followerCount.availability, 'missing');
  assert.equal(result.profile.followerCount.value, null);
  assert.equal(result.profile.contentCount.value, 10);
  assert.equal(result.profile.contentCount.availability, 'present');
  assert.equal(result.profile.badgeVerified.availability, 'missing');
  assert.equal(calls[0].query.maxItems, 1);
  assert.equal(calls[0].query.maxTotalChargeUsd, 0.1);
  assert.equal(calls[0].body.includeContacts, false);
  assert.equal(calls[0].body.includeNestedComments, false);
});

test('instagram content keeps views apart from plays, a real zero, and collaborator ownership', async () => {
  const calls = [];
  const adapter = createInstagramAdapter({
    request: async (options) => {
      calls.push(options);
      if (options.method === 'POST') return { status: 201, body: succeededRun('run-posts') };
      return {
        status: 200,
        body: [
          {
            id: 'post-1',
            shortCode: 'abc',
            type: 'Video',
            productType: 'clips',
            url: 'https://www.instagram.com/reel/abc/',
            ownerId: '999',
            ownerUsername: 'other',
            videoViewCount: 14877,
            videoPlayCount: 10,
            likesCount: 0,
            commentsCount: 2,
            latestComments: [{ text: 'secret comment' }],
            videoUrl: 'https://cdn.example/video.mp4?token=secret',
          },
          { id: 'post-2', type: 'Image', shortCode: 'def', url: 'https://www.instagram.com/p/def/', likesCount: 0 },
        ],
      };
    },
  });
  const page = await adapter.fetchContentPage('https://www.instagram.com/example/', {
    maxTotalChargeUsd: 0.4,
    resultsLimit: 5,
    trackedAccountId: '111',
  });
  const reel = page.content[0];
  assert.equal(reel.viewCount.value, 14877);
  assert.equal(reel.playCount.value, 10);
  assert.equal(reel.viewsAreNotPlays, true);
  assert.equal(reel.likeCount.value, 0);
  assert.equal(reel.likeCount.availability, 'zero');
  assert.equal(reel.collaboratorOwned, true);
  assert.equal(page.content[1].likeCount.availability, 'zero');
  const encoded = JSON.stringify(page);
  assert.equal(encoded.includes('secret comment'), false);
  assert.equal(encoded.includes('video.mp4'), false);
  assert.equal(reel.platformAccountId.value, '999');
  assert.equal(calls[0].body.includeViews, false);
  assert.equal(calls[0].body.includeContacts, false);
  assert.equal(calls[0].body.includeRaw, false);
});

test('instagram preserves a rejected provider response without a second submission', async () => {
  const cases = [
    { status: 400, type: 'invalid-header', message: 'Content-Type header must be "application/json"', code: 'invalid_request' },
    { status: 400, type: 'invalid-input', message: 'Invalid input', code: 'invalid_input' },
    { status: 401, type: 'token-not-found', message: 'bearer secret-token was rejected', code: 'invalid_api_key' },
    { status: 403, type: 'insufficient-permissions', message: 'Not allowed', code: 'authorization_failure' },
    { status: 402, type: 'platform-feature-disabled', message: 'Upgrade at https://console.apify.com/billing', code: 'plan_restriction' },
    { status: 429, type: 'rate-limit-exceeded', message: 'Slow down', code: 'rate_limited' },
    { status: 503, type: 'server-error', message: 'Try again', code: 'temporary_provider_failure' },
  ];
  for (const item of cases) {
    let calls = 0;
    const adapter = createInstagramAdapter({
      request: async () => {
        calls += 1;
        return {
          status: item.status,
          requestId: 'req-123',
          retryAfterMs: item.status === 429 ? 1000 : null,
          body: { error: { type: item.type, message: item.message } },
        };
      },
    });
    await assert.rejects(
      () => adapter.submitRun({ profileUrl: 'https://www.instagram.com/example/', mode: 'profile', maxTotalChargeUsd: 0.1, executionId: 'exec-1' }),
      (err) => {
        assert.equal(err.code, item.code);
        assert.equal(err.httpStatus, item.status);
        assert.equal(err.providerErrorType, item.type);
        assert.equal(err.requestId, 'req-123');
        assert.equal(err.operation, 'instagram_profile');
        assert.equal(err.submission, 'rejected');
        assert.equal(err.retryable, item.status === 429 || item.status === 503);
        assert.equal(String(err.message).includes('secret-token'), false);
        assert.equal(String(err.message).includes('https://'), false);
        return true;
      }
    );
    assert.equal(calls, 1);
  }
});

test('instagram reports pending, failed, and ambiguous runs without a second submission', async () => {
  async function once(status) {
    let calls = 0;
    const adapter = createInstagramAdapter({
      request: async () => {
        calls += 1;
        if (status === 'timeout') {
          const error = new Error('socket timeout');
          error.code = 'timeout';
          throw error;
        }
        return { status: 201, body: { data: { id: 'run', status, defaultDatasetId: 'data' } } };
      },
    });
    const result = await adapter.submitRun({
      profileUrl: 'https://www.instagram.com/example/',
      mode: 'profile',
      maxTotalChargeUsd: 0.1,
    });
    assert.equal(calls, 1);
    return result;
  }
  assert.equal((await once('RUNNING')).outcome, 'pending');
  assert.equal((await once('FAILED')).outcome, 'failed');
  assert.equal((await once('ABORTED')).outcome, 'aborted');
  assert.equal((await once('TIMED-OUT')).outcome, 'timed_out');
  const ambiguous = await once('timeout');
  assert.equal(ambiguous.outcome, 'ambiguous_submission');
  assert.equal(ambiguous.actualChargedUsd, null);
  assert.equal(ambiguous.retryable, false);
});

test('instagram rejects an unbounded charge, an invalid payload, and the fallback actor', async () => {
  const adapter = createInstagramAdapter({
    request: async () => {
      throw new Error('network should not be used');
    },
  });
  await assert.rejects(
    () => adapter.submitRun({ profileUrl: 'https://www.instagram.com/example/', mode: 'content', resultsLimit: 50, maxTotalChargeUsd: 0.1 }),
    (err) => err.code === 'budget_restriction'
  );
  assert.equal(estimateInstagramUsd('profile', 1), 0.001193);
  assert.throws(
    () => createInstagramAdapter({ request: async () => ({}), actorId: FALLBACK_ACTOR }),
    (err) => err.code === 'fallback_disabled'
  );
  const reading = createInstagramAdapter({
    request: async (options) => {
      if (options.method === 'POST') return { status: 201, body: succeededRun() };
      return { status: 200, body: [null] };
    },
  });
  await assert.rejects(
    () => reading.resolveAccount('https://www.instagram.com/example/', { maxTotalChargeUsd: 0.1 }),
    (err) => err.code === 'invalid_provider_response'
  );
});

test('provider execution stays disabled and errors do not reveal a credential', () => {
  const secret = 'super-secret-token';
  assert.throws(() => assertLiveProviderAllowed({ UGC_ENABLED: 'true', UGC_PROVIDER_EXECUTION_ENABLED: 'TRUE' }), (err) => err.code === 'provider_execution_disabled');
  assert.throws(() => createLiveTransport({}), (err) => err.code === 'provider_execution_disabled' && !err.message.includes(secret));
  assert.throws(
    () => createLiveInstagramAdapter({ UGC_ENABLED: 'true', UGC_PROVIDER_EXECUTION_ENABLED: 'true', APIFY_API_TOKEN: secret }),
    (err) => err.code === 'invalid_configuration' && !String(err.message).includes(secret)
  );
  assert.throws(
    () => createLiveYouTubeAdapter({ UGC_ENABLED: 'true', UGC_PROVIDER_EXECUTION_ENABLED: 'true' }),
    (err) => err.code === 'invalid_configuration'
  );
  const source = fs.readFileSync(require.resolve('../services/ugc/providers/youtube/adapter.js'), 'utf8');
  assert.equal(source.includes('search.list'), false);
});

test('youtube resolves a handle, channel id, and username, and leaves a custom URL unresolved', async () => {
  const seen = [];
  const adapter = createYouTubeAdapter({
    request: async (options) => {
      seen.push(options.query);
      return { status: 200, body: { items: [{ id: 'UCaaaaaaaaaaaaaaaaaaaaaa', snippet: { title: 'Example', customUrl: '@example' }, statistics: { subscriberCount: '37100000', hiddenSubscriberCount: false, viewCount: '10', videoCount: '2' }, contentDetails: { relatedPlaylists: { uploads: 'UUaaaaaaaaaaaaaaaaaaaaaa' } } }] } };
    },
  });
  const handle = await adapter.resolveAccount('https://www.youtube.com/@example');
  assert.equal(seen[0].forHandle, '@example');
  assert.equal(handle.profile.platformAccountId.value, 'UCaaaaaaaaaaaaaaaaaaaaaa');
  assert.equal(handle.quota.sharedUnits, 1);
  assert.equal(handle.quota.projectQuota, 'unverified');
  await adapter.resolveAccount(`https://www.youtube.com/channel/UC${'b'.repeat(22)}`);
  assert.equal(seen[1].id, `UC${'b'.repeat(22)}`);
  await adapter.resolveAccount('https://www.youtube.com/user/legacy');
  assert.equal(seen[2].forUsername, 'legacy');
  const custom = await adapter.resolveAccount('https://www.youtube.com/c/Example');
  assert.equal(custom.outcome, 'unresolved');
  assert.equal(seen.length, 3);
});

test('youtube hides a subscriber count, pages uploads, and does not invent a short', async () => {
  const adapter = createYouTubeAdapter({
    request: async (options) => {
      if (options.path.endsWith('/channels')) {
        return { status: 200, body: { items: [{ id: 'UCaaaaaaaaaaaaaaaaaaaaaa', statistics: { hiddenSubscriberCount: true, viewCount: '0', videoCount: '1' }, contentDetails: { relatedPlaylists: { uploads: 'UUaaaaaaaaaaaaaaaaaaaaaa' } }, snippet: { title: 'Hidden' } }] } };
      }
      if (options.path.endsWith('/playlistItems')) {
        return { status: 200, body: { nextPageToken: 'next', items: [{ contentDetails: { videoId: 'video-1' } }, { contentDetails: { videoId: 'video-1' } }, { contentDetails: { videoId: 'missing-1' } }] } };
      }
      return {
        status: 200,
        body: {
          items: [{
            id: 'video-1',
            snippet: { channelId: 'UCaaaaaaaaaaaaaaaaaaaaaa', title: 'Clip', publishedAt: '2026-11-30T00:00:00Z', liveBroadcastContent: 'none' },
            contentDetails: { duration: 'PT37S' },
            statistics: { viewCount: '5', likeCount: '0', commentCount: '0' },
            status: { privacyStatus: 'public' },
          }],
        },
      };
    },
  });
  const channel = await adapter.resolveAccount('https://www.youtube.com/@hidden');
  assert.equal(channel.profile.subscriberCount.availability, 'hidden');
  assert.equal(channel.profile.subscriberCount.value, null);
  assert.equal(channel.profile.totalViews.value, 0);
  assert.equal(channel.profile.totalViews.availability, 'zero');
  const page = await adapter.fetchContentPage({ uploadsPlaylistId: 'UUaaaaaaaaaaaaaaaaaaaaaa', maxResults: 5 });
  assert.equal(page.content.length, 1);
  assert.equal(page.duplicateCount, 1);
  assert.deepEqual(page.missingVideoIds, ['missing-1']);
  assert.equal(page.content[0].commentCount.value, 0);
  assert.equal(page.content[0].commentCount.availability, 'zero');
  assert.equal(page.content[0].contentType.availability, 'unsupported');
  assert.equal(page.content[0].durationSeconds.value, 37);
  assert.equal(page.pagination.nextPageToken, 'next');
  assert.equal(page.quota.sharedUnits, 2);
  assert.equal(page.quota.searchCalls, 0);
});

test('youtube quota exhaustion is not retried and a missing statistic stays missing', async () => {
  const adapter = createYouTubeAdapter({
    request: async () => ({
      status: 403,
      body: { error: { message: 'quota', errors: [{ reason: 'quotaExceeded' }] } },
    }),
  });
  await assert.rejects(
    () => adapter.resolveAccount('https://www.youtube.com/@example'),
    (err) => err.code === 'quota_exhausted' && err.retryable === false
  );
  const reader = createYouTubeAdapter({
    request: async (options) => {
      if (options.path.endsWith('/playlistItems')) {
        return { status: 200, body: { items: [{ contentDetails: { videoId: 'video-2' } }] } };
      }
      return { status: 200, body: { items: [{ id: 'video-2', snippet: { title: 'No stats', channelId: 'UCaaaaaaaaaaaaaaaaaaaaaa' }, contentDetails: { duration: 'PT1M' } }] } };
    },
  });
  const page = await reader.fetchContentPage({ uploadsPlaylistId: 'UUaaaaaaaaaaaaaaaaaaaaaa', maxResults: 1 });
  assert.equal(page.content[0].viewCount.availability, 'missing');
  assert.equal(page.content[0].viewCount.value, null);
});

test('YouTube resolves official category labels and preserves an unavailable category', async () => {
  const adapter = createYouTubeAdapter({
    request: async ({ path, query }) => {
      assert.equal(path, '/youtube/v3/videoCategories');
      return {
        status: 200,
        body: { items: query.id === '27' ? [{ id: '27', snippet: { title: 'Education' } }] : [] },
      };
    },
  });
  const available = await adapter.fetchCategory('27');
  assert.equal(available.label, 'Education');
  assert.equal(available.source, 'youtube');
  assert.equal((await adapter.fetchCategory('99')).status, 'unavailable');
  await assert.rejects(adapter.fetchCategory('../bad'), { code: 'invalid_configuration' });
});
