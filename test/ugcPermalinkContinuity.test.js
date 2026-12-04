'use strict';

const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');
const UgcCreator = require('../models/UgcCreator');
const UgcCreatorAccount = require('../models/UgcCreatorAccount');
const UgcProviderExecution = require('../models/UgcProviderExecution');
const UgcContent = require('../models/UgcContent');
const UgcContentAssociation = require('../models/UgcContentAssociation');
const UgcContentMetricSnapshot = require('../models/UgcContentMetricSnapshot');
const UgcContentClassification = require('../models/UgcContentClassification');
const UgcMediaHandoff = require('../models/UgcMediaHandoff');
const UgcBudgetDay = require('../models/UgcBudgetDay');
const { presentInstagramItem } = require('../services/ugc/normalizers/instagram');
const { presentVideos } = require('../services/ugc/normalizers/youtube');
const { persistContentItem } = require('../services/ugc/persistence/ingest');
const {
  instagramShortcodeFromMediaId,
  validatePermalink,
  reconstructPermalink,
  resolvePermalink,
  publicPermalink,
} = require('../services/ugc/permalink');
const { auditPermalinks } = require('../services/ugc/permalink/audit');
const { planReconciliation, applyReconciliation } = require('../services/ugc/permalink/reconcile');
const { readContentLibrary, readContentAnalytics, readAccountAnalytics } = require('../services/ugc/analytics');
const { assembleComparisonEvidence } = require('../services/ugc/comparison/ai/evidence');
const { supportingContentFor } = require('../services/ugc/comparison/ai/lifecycle');

const OBSERVED = '2026-11-30T16:13:45.000Z';
const LATER = '2026-12-02T10:00:00.000Z';
const EARLIER = '2026-11-01T10:00:00.000Z';
const OWNER_ID = '44314487500';
const YOUTUBE_CHANNEL = 'UCNApqoVYJbYSrni4YsbXzyQ';

// Real media id / shortcode pairs read from the stored production content.
const PAIRS = {
  carousel: { id: '3941108712640382891', code: 'DaxoX5GIIer' },
  image: { id: '3938121287152486105', code: 'DanBHITIMbZ' },
  video: { id: '3884461590116686563', code: 'DXoYTxGjdrj' },
  second: { id: '3852770523017738323', code: 'DV3ymC5kXhT' },
  reel: { id: '3930219418973018757', code: 'DaK8b0FOpqF' },
};

function metric(availability, value = null) {
  return { value, availability };
}

