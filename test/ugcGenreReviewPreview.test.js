'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { permittedPermalink, permittedThumbnail, storedReviewPreview } = require('../services/ugc/classification/reviewPreview');

const NOW = new Date('2026-12-04T00:00:00.000Z');
const FUTURE = Math.floor(Date.UTC(2030, 0, 1) / 1000).toString(16);
const PAST = Math.floor(Date.UTC(2020, 0, 1) / 1000).toString(16);

describe('genre review original content preview', () => {
  test('permalinks stay on the stored canonical URL and reject anything else', () => {
    assert.equal(permittedPermalink('https://www.instagram.com/reel/DaK8b0FOpqF/'), 'https://www.instagram.com/reel/DaK8b0FOpqF/');
    assert.equal(permittedPermalink('https://www.instagram.com/p/CAROUSEL1/'), 'https://www.instagram.com/p/CAROUSEL1/');
    assert.equal(permittedPermalink('https://m.instagram.com/reel/DaK8b0FOpqF/?igsh=tracking'), 'https://www.instagram.com/reel/DaK8b0FOpqF/');
    assert.equal(permittedPermalink('https://www.youtube.com/watch?v=abcdefghijk'), 'https://www.youtube.com/watch?v=abcdefghijk');
    assert.equal(permittedPermalink('https://youtu.be/abcdefghijk'), 'https://www.youtube.com/watch?v=abcdefghijk');
    assert.equal(permittedPermalink('http://www.instagram.com/reel/DaK8b0FOpqF/'), null);
    assert.equal(permittedPermalink('https://user:pass@www.instagram.com/reel/DaK8b0FOpqF/'), null);
    assert.equal(permittedPermalink('https://evil.example/reel/DaK8b0FOpqF/'), null);
    assert.equal(permittedPermalink('https://www.instagram.com.evil.com/reel/DaK8b0FOpqF/'), null);
    assert.equal(permittedPermalink('javascript:alert(1)'), null);
    assert.equal(permittedPermalink('6740aabbccddeeff00112233'), null);
  });

  test('thumbnails allow stored image hosts and drop expired or video URLs', () => {
    const live = permittedThumbnail(`https://scontent.cdninstagram.com/v/t51.reel.jpg?oe=${FUTURE}`, NOW);
    assert.equal(live.availability, 'present');
    assert.match(live.url, /t51\.reel\.jpg/);
    const expired = permittedThumbnail(`https://scontent.cdninstagram.com/v/t51.old.jpg?oe=${PAST}`, NOW);
    assert.deepEqual(expired, { url: null, availability: 'expired' });
    const video = permittedThumbnail(`https://scontent.cdninstagram.com/v/secret-video.mp4?oe=${FUTURE}`, NOW);
    assert.equal(video.url, null);
    assert.equal(video.availability, 'unavailable');
    const youtube = permittedThumbnail('https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg', NOW);
    assert.equal(youtube.availability, 'present');
    assert.equal(permittedThumbnail('https://www.instagram.com/reel/DaK8b0FOpqF/', NOW).url, null);
  });

  test('a preview copies only the matched stored fields', () => {
    const contentId = '6740aabbccddeeff00112233';
    const preview = storedReviewPreview({
      _id: contentId,
      platformContentId: 'DaK8b0FOpqF',
      permalink: { value: 'https://www.instagram.com/reel/DaK8b0FOpqF/', availability: 'present' },
      caption: { value: 'Campus walk #Campus #Friends #Campus', availability: 'present' },
      publishedAt: new Date('2026-12-01T08:00:00.000Z'),
      publishedAtAvailability: 'present',
      durationSeconds: { value: 61, availability: 'present' },
    }, {
      creators: [{ displayName: 'Ada', username: 'ada' }],
      snapshot: {
        likeCount: { value: 15, availability: 'present' },
        commentCount: { value: 0, availability: 'zero' },
        viewCount: { value: null, availability: 'missing' },
      },
      executionItem: {
        platformContentId: { value: 'DaK8b0FOpqF', availability: 'present' },
        thumbnailUrl: { value: `https://scontent.cdninstagram.com/v/t51.reel.jpg?oe=${FUTURE}`, availability: 'present' },
        carouselSlides: [
          `https://scontent.cdninstagram.com/v/t51.slide.jpg?oe=${FUTURE}`,
          `https://scontent.cdninstagram.com/v/secret-video.mp4?oe=${FUTURE}`,
        ],
        videoUrl: { value: 'https://scontent.cdninstagram.com/v/secret-video.mp4', availability: 'present' },
        mediaHandoff: { ciphertext: 'cipher-do-not-leak', iv: 'iv', authTag: 'tag' },
      },
    }, NOW);

    assert.equal(preview.permalink, 'https://www.instagram.com/reel/DaK8b0FOpqF/');
    assert.equal(preview.permalink.includes(contentId), false);
    assert.equal(preview.publishedAt, '2026-12-01T08:00:00.000Z');
    assert.equal(preview.durationSeconds, 61);
    assert.deepEqual(preview.hashtags, ['#Campus', '#Friends']);
    assert.deepEqual(preview.likes, { value: 15, availability: 'present' });
    assert.deepEqual(preview.comments, { value: 0, availability: 'zero' });
    assert.deepEqual(preview.views, { value: null, availability: 'missing' });
    assert.equal(preview.thumbnail.availability, 'present');
    assert.deepEqual(preview.carouselThumbnails, [`https://scontent.cdninstagram.com/v/t51.slide.jpg?oe=${FUTURE}`]);
    assert.deepEqual(preview.creators, [{ displayName: 'Ada', username: 'ada' }]);
    const serialized = JSON.stringify(preview);
    assert.equal(serialized.includes('secret-video'), false);
    assert.equal(serialized.includes('cipher-do-not-leak'), false);
    assert.equal(serialized.includes('videoUrl'), false);
    assert.equal(serialized.includes('mediaHandoff'), false);
  });

  test('a missing permalink is not rebuilt from the content id', () => {
    const preview = storedReviewPreview({
      _id: '6740aabbccddeeff00112233',
      platformContentId: 'DaK8b0FOpqF',
      permalink: { value: null, availability: 'missing' },
      caption: { value: null, availability: 'missing' },
      publishedAtAvailability: 'missing',
      durationSeconds: { value: null, availability: 'missing' },
    }, {}, NOW);
    assert.equal(preview.permalink, null);
    assert.equal(preview.thumbnail.availability, 'missing');
    assert.deepEqual(preview.carouselThumbnails, []);
    assert.equal(JSON.stringify(preview).includes('6740aabbccddeeff00112233'), false);
    assert.equal(JSON.stringify(preview).includes('instagram.com'), false);
  });
});
