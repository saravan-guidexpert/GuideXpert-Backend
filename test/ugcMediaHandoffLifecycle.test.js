'use strict';

// Lifecycle of the encrypted media handoff: claim ownership, lease expiry and recovery, duplicate and
// concurrent claims, peek semantics, consumption, and the explicit re-arm used by the historical upgrade.
// Uses the durable (Atlas-backed) store directly with no provider, OpenAI or network access.

const assert = require('node:assert/strict');
const { after, before, beforeEach, describe, test } = require('node:test');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

const UgcMediaHandoff = require('../models/UgcMediaHandoff');
const durable = require('../services/ugc/media/durableHandoff');
const {
  claimMediaHandoff,
  peekMediaHandoff,
  captureMediaHandoffFromRaw,
  resetMediaHandoffsForTests,
} = require('../services/ugc/media');

const ENV = { ADMIN_JWT_SECRET: 'handoff-lifecycle-test-secret' };
const PLATFORM = 'instagram';
const ID = 'lifecycle-reel-1';
const lookup = async () => [{ address: '157.240.0.1' }];

function entry(overrides = {}) {
  return {
    platform: PLATFORM,
    platformContentId: ID,
    contentType: 'reel',
    items: [{ role: 'video', url: 'https://scontent.cdninstagram.com/v/t50.mp4?oh=secret', expiry: null, redacted: 'redacted-video' }],
    ...overrides,
  };
}