describe('permalink rules', () => {
  test('derives each stored shortcode from its media id', () => {
    for (const pair of Object.values(PAIRS)) {
      assert.equal(instagramShortcodeFromMediaId(pair.id), pair.code);
    }
    assert.equal(instagramShortcodeFromMediaId('3941108712640382891_44314487500'), PAIRS.carousel.code);
    assert.equal(instagramShortcodeFromMediaId('not-a-number'), null);
    assert.equal(instagramShortcodeFromMediaId('0'), null);
    assert.equal(instagramShortcodeFromMediaId('6b0d9c7f6485dc04190f76c6'), null);
  });

  test('accepts and canonicalizes only official item pages', () => {
    const cases = [
      ['https://www.instagram.com/reel/DaK8b0FOpqF/?igsh=abc#x', 'https://www.instagram.com/reel/DaK8b0FOpqF/'],
      ['https://instagram.com/p/DaxoX5GIIer', 'https://www.instagram.com/p/DaxoX5GIIer/'],
      ['https://m.instagram.com/reel/DaK8b0FOpqF/', 'https://www.instagram.com/reel/DaK8b0FOpqF/'],
      ['https://www.instagram.com/reels/DaK8b0FOpqF/', 'https://www.instagram.com/reel/DaK8b0FOpqF/'],
      ['https://www.instagram.com/someone/p/DaxoX5GIIer/', 'https://www.instagram.com/p/DaxoX5GIIer/'],
      ['https://www.instagram.com/tv/DaxoX5GIIer/', 'https://www.instagram.com/tv/DaxoX5GIIer/'],
      ['https://www.youtube.com/watch?v=pI9BrrQ5S2w&list=PL1&t=9', 'https://www.youtube.com/watch?v=pI9BrrQ5S2w'],
      ['https://m.youtube.com/watch?v=pI9BrrQ5S2w', 'https://www.youtube.com/watch?v=pI9BrrQ5S2w'],
      ['https://youtu.be/pI9BrrQ5S2w?si=zzz', 'https://www.youtube.com/watch?v=pI9BrrQ5S2w'],
      ['https://www.youtube.com/shorts/pI9BrrQ5S2w', 'https://www.youtube.com/shorts/pI9BrrQ5S2w'],
    ];
    for (const [input, expected] of cases) {
      const checked = validatePermalink(input);
      assert.equal(checked.ok, true, input);
      assert.equal(checked.url, expected, input);
    }
  });

  test('rejects unsafe, foreign, malformed and mismatched links', () => {
    const rejected = [
      ['http://www.instagram.com/reel/DaK8b0FOpqF/', 'https_required'],
      ['https://user:pass@www.instagram.com/reel/DaK8b0FOpqF/', 'credentials_not_allowed'],
      ['https://www.instagram.com:8443/reel/DaK8b0FOpqF/', 'port_not_allowed'],
      ['https://evil.example/reel/DaK8b0FOpqF/', 'host_not_allowed'],
      ['https://www.instagram.com.evil.com/reel/DaK8b0FOpqF/', 'host_not_allowed'],
      ['https://notinstagram.com/p/DaxoX5GIIer/', 'host_not_allowed'],
      ['https://www.instagram.com/someone/', 'unsupported_path'],
      ['https://www.instagram.com/explore/tags/x/', 'unsupported_path'],
      ['https://www.instagram.com/stories/someone/1/', 'unsupported_path'],
      ['https://www.youtube.com/channel/UCNApqoVYJbYSrni4YsbXzyQ', 'unsupported_path'],
      ['https://www.youtube.com/watch?v=short', 'unsupported_path'],
      ['https://www.youtube.com/watch', 'unsupported_path'],
      ['javascript:alert(1)', 'https_required'],
      ['data:text/html,<script>', 'https_required'],
      ['not a url', 'invalid_url'],
      ['6b0d9c7f6485dc04190f76c6', 'invalid_url'],
      ['', 'not_a_string'],
      [null, 'not_a_string'],
      [{ value: 'https://www.instagram.com/p/DaxoX5GIIer/' }, 'not_a_string'],
      [`https://www.instagram.com/p/${'a'.repeat(400)}/`, 'too_long'],
    ];
    for (const [input, code] of rejected) {
      const checked = validatePermalink(input);
      assert.equal(checked.ok, false, String(input));
      assert.equal(checked.code, code, String(input));
    }
    assert.equal(validatePermalink('https://www.youtube.com/watch?v=pI9BrrQ5S2w', { platform: 'instagram' }).code, 'platform_mismatch');
    assert.equal(validatePermalink('https://www.instagram.com/p/DaxoX5GIIer/', { platform: 'youtube' }).code, 'platform_mismatch');
    assert.equal(
      validatePermalink('https://www.instagram.com/p/DaxoX5GIIer/', { platform: 'instagram', platformContentId: PAIRS.image.id }).code,
      'identity_mismatch',
    );
    assert.equal(
      validatePermalink('https://www.youtube.com/watch?v=pI9BrrQ5S2w', { platform: 'youtube', platformContentId: 'yYE-2GsehjQ' }).code,
      'identity_mismatch',
    );
    assert.equal(
      validatePermalink('https://www.instagram.com/p/DaxoX5GIIer/', { platform: 'instagram', platformContentId: PAIRS.carousel.id }).ok,
      true,
    );
  });

  test('rebuilds only from a verified identifier and never from a database id', () => {
    assert.deepEqual(
      reconstructPermalink({ platform: 'instagram', platformContentId: PAIRS.reel.id, contentType: 'reel' }),
      { url: 'https://www.instagram.com/reel/DaK8b0FOpqF/', source: 'media_id' },
    );
    assert.deepEqual(
      reconstructPermalink({ platform: 'instagram', platformContentId: PAIRS.carousel.id, contentType: 'carousel' }),
      { url: 'https://www.instagram.com/p/DaxoX5GIIer/', source: 'media_id' },
    );
    assert.deepEqual(
      reconstructPermalink({ platform: 'instagram', platformContentId: PAIRS.reel.id, contentType: 'reel', shortCode: PAIRS.reel.code }),
      { url: 'https://www.instagram.com/reel/DaK8b0FOpqF/', source: 'shortcode' },
    );
    assert.equal(
      reconstructPermalink({ platform: 'instagram', platformContentId: PAIRS.reel.id, contentType: 'reel', shortCode: 'DaxoX5GIIer' }),
      null,
      'a shortcode that disagrees with the media id is not trusted',
    );
    assert.deepEqual(
      reconstructPermalink({ platform: 'youtube', platformContentId: 'pI9BrrQ5S2w' }),
      { url: 'https://www.youtube.com/watch?v=pI9BrrQ5S2w', source: 'video_id' },
    );
    const objectId = String(new mongoose.Types.ObjectId());
    assert.equal(reconstructPermalink({ platform: 'instagram', platformContentId: objectId, contentType: 'reel' }), null);
    assert.equal(reconstructPermalink({ platform: 'youtube', platformContentId: objectId }), null);
    assert.equal(reconstructPermalink({ platform: 'instagram', platformContentId: '' }), null);
    assert.equal(reconstructPermalink({ platform: 'facebook', platformContentId: PAIRS.reel.id }), null);
  });

  test('the provider link wins, then a rebuilt link, then an explicit unavailable state', () => {
    const provided = resolvePermalink({
      platform: 'instagram',
      platformContentId: PAIRS.reel.id,
      contentType: 'reel',
      provided: metric('present', 'https://www.instagram.com/reel/DaK8b0FOpqF/?igsh=1'),
    });
    assert.deepEqual(provided.metric, { value: 'https://www.instagram.com/reel/DaK8b0FOpqF/', availability: 'present' });
    assert.equal(provided.source, 'provider');
    const rejectedThenRebuilt = resolvePermalink({
      platform: 'instagram',
      platformContentId: PAIRS.reel.id,
      contentType: 'reel',
      provided: metric('present', 'https://evil.example/reel/DaK8b0FOpqF/'),
    });
    assert.equal(rejectedThenRebuilt.metric.value, 'https://www.instagram.com/reel/DaK8b0FOpqF/');
    assert.equal(rejectedThenRebuilt.source, 'media_id');
    assert.equal(rejectedThenRebuilt.rejection, 'host_not_allowed');
    const none = resolvePermalink({ platform: 'instagram', platformContentId: 'opaque-id', contentType: 'reel', provided: metric('missing') });
    assert.deepEqual(none.metric, { value: null, availability: 'missing' });
    assert.equal(none.source, null);
    const unsupported = resolvePermalink({ platform: 'instagram', platformContentId: 'opaque-id', provided: metric('unsupported') });
    assert.equal(unsupported.metric.availability, 'unsupported');
  });

  test('the admin projection re-validates the stored value for the same item', () => {
    const content = { platform: 'instagram', platformContentId: PAIRS.carousel.id };
    assert.deepEqual(
      publicPermalink(metric('present', 'https://www.instagram.com/p/DaxoX5GIIer/'), content),
      { value: 'https://www.instagram.com/p/DaxoX5GIIer/', availability: 'present' },
    );
    assert.deepEqual(
      publicPermalink(metric('present', 'https://www.instagram.com/p/DanBHITIMbZ/'), content),
      { value: null, availability: 'missing' },
    );
    assert.deepEqual(publicPermalink(metric('present', 'javascript:alert(1)'), content), { value: null, availability: 'missing' });
    assert.deepEqual(publicPermalink(metric('hidden'), content), { value: null, availability: 'hidden' });
    assert.deepEqual(publicPermalink(undefined, content), { value: null, availability: 'missing' });
  });

  test('the permalink module never touches the media handoff or a provider', () => {
    const source = fs.readFileSync(path.join(__dirname, '../services/ugc/permalink/index.js'), 'utf8');
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(code, /handoff|apify|fetch|require\(|mongoose|process\.env/i);
  });
});

describe('permalink persistence, reconciliation and reads', { timeout: 240000, concurrency: 1 }, () => {
  let mongo;
  let adminId;
  let realFetch;
  let fetchCalls;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_permalink_continuity' });
    adminId = new mongoose.Types.ObjectId();
    realFetch = global.fetch;
  });

  after(async () => {
    global.fetch = realFetch;
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  beforeEach(async () => {
    await Promise.all([
      UgcCreator.deleteMany({}),
      UgcCreatorAccount.deleteMany({}),
      UgcProviderExecution.deleteMany({}),
      UgcContent.deleteMany({}),
      UgcContentAssociation.deleteMany({}),
      UgcContentMetricSnapshot.deleteMany({}),
      UgcContentClassification.deleteMany({}),
      UgcMediaHandoff.deleteMany({}),
      UgcBudgetDay.deleteMany({}),
    ]);
    fetchCalls = [];
    global.fetch = (...args) => {
      fetchCalls.push(String(args[0]));
      throw new Error('network access is not allowed in this test');
    };
  });

  async function verifiedAccount(platform, platformAccountId, key, creatorName) {
    const creator = await UgcCreator.create({
      displayName: creatorName || key,
      status: 'active',
      createdBy: adminId,
      updatedBy: adminId,
    });
    const account = await UgcCreatorAccount.create({
      creatorId: creator._id,
      platform,
      platformAccountId,
      handle: key,
      canonicalProfileUrl: platform === 'instagram' ? `https://www.instagram.com/${key}/` : `https://www.youtube.com/channel/${platformAccountId}`,
      normalizedAccountKey: `${platform}:id:${key}`,
      identityStatus: 'verified',
      status: 'active',
      createdBy: adminId,
      updatedBy: adminId,
    });
    return { creator, account };
  }

  async function execution(account, operation, extra = {}) {
    return UgcProviderExecution.create({
      creatorId: account.creatorId,
      accountId: account._id,
      platform: account.platform,
      provider: account.platform === 'instagram' ? 'instagram-data-api/instagram-scraper' : 'youtube-data-api-v3',
      operation,
      idempotencyKey: new mongoose.Types.ObjectId().toString(),
      status: 'succeeded',
      estimatedUsd: 0.001,
      reservedUsd: 0,
      actualUsd: null,
      maxApprovedUsd: 0.1,
      chargeState: 'unknown',
      budgetStatus: 'none',
      estimatedQuotaUnits: 0,
      request: { profileUrl: account.canonicalProfileUrl, trackedAccountId: account.platformAccountId },
      result: extra.result || null,
      createdBy: adminId,
      updatedBy: adminId,
    });
  }

  async function instagramItem(raw) {
    const presented = await presentInstagramItem(raw, 'instagram-data-api/instagram-scraper', OBSERVED, { runId: 'run' });
    assert.equal(presented.ok, true);
    return presented.content;
  }

  async function ingest(account, exec, content, observedAt = OBSERVED) {
    const saved = await persistContentItem({ accountId: account._id, sourceExecutionId: exec._id, observedAt, content });
    assert.equal(saved.ok, true, JSON.stringify(saved));
    return saved;
  }

  function instagramRaw(pair, extra = {}) {
    return {
      id: pair.id,
      type: 'Sidecar',
      ownerId: OWNER_ID,
      ownerUsername: 'owner',
      url: `https://www.instagram.com/p/${pair.code}/`,
      timestamp: '2026-07-14T13:46:31.000Z',
      likes: 89,
      comments: 2,
      ...extra,
    };
  }

  async function stored(platformContentId) {
    return UgcContent.findOne({ platformContentId }).lean();
  }

  test('every content type keeps its canonical permalink, whatever its classification state', async () => {
    const { account } = await verifiedAccount('instagram', OWNER_ID, 'owner');
    const exec = await execution(account, 'instagram_content');
    await ingest(account, exec, await instagramItem(instagramRaw(PAIRS.carousel)));
    await ingest(account, exec, await instagramItem(instagramRaw(PAIRS.image, { type: 'Image', url: `https://www.instagram.com/p/${PAIRS.image.code}/` })));
    await ingest(account, exec, await instagramItem(instagramRaw(PAIRS.video, { type: 'Video', url: `https://www.instagram.com/p/${PAIRS.video.code}/` })));
    await ingest(account, exec, await instagramItem(instagramRaw(PAIRS.reel, { type: 'Video', productType: 'clips', url: `https://www.instagram.com/reel/${PAIRS.reel.code}/` })));
    const youtubeAccount = (await verifiedAccount('youtube', YOUTUBE_CHANNEL, 'aditya')).account;
    const youtubeExec = await execution(youtubeAccount, 'youtube_metadata');
    const video = presentVideos([{
      id: 'pI9BrrQ5S2w',
      snippet: { channelId: YOUTUBE_CHANNEL, title: 'Sample', description: 'D', publishedAt: '2026-11-30T13:00:19.000Z' },
      contentDetails: { duration: 'PT36S' },
      statistics: { viewCount: '2540', commentCount: '0' },
    }], OBSERVED).videos[0];
    await ingest(youtubeAccount, youtubeExec, video);

    const expected = [
      [PAIRS.carousel.id, 'carousel', `https://www.instagram.com/p/${PAIRS.carousel.code}/`],
      [PAIRS.image.id, 'image', `https://www.instagram.com/p/${PAIRS.image.code}/`],
      [PAIRS.video.id, 'video', `https://www.instagram.com/p/${PAIRS.video.code}/`],
      [PAIRS.reel.id, 'reel', `https://www.instagram.com/reel/${PAIRS.reel.code}/`],
      ['pI9BrrQ5S2w', 'video', 'https://www.youtube.com/watch?v=pI9BrrQ5S2w'],
    ];
    for (const [id, type, url] of expected) {
      const row = await stored(id);
      assert.equal(row.contentType, type, id);
      assert.equal(row.permalink.availability, 'present', id);
      assert.equal(row.permalink.value, url, id);
      assert.equal(row.permalinkSource, 'provider', id);
      assert.equal(row.fieldAvailability.permalink, 'present', id);
      assert.equal(row.permalink.value.includes(String(row._id)), false, 'never built from a database id');
    }
    assert.equal(await UgcContentClassification.countDocuments(), 0, 'no classification exists, links are still stored');
    assert.equal(await UgcMediaHandoff.countDocuments({}) >= 0, true);
    for (const row of await UgcContent.find().lean()) {
      assert.equal(JSON.stringify(row).includes('videoUrl'), false);
    }
    assert.deepEqual(fetchCalls, []);
  });

  test('a missing or wrong provider link is rebuilt from a verified identifier, otherwise marked unavailable', async () => {
    const { account } = await verifiedAccount('instagram', OWNER_ID, 'owner');
    const exec = await execution(account, 'instagram_content');
    const noUrl = instagramRaw(PAIRS.carousel);
    delete noUrl.url;
    await ingest(account, exec, await instagramItem(noUrl));
    const withShort = instagramRaw(PAIRS.reel, { type: 'Video', productType: 'clips', shortCode: PAIRS.reel.code });
    delete withShort.url;
    await ingest(account, exec, await instagramItem(withShort));
    await ingest(account, exec, await instagramItem(instagramRaw(PAIRS.image, { type: 'Image', url: `https://www.instagram.com/p/${PAIRS.carousel.code}/` })));
    await ingest(account, exec, await instagramItem(instagramRaw({ id: 'opaque-legacy-id', code: 'x' }, { url: null, type: 'Image' })));

    const carousel = await stored(PAIRS.carousel.id);
    assert.equal(carousel.permalink.value, `https://www.instagram.com/p/${PAIRS.carousel.code}/`);
    assert.equal(carousel.permalinkSource, 'media_id');
    const reel = await stored(PAIRS.reel.id);
    assert.equal(reel.permalink.value, `https://www.instagram.com/reel/${PAIRS.reel.code}/`);
    assert.equal(reel.permalinkSource, 'shortcode');
    const mismatched = await stored(PAIRS.image.id);
    assert.equal(mismatched.permalink.value, `https://www.instagram.com/p/${PAIRS.image.code}/`, 'a link to another item is replaced by the verified one');
    assert.equal(mismatched.permalinkSource, 'media_id');
    const opaque = await stored('opaque-legacy-id');
    assert.equal(opaque.permalink.availability, 'missing');
    assert.equal(opaque.permalink.value, null);
    assert.equal(opaque.permalinkSource, null);
    assert.equal(opaque.fieldAvailability.permalink, 'missing');
  });

  test('sync updates metrics and timestamps but never erases or downgrades a stored permalink', async () => {
    const { account } = await verifiedAccount('instagram', OWNER_ID, 'owner');
    const exec1 = await execution(account, 'instagram_content');
    const url = `https://www.instagram.com/p/${PAIRS.carousel.code}/`;
    await ingest(account, exec1, await instagramItem(instagramRaw(PAIRS.carousel, { caption: 'first caption' })));
    assert.equal((await stored(PAIRS.carousel.id)).permalink.value, url);

    const variants = [
      ['omitted', (raw) => { delete raw.url; }],
      ['empty', (raw) => { raw.url = ''; }],
      ['null', (raw) => { raw.url = null; }],
      ['script', (raw) => { raw.url = 'javascript:alert(1)'; }],
      ['foreign host', (raw) => { raw.url = `https://evil.example/p/${PAIRS.carousel.code}/`; }],
      ['another item', (raw) => { raw.url = `https://www.instagram.com/p/${PAIRS.image.code}/`; }],
    ];
    let day = 3;
    for (const [name, mutate] of variants) {
      const raw = instagramRaw(PAIRS.carousel, { caption: `caption ${name}`, likes: 100 + day });
      mutate(raw);
      const exec = await execution(account, 'instagram_content');
      const at = `2026-12-0${day}T10:00:00.000Z`;
      day += 1;
      await ingest(account, exec, await instagramItem(raw), at);
      const row = await stored(PAIRS.carousel.id);
      assert.equal(row.permalink.availability, 'present', name);
      assert.equal(row.permalink.value, url, name);
      assert.equal(new Date(row.lastObservedAt).toISOString(), at, `${name}: timestamp updates`);
      assert.equal(row.caption.value, `caption ${name}`, `${name}: caption updates`);
    }
    assert.equal(await UgcContent.countDocuments(), 1);
    assert.equal(await UgcContentMetricSnapshot.countDocuments(), variants.length + 1);

    // An older observation never rewrites a usable link.
    const execOld = await execution(account, 'instagram_content');
    await ingest(account, execOld, await instagramItem(instagramRaw(PAIRS.carousel, { url: `https://www.instagram.com/reel/${PAIRS.carousel.code}/` })), EARLIER);
    assert.equal((await stored(PAIRS.carousel.id)).permalink.value, url);

    // A valid replacement from the newest provider observation is accepted.
    const execNew = await execution(account, 'instagram_content');
    await ingest(account, execNew, await instagramItem(instagramRaw(PAIRS.carousel, { url: `https://www.instagram.com/reel/${PAIRS.carousel.code}/?igsh=1` })), '2026-12-20T10:00:00.000Z');
    const replaced = await stored(PAIRS.carousel.id);
    assert.equal(replaced.permalink.value, `https://www.instagram.com/reel/${PAIRS.carousel.code}/`);
    assert.equal(replaced.permalinkSource, 'provider');

    // A later omission, which can only be rebuilt, does not displace the provider link.
    const execOmit = await execution(account, 'instagram_content');
    const omitted = instagramRaw(PAIRS.carousel);
    delete omitted.url;
    await ingest(account, execOmit, await instagramItem(omitted), '2026-12-25T10:00:00.000Z');
    assert.equal((await stored(PAIRS.carousel.id)).permalink.value, `https://www.instagram.com/reel/${PAIRS.carousel.code}/`);
    assert.deepEqual(fetchCalls, []);
  });

  test('a stored link that no longer validates is repaired by the next valid observation', async () => {
    const { account } = await verifiedAccount('instagram', OWNER_ID, 'owner');
    const exec = await execution(account, 'instagram_content');
    await ingest(account, exec, await instagramItem(instagramRaw(PAIRS.carousel)));
    await UgcContent.updateOne(
      { platformContentId: PAIRS.carousel.id },
      { $set: { permalink: { value: 'https://evil.example/x', availability: 'present' }, permalinkSource: null } },
    );
    const exec2 = await execution(account, 'instagram_content');
    const omitted = instagramRaw(PAIRS.carousel);
    delete omitted.url;
    await ingest(account, exec2, await instagramItem(omitted), EARLIER);
    const row = await stored(PAIRS.carousel.id);
    assert.equal(row.permalink.value, `https://www.instagram.com/p/${PAIRS.carousel.code}/`);
    assert.equal(row.permalinkSource, 'media_id');
  });

  test('one content row and one link per item, with collaborator attribution kept', async () => {
    const owner = await verifiedAccount('instagram', OWNER_ID, 'owner');
    const other = await verifiedAccount('instagram', '111222333', 'other');
    const ownerExec = await execution(owner.account, 'instagram_content');
    const otherExec = await execution(other.account, 'instagram_content');
    const reel = await instagramItem(instagramRaw(PAIRS.reel, { type: 'Video', productType: 'clips', url: `https://www.instagram.com/reel/${PAIRS.reel.code}/` }));
    await ingest(owner.account, ownerExec, reel);
    await ingest(other.account, otherExec, reel, LATER);
    await ingest(owner.account, ownerExec, reel);
    assert.equal(await UgcContent.countDocuments(), 1);
    const associations = await UgcContentAssociation.find().lean();
    assert.equal(associations.length, 2);
    assert.deepEqual(associations.map((row) => row.relationship).sort(), ['collaborator', 'owned']);
    assert.equal((await stored(PAIRS.reel.id)).permalink.value, `https://www.instagram.com/reel/${PAIRS.reel.code}/`);
    const ownerLibrary = await readContentLibrary({ creatorId: String(owner.creator._id) });
    const otherLibrary = await readContentLibrary({ creatorId: String(other.creator._id) });
    assert.equal(ownerLibrary.content.items[0].permalink.value, `https://www.instagram.com/reel/${PAIRS.reel.code}/`);
    assert.equal(otherLibrary.content.items[0].permalink.value, `https://www.instagram.com/reel/${PAIRS.reel.code}/`);
    assert.equal(otherLibrary.content.items[0].relationship, 'collaborator');
  });

  test('each influencer exposes the right links on every admin read, without any provider activity', async () => {
    const ada = await verifiedAccount('instagram', OWNER_ID, 'ada', 'Ada');
    const bea = await verifiedAccount('youtube', YOUTUBE_CHANNEL, 'bea', 'Bea');
    const adaExec = await execution(ada.account, 'instagram_content');
    const beaExec = await execution(bea.account, 'youtube_metadata');
    const carousel = await instagramItem(instagramRaw(PAIRS.carousel));
    const reel = await instagramItem(instagramRaw(PAIRS.reel, { type: 'Video', productType: 'clips', url: `https://www.instagram.com/reel/${PAIRS.reel.code}/` }));
    await ingest(ada.account, adaExec, carousel);
    await ingest(ada.account, adaExec, reel);
    const video = presentVideos([{
      id: 'pI9BrrQ5S2w',
      snippet: { channelId: YOUTUBE_CHANNEL, title: 'Sample', description: 'D', publishedAt: '2026-11-30T13:00:19.000Z' },
      contentDetails: { duration: 'PT36S' },
      statistics: { viewCount: '2540', likeCount: '5', commentCount: '1' },
    }], OBSERVED).videos[0];
    await ingest(bea.account, beaExec, video);
    const future = Math.floor(Date.UTC(2031, 0, 1) / 1000).toString(16);
    await UgcProviderExecution.updateOne({ _id: adaExec._id }, {
      $set: {
        result: {
          content: [{
            platformContentId: { value: PAIRS.carousel.id, availability: 'present' },
            contentUrl: { value: `https://www.instagram.com/p/${PAIRS.carousel.code}/`, availability: 'present' },
            thumbnailUrl: { value: `https://scontent.cdninstagram.com/v/t51.cover.jpg?oe=${future}`, availability: 'present' },
          }],
        },
      },
    });

    const before = {
      executions: await UgcProviderExecution.countDocuments(),
      handoffs: await UgcMediaHandoff.countDocuments(),
      budget: await UgcBudgetDay.countDocuments(),
      classifications: await UgcContentClassification.countDocuments(),
    };
    const adaLibrary = await readContentLibrary({ creatorId: String(ada.creator._id), now: () => new Date('2026-12-04T00:00:00Z') });
    const beaLibrary = await readContentLibrary({ creatorId: String(bea.creator._id), now: () => new Date('2026-12-04T00:00:00Z') });
    const adaLinks = Object.fromEntries(adaLibrary.content.items.map((item) => [item.platformContentId, item.permalink.value]));
    assert.deepEqual(adaLinks, {
      [PAIRS.carousel.id]: `https://www.instagram.com/p/${PAIRS.carousel.code}/`,
      [PAIRS.reel.id]: `https://www.instagram.com/reel/${PAIRS.reel.code}/`,
    });
    assert.deepEqual(beaLibrary.content.items.map((item) => item.permalink.value), ['https://www.youtube.com/watch?v=pI9BrrQ5S2w']);
    const thumb = adaLibrary.content.items.find((item) => item.platformContentId === PAIRS.carousel.id).thumbnail;
    assert.equal(thumb.availability, 'present');
    assert.match(thumb.url, /t51\.cover\.jpg/);
    assert.equal(adaLibrary.content.items.find((item) => item.platformContentId === PAIRS.reel.id).thumbnail.availability, 'missing');

    const row = await stored(PAIRS.reel.id);
    const detail = await readContentAnalytics({ contentId: String(row._id) });
    assert.equal(detail.ok, true);
    assert.equal(detail.content.permalink.value, `https://www.instagram.com/reel/${PAIRS.reel.code}/`);
    const account = await readAccountAnalytics({ accountId: String(ada.account._id), sort: 'likes' });
    assert.equal(account.ok, true);
    const cardLinks = new Set(account.content.items.map((item) => item.permalink.value));
    assert.equal(cardLinks.has(`https://www.instagram.com/p/${PAIRS.carousel.code}/`), true);
    assert.equal(account.performance.topPerforming.items[0].permalink.availability, 'present');
    assert.equal(account.posting.mostRecent.permalink.availability, 'present', 'the recent-content card carries its link');

    // A tampered stored value is never exposed.
    await UgcContent.updateOne({ _id: row._id }, { $set: { 'permalink.value': 'https://evil.example/reel/x/' } });
    const tampered = await readContentAnalytics({ contentId: String(row._id) });
    assert.deepEqual(tampered.content.permalink, { value: null, availability: 'missing' });

    // Nothing here is a media reference.
    const serialized = JSON.stringify([adaLibrary, beaLibrary, detail, account]);
    assert.doesNotMatch(serialized, /videoUrl|ephemeral|ciphertext|signedUrl|mediaHandoff/i);

    // Viewing started no provider run, download, classification or reservation.
    assert.deepEqual(fetchCalls, []);
    assert.equal(await UgcProviderExecution.countDocuments(), before.executions);
    assert.equal(await UgcMediaHandoff.countDocuments(), before.handoffs);
    assert.equal(await UgcBudgetDay.countDocuments(), before.budget);
    assert.equal(await UgcContentClassification.countDocuments(), before.classifications);
  });

  async function seedContent(fields) {
    const exec = new mongoose.Types.ObjectId();
    return UgcContent.create({
      platform: fields.platform,
      platformContentId: fields.platformContentId,
      contentType: fields.contentType || 'carousel',
      contentTypeAvailability: 'present',
      shortsClassification: metric('unsupported'),
      title: metric('unsupported'),
      caption: metric('missing'),
      description: metric('unsupported'),
      permalink: fields.permalink || metric('missing'),
      permalinkSource: fields.permalinkSource === undefined ? null : fields.permalinkSource,
      publishedAtAvailability: 'missing',
      durationSeconds: metric('missing'),
      firstDiscoveredAt: new Date(OBSERVED),
      lastObservedAt: new Date(OBSERVED),
      provider: fields.platform,
      firstSourceExecutionId: exec,
      lastSourceExecutionId: exec,
      fieldAvailability: { permalink: (fields.permalink || metric('missing')).availability },
    });
  }

  async function seedHistory() {
    const { account } = await verifiedAccount('instagram', OWNER_ID, 'owner');
    await seedContent({
      platform: 'instagram',
      platformContentId: PAIRS.carousel.id,
      permalink: metric('present', `https://www.instagram.com/p/${PAIRS.carousel.code}/`),
    });
    await seedContent({ platform: 'instagram', platformContentId: PAIRS.image.id, contentType: 'image' });
    await seedContent({ platform: 'instagram', platformContentId: PAIRS.video.id, contentType: 'video' });
    await seedContent({ platform: 'youtube', platformContentId: 'yYE-2GsehjQ', contentType: 'video' });
    await seedContent({
      platform: 'instagram',
      platformContentId: 'legacy-opaque-id',
      contentType: 'image',
      permalink: metric('present', 'https://evil.example/p/whatever/'),
    });
    await seedContent({
      platform: 'instagram',
      platformContentId: PAIRS.second.id,
      permalink: metric('present', `https://m.instagram.com/p/${PAIRS.second.code}/?igsh=x`),
    });
    // A previously authorized dataset that still holds a link for one record.
    await execution(account, 'instagram_content', {
      result: {
        content: [
          {
            platformContentId: { value: PAIRS.image.id, availability: 'present' },
            contentUrl: { value: `https://www.instagram.com/p/${PAIRS.image.code}/?utm_source=ig`, availability: 'present' },
          },
          {
            platformContentId: { value: 'legacy-opaque-id', availability: 'present' },
            contentUrl: { value: 'https://evil.example/p/whatever/', availability: 'present' },
          },
        ],
      },
    });
  }

  test('the reconciliation dry run changes nothing and reports what it would do', async () => {
    await seedHistory();
    const snapshot = JSON.stringify(await UgcContent.find().sort({ platformContentId: 1 }).lean());
    const plan = await planReconciliation();
    assert.equal(plan.dryRun, true);
    assert.equal(plan.providerCalls, 0);
    assert.equal(plan.counts.total, 6);
    assert.deepEqual(plan.before, { valid: 2, missing: 3, invalid: 1 });
    assert.deepEqual(plan.byAction, {
      canonicalize: 1,
      restore_from_execution_dataset: 1,
      rebuild_from_identifier: 2,
      mark_unavailable: 1,
    });
    assert.equal(plan.unrecoverable, 1);
    assert.equal(plan.projectedValidAfterApply, 5);
    const byId = new Map(plan.actions.map((row) => [row.platformContentId, row]));
    assert.equal(byId.get(PAIRS.image.id).action, 'restore_from_execution_dataset');
    assert.equal(byId.get(PAIRS.image.id).to.value, `https://www.instagram.com/p/${PAIRS.image.code}/`);
    assert.equal(byId.get(PAIRS.video.id).action, 'rebuild_from_identifier');
    assert.equal(byId.get(PAIRS.video.id).source, 'media_id');
    assert.equal(byId.get('yYE-2GsehjQ').source, 'video_id');
    assert.equal(byId.get('yYE-2GsehjQ').to.value, 'https://www.youtube.com/watch?v=yYE-2GsehjQ');
    assert.equal(byId.get('legacy-opaque-id').action, 'mark_unavailable');
    assert.equal(byId.get('legacy-opaque-id').to.value, null);
    assert.equal(byId.get(PAIRS.second.id).action, 'canonicalize');
    assert.equal(byId.has(PAIRS.carousel.id), false, 'a valid link needs no action');
    assert.equal(JSON.stringify(await UgcContent.find().sort({ platformContentId: 1 }).lean()), snapshot);
    assert.deepEqual(fetchCalls, []);
    assert.equal(await UgcProviderExecution.countDocuments(), 1);
  });

  test('applying a plan needs confirmation, never blanks a usable link, and is repeatable', async () => {
    await seedHistory();
    const plan = await planReconciliation();
    assert.deepEqual(await applyReconciliation(plan), { ok: false, code: 'confirmation_required' });
    assert.equal(await UgcContent.countDocuments({ permalinkReconciledAt: { $ne: null } }), 0);

    const applied = await applyReconciliation(plan, { confirm: true, now: new Date('2026-12-04T00:00:00Z') });
    assert.equal(applied.ok, true);
    assert.equal(applied.providerCalls, 0);
    assert.equal(applied.updated, 5);
    assert.equal(applied.skippedChanged, 0);
    assert.equal(applied.skippedUnsafe, 0);

    const valid = await stored(PAIRS.carousel.id);
    assert.equal(valid.permalink.value, `https://www.instagram.com/p/${PAIRS.carousel.code}/`);
    assert.equal(valid.permalinkReconciledAt, null, 'a valid link is not touched');
    const restored = await stored(PAIRS.image.id);
    assert.equal(restored.permalink.value, `https://www.instagram.com/p/${PAIRS.image.code}/`);
    assert.equal(restored.permalinkSource, 'execution_dataset');
    assert.equal(restored.fieldAvailability.permalink, 'present');
    assert.equal((await stored(PAIRS.video.id)).permalinkSource, 'media_id');
    assert.equal((await stored('yYE-2GsehjQ')).permalinkSource, 'video_id');
    assert.equal((await stored(PAIRS.second.id)).permalink.value, `https://www.instagram.com/p/${PAIRS.second.code}/`);
    const unavailable = await stored('legacy-opaque-id');
    assert.deepEqual(unavailable.permalink, { value: null, availability: 'missing' });
    assert.equal(unavailable.permalinkSource, 'unavailable');
    assert.equal(unavailable.fieldAvailability.permalink, 'missing');

    const second = await planReconciliation();
    assert.equal(second.counts.needsAction, 0, 'a second run finds nothing to do');
    assert.deepEqual(second.before, { valid: 5, missing: 1, invalid: 0 });

    const audit = await auditPermalinks();
    assert.equal(audit.totals.valid, 5);
    assert.equal(audit.totals.missing, 1);
    assert.equal(audit.totals.invalid, 0);
    assert.deepEqual(fetchCalls, []);
  });

  test('a plan skips a record that changed after it was built and refuses to blank a usable link', async () => {
    await seedHistory();
    const plan = await planReconciliation();
    await UgcContent.updateOne(
      { platformContentId: PAIRS.image.id },
      { $set: { permalink: { value: `https://www.instagram.com/p/${PAIRS.image.code}/`, availability: 'present' } } },
    );
    const tampered = {
      ...plan,
      actions: [
        ...plan.actions,
        {
          contentId: String((await stored(PAIRS.carousel.id))._id),
          platform: 'instagram',
          platformContentId: PAIRS.carousel.id,
          action: 'mark_unavailable',
          source: 'unavailable',
          from: { availability: 'present', value: `https://www.instagram.com/p/${PAIRS.carousel.code}/`, source: null },
          to: { availability: 'missing', value: null },
        },
      ],
    };
    const applied = await applyReconciliation(tampered, { confirm: true });
    assert.equal(applied.skippedChanged, 1);
    assert.equal(applied.skippedUnsafe, 1);
    assert.equal((await stored(PAIRS.carousel.id)).permalink.availability, 'present');
    assert.equal((await stored(PAIRS.image.id)).permalinkSource, null, 'the changed record keeps its newer value');
  });

  test('the audit reports coverage by platform, content type, influencer and account', async () => {
    const ada = await verifiedAccount('instagram', OWNER_ID, 'ada', 'Ada');
    const bea = await verifiedAccount('youtube', YOUTUBE_CHANNEL, 'bea', 'Bea');
    const a = await seedContent({ platform: 'instagram', platformContentId: PAIRS.carousel.id, permalink: metric('present', `https://www.instagram.com/p/${PAIRS.carousel.code}/`) });
    const b = await seedContent({ platform: 'instagram', platformContentId: PAIRS.reel.id, contentType: 'reel' });
    const c = await seedContent({ platform: 'youtube', platformContentId: 'pI9BrrQ5S2w', contentType: 'video', permalink: metric('present', 'https://www.youtube.com/watch?v=yYE-2GsehjQ') });
    const d = await seedContent({ platform: 'instagram', platformContentId: PAIRS.image.id, contentType: 'image' });
    const link = (owner, content, relationship = 'owned') => UgcContentAssociation.create({
      accountId: owner.account._id,
      creatorId: owner.creator._id,
      contentId: content._id,
      platform: content.platform,
      trackedPlatformAccountId: owner.account.platformAccountId,
      relationship,
      collaboratorOwned: relationship !== 'owned',
      relationshipEvidence: 'owner_id_matches_tracked_account',
      firstObservedAt: new Date(OBSERVED),
      lastObservedAt: new Date(OBSERVED),
      firstSourceExecutionId: content.firstSourceExecutionId,
      lastSourceExecutionId: content.lastSourceExecutionId,
    });
    await link(ada, a);
    await link(ada, b);
    await link(bea, c);
    await link(bea, a, 'collaborator');
    const audit = await auditPermalinks({ includeRecords: true });
    assert.equal(audit.readOnly, true);
    assert.deepEqual({ ...audit.totals }, { total: 4, valid: 1, missing: 2, invalid: 1, coveragePercent: 25 });
    assert.equal(audit.reasons['invalid:identity_mismatch'], 1);
    assert.equal(audit.reasons['missing:missing'], 2);
    const adaRow = audit.byCreator.find((row) => row.displayName === 'Ada');
    assert.deepEqual({ total: adaRow.total, valid: adaRow.valid, missing: adaRow.missing }, { total: 2, valid: 1, missing: 1 });
    const beaRow = audit.byCreator.find((row) => row.displayName === 'Bea');
    assert.deepEqual({ total: beaRow.total, valid: beaRow.valid, invalid: beaRow.invalid, collaborator: beaRow.collaboratorTotal }, { total: 2, valid: 1, invalid: 1, collaborator: 1 });
    assert.equal(audit.byAccount.length, 2);
    assert.equal(audit.unassociated.total, 1);
    const reel = audit.byPlatformAndContentType.find((row) => row.platform === 'instagram' && row.contentType === 'reel');
    assert.equal(reel.missing, 1);
    assert.equal(audit.records.length, 4);
    assert.equal(audit.records.some((row) => 'caption' in row || 'videoUrl' in row), false);
    assert.equal(d.platformContentId, PAIRS.image.id);
  });

  test('stored comparison posts resolve to links, and links never reach the model or its cache key', async () => {
    const { account } = await verifiedAccount('instagram', OWNER_ID, 'owner');
    const content = await seedContent({
      platform: 'instagram',
      platformContentId: PAIRS.reel.id,
      contentType: 'reel',
      permalink: metric('present', `https://www.instagram.com/reel/${PAIRS.reel.code}/`),
    });
    assert.ok(account);
    const supporting = await supportingContentFor({
      result: {
        evidenceReferences: [
          { id: `post:${content._id}`, kind: 'post' },
          { id: 'genre:creator:abc:education', kind: 'genre' },
          { id: 'post:not-an-object-id', kind: 'post' },
          { id: `post:${new mongoose.Types.ObjectId()}`, kind: 'post' },
        ],
        individualAnalyses: [{ subjectKey: 'creator:abc', evidenceReferences: [{ id: `post:${content._id}`, kind: 'post' }] }],
      },
    });
    assert.deepEqual(supporting, [{
      contentId: String(content._id),
      platform: 'instagram',
      format: 'reel',
      permalink: { value: `https://www.instagram.com/reel/${PAIRS.reel.code}/`, availability: 'present' },
    }]);
    assert.deepEqual(await supportingContentFor({ result: null }), []);

    const subject = (topContent) => ({
      key: 'creator:abc',
      type: 'creator',
      accounts: [{
        id: 'a1',
        platform: 'instagram',
        handle: { value: 'owner', availability: 'present' },
        metrics: { followers: { status: 'present', value: 645, contributingCount: 1 } },
        topContent,
      }],
    });
    const withLink = { contentId: 'c1', likes: 5, permalink: { value: `https://www.instagram.com/reel/${PAIRS.reel.code}/`, availability: 'present' }, thumbnail: { url: 'https://i.ytimg.com/x.jpg', availability: 'present' } };
    const withoutLink = { contentId: 'c1', likes: 5 };
    const build = (topContent) => assembleComparisonEvidence({
      comparisonReport: { subjects: [subject(topContent)], filters: {}, comparedAt: '2026-12-04T00:00:00.000Z' },
      objective: 'compare',
      subjects: [{ type: 'creator', id: 'abc' }],
    });
    const first = build(withLink);
    const second = build(withoutLink);
    assert.equal(first.evidenceDigest, second.evidenceDigest, 'adding a link cannot change the cache key');
    assert.deepEqual(first.metricsDigest, second.metricsDigest);
    assert.doesNotMatch(JSON.stringify(first.package), /instagram\.com|ytimg|permalink|thumbnail/i);
  });
});