describe('media handoff lifecycle', { timeout: 120000 }, () => {
  let mongo;
  let savedSecret;

  before(async () => {
    savedSecret = process.env.ADMIN_JWT_SECRET;
    process.env.ADMIN_JWT_SECRET = ENV.ADMIN_JWT_SECRET;
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_handoff_lifecycle_test' });
    await UgcMediaHandoff.createIndexes();
  });

  after(async () => {
    if (savedSecret == null) delete process.env.ADMIN_JWT_SECRET;
    else process.env.ADMIN_JWT_SECRET = savedSecret;
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  beforeEach(async () => {
    await resetMediaHandoffsForTests();
    await UgcMediaHandoff.deleteMany({});
  });

  async function persist(overrides, options = {}) {
    return durable.persistDurableHandoff(entry(overrides), { env: ENV, ...options });
  }

  test('a claim is a lease owned by exactly one token', async () => {
    assert.equal((await persist()).ok, true);
    const first = await durable.claimDurableHandoff(PLATFORM, ID, { env: ENV });
    assert.equal(first.ok, true);
    assert.ok(first.claimToken);
    assert.match(first.items[0].url, /t50\.mp4/);

    const second = await durable.claimDurableHandoff(PLATFORM, ID, { env: ENV });
    assert.equal(second.ok, false);
    assert.deepEqual(second.items, []);

    // A different token can neither release nor consume the holder's claim.
    assert.equal((await durable.releaseDurableClaim(PLATFORM, ID, 'someone-else', { env: ENV })).ok, false);
    assert.equal((await durable.markDurableConsumed(PLATFORM, ID, 'someone-else', { env: ENV })).ok, false);
    assert.equal((await durable.releaseDurableClaim(PLATFORM, ID, null, { env: ENV })).code, 'claim_token_required');
    const stillHeld = await durable.durableHandoffState(PLATFORM, ID);
    assert.deepEqual(stillHeld, { status: 'claimed', leaseLive: true });

    assert.equal((await durable.markDurableConsumed(PLATFORM, ID, first.claimToken, { env: ENV })).ok, true);
    assert.equal((await durable.durableHandoffState(PLATFORM, ID)).status, 'consumed');
  });

  test('persisting over a live claim is refused and leaves the lease untouched', async () => {
    await persist();
    const claimed = await durable.claimDurableHandoff(PLATFORM, ID, { env: ENV });
    const overwrite = await persist();
    assert.equal(overwrite.ok, false);
    assert.equal(overwrite.code, 'handoff_claim_in_progress');
    const rearm = await persist({}, { rearmConsumed: true });
    assert.equal(rearm.code, 'handoff_claim_in_progress', 'a re-arm never overwrites a live claim either');
    assert.deepEqual(await durable.durableHandoffState(PLATFORM, ID), { status: 'claimed', leaseLive: true });
    assert.equal((await durable.markDurableConsumed(PLATFORM, ID, claimed.claimToken, { env: ENV })).ok, true);
    // After the lease lapses a fresh capture may replace the abandoned claim.
    await durable.resetDurableHandoffsForTests();
    await persist();
    const abandoned = await durable.claimDurableHandoff(PLATFORM, ID, { env: ENV, now: new Date(Date.now() - 10 * 60 * 1000) });
    assert.equal(abandoned.ok, true);
    assert.equal((await persist()).ok, true);
    assert.equal((await durable.durableHandoffState(PLATFORM, ID)).status, 'ready');
  });

  test('concurrent claims produce exactly one holder', async () => {
    await persist();
    const results = await Promise.all(Array.from({ length: 8 }, () => durable.claimDurableHandoff(PLATFORM, ID, { env: ENV })));
    assert.equal(results.filter((result) => result.ok).length, 1);
    assert.equal(results.filter((result) => !result.ok).every((result) => result.items.length === 0), true);
  });

  test('releasing returns the handoff to ready and a new holder gets a fresh token', async () => {
    await persist();
    const first = await durable.claimDurableHandoff(PLATFORM, ID, { env: ENV });
    assert.equal((await durable.releaseDurableClaim(PLATFORM, ID, first.claimToken, { env: ENV })).ok, true);
    const again = await durable.claimDurableHandoff(PLATFORM, ID, { env: ENV });
    assert.equal(again.ok, true);
    assert.notEqual(again.claimToken, first.claimToken);
    // The first holder's token is dead.
    assert.equal((await durable.markDurableConsumed(PLATFORM, ID, first.claimToken, { env: ENV })).ok, false);
  });

  test('an expired lease is recovered to ready, and the former holder can no longer consume', async () => {
    await persist();
    const start = new Date();
    const first = await durable.claimDurableHandoff(PLATFORM, ID, { env: ENV, now: start });
    assert.equal(first.ok, true);

    const during = await durable.claimDurableHandoff(PLATFORM, ID, { env: ENV, now: new Date(start.getTime() + 30 * 1000) });
    assert.equal(during.ok, false, 'lease still live');

    const afterLease = new Date(start.getTime() + durable.CLAIM_LEASE_MS + 1000);
    const peeked = await durable.peekDurableHandoff(PLATFORM, ID, { now: afterLease });
    assert.equal(peeked.status, 'ready');
    assert.equal(peeked.claimHeld, undefined);

    const second = await durable.claimDurableHandoff(PLATFORM, ID, { env: ENV, now: afterLease });
    assert.equal(second.ok, true);
    assert.notEqual(second.claimToken, first.claimToken);
    assert.equal((await durable.markDurableConsumed(PLATFORM, ID, first.claimToken, { env: ENV })).ok, false);
    assert.equal((await durable.markDurableConsumed(PLATFORM, ID, second.claimToken, { env: ENV })).ok, true);
  });

  test('an expired handoff is not claimable and a lease cannot outlive the handoff', async () => {
    await persist({ expiresAtMs: Date.now() + 60 * 1000 });
    const late = new Date(Date.now() + 5 * 60 * 1000);
    assert.equal((await durable.claimDurableHandoff(PLATFORM, ID, { env: ENV, now: late })).ok, false);
    assert.equal(await durable.peekDurableHandoff(PLATFORM, ID, { now: late }), null);
  });

  test('peek never consumes and reports ready, then claimed, then nothing', async () => {
    await persist();
    const ready = await durable.peekDurableHandoff(PLATFORM, ID);
    assert.equal(ready.status, 'ready');
    assert.equal(ready.readyCount, 1);
    assert.equal(JSON.stringify(ready).includes('secret'), false, 'peek exposes no URL');
    assert.equal((await durable.peekDurableHandoff(PLATFORM, ID)).status, 'ready');

    const claimed = await durable.claimDurableHandoff(PLATFORM, ID, { env: ENV });
    const held = await durable.peekDurableHandoff(PLATFORM, ID);
    assert.equal(held.status, 'claimed');
    assert.equal(held.claimHeld, true);

    await durable.markDurableConsumed(PLATFORM, ID, claimed.claimToken, { env: ENV });
    assert.equal(await durable.peekDurableHandoff(PLATFORM, ID), null);
  });

  test('a non-consuming claim leaves the handoff ready and returns no token', async () => {
    await persist();
    const preview = await durable.claimDurableHandoff(PLATFORM, ID, { env: ENV, consume: false });
    assert.equal(preview.ok, true);
    assert.equal(preview.claimToken, null);
    assert.equal((await durable.peekDurableHandoff(PLATFORM, ID)).status, 'ready');
  });

  test('a consumed handoff cannot be silently re-captured, but an explicit re-arm replaces it', async () => {
    await persist();
    const claimed = await durable.claimDurableHandoff(PLATFORM, ID, { env: ENV });
    await durable.markDurableConsumed(PLATFORM, ID, claimed.claimToken, { env: ENV });

    const refused = await persist();
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'handoff_already_consumed');
    assert.equal((await durable.durableHandoffState(PLATFORM, ID)).status, 'consumed');
    assert.equal(await UgcMediaHandoff.countDocuments({ handoffKey: `${PLATFORM}:${ID}` }), 1);

    const rearmed = await persist({}, { rearmConsumed: true });
    assert.equal(rearmed.ok, true);
    assert.equal(rearmed.rearmed, true);
    assert.equal((await durable.durableHandoffState(PLATFORM, ID)).status, 'ready');
    const claim = await durable.claimDurableHandoff(PLATFORM, ID, { env: ENV });
    assert.equal(claim.ok, true);
    assert.match(claim.items[0].url, /t50\.mp4/);
  });

  test('the stored payload is encrypted and is cleared on consumption', async () => {
    await persist();
    const stored = await UgcMediaHandoff.findOne({ handoffKey: `${PLATFORM}:${ID}` }).lean();
    assert.equal(JSON.stringify(stored).includes('scontent'), false);
    assert.equal(JSON.stringify(stored).includes('secret'), false);
    assert.ok(stored.ciphertext && stored.iv && stored.authTag);
    const claimed = await durable.claimDurableHandoff(PLATFORM, ID, { env: ENV });
    await durable.markDurableConsumed(PLATFORM, ID, claimed.claimToken, { env: ENV });
    const cleared = await UgcMediaHandoff.findOne({ handoffKey: `${PLATFORM}:${ID}` }).lean();
    assert.equal(cleared.ciphertext, '');
    assert.equal(cleared.status, 'consumed');
  });

  test('a wrong key fails closed and releases the lease instead of losing the handoff', async () => {
    await persist();
    const wrong = await durable.claimDurableHandoff(PLATFORM, ID, { env: { ADMIN_JWT_SECRET: 'a-different-secret' } });
    assert.equal(wrong.ok, false);
    assert.deepEqual(wrong.items, []);
    assert.equal((await durable.durableHandoffState(PLATFORM, ID)).status, 'ready');
    assert.equal((await durable.claimDurableHandoff(PLATFORM, ID, { env: ENV })).ok, true);
  });

  describe('through the in-process entry point', () => {
    async function capture() {
      const captured = await captureMediaHandoffFromRaw({
        id: ID,
        videoUrl: 'https://scontent.cdninstagram.com/v/t50.mp4?oe=7FFFFFFF&oh=1',
        slidesCount: 1,
      }, { platform: PLATFORM, platformContentId: ID, contentType: 'reel' }, { lookup, env: ENV });
      assert.equal(captured.ok, true);
      return captured;
    }

    test('the local copy cannot bypass a live durable claim or a consumed handoff', async () => {
      await capture();
      const claimed = await claimMediaHandoff(PLATFORM, ID, { env: ENV });
      assert.equal(claimed.ok, true);

      // Re-capturing while the lease is live must not reset it or allow a second holder.
      const recaptured = await capture();
      assert.equal(recaptured.receipt.durable, false);
      assert.equal(recaptured.receipt.durableCode, 'handoff_claim_in_progress');
      const duplicate = await claimMediaHandoff(PLATFORM, ID, { env: ENV });
      assert.equal(duplicate.ok, false);
      assert.deepEqual(duplicate.items, []);
      assert.ok(['media_handoff_claimed_elsewhere', 'media_handoff_already_consumed', 'media_handoff_missing'].includes(duplicate.code), duplicate.code);

      if (claimed.claimToken) {
        assert.equal((await durable.markDurableConsumed(PLATFORM, ID, claimed.claimToken, { env: ENV })).ok, true);
        const afterRecapture = await capture();
        assert.equal(afterRecapture.receipt.durableCode, 'handoff_already_consumed');
        const afterConsume = await claimMediaHandoff(PLATFORM, ID, { env: ENV });
        assert.equal(afterConsume.ok, false);
        assert.deepEqual(afterConsume.items, []);
      }
    });

    test('peek reflects the lease and clears once consumed', async () => {
      await capture();
      assert.equal((await peekMediaHandoff(PLATFORM, ID)).readyCount >= 1, true);
      const claimed = await claimMediaHandoff(PLATFORM, ID, { env: ENV });
      if (claimed.claimToken) {
        const held = await peekMediaHandoff(PLATFORM, ID);
        assert.equal(held.claimHeld, true);
        await durable.markDurableConsumed(PLATFORM, ID, claimed.claimToken, { env: ENV });
      }
      assert.equal(await peekMediaHandoff(PLATFORM, ID), null);
    });
  });
});
