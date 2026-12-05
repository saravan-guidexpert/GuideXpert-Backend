'use strict';

/**
 * The record-only spend ledger and the provider answers that prove a request was not processed.
 * The ledger records reserved, confirmed, estimated and unresolved amounts. It never refuses work for money.
 */

const assert = require('node:assert/strict');
const { after, before, beforeEach, describe, test } = require('node:test');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

const Entry = require('../models/UgcClassificationSpendEntry');
const BudgetDay = require('../models/UgcBudgetDay');
const ledger = require('../services/ugc/classification/spendLedger');
const { rejectedHttpFailure } = require('../services/ugc/classification/openai');

function ids() {
  const contentId = new mongoose.Types.ObjectId();
  return { contentId, platformContentId: `ledger-${contentId}` };
}

describe('record-only spend ledger', { timeout: 60000 }, () => {
  let mongo;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_spend_ledger_test' });
    await Promise.all([Entry.createIndexes(), BudgetDay.createIndexes()]);
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  beforeEach(async () => {
    await Promise.all([Entry.deleteMany({}), BudgetDay.deleteMany({})]);
  });

  test('a reservation records a worst-case estimate and carries no ceiling, quota or expiry', async () => {
    const post = ids();
    const reserved = await ledger.reserveSpend(post);
    assert.equal(reserved.ok, true);
    assert.equal(reserved.authorization.kind, 'unrestricted');
    assert.ok(reserved.estimatedUsd > 0);
    const entry = await Entry.findOne({ platformContentId: post.platformContentId }).lean();
    assert.equal(entry.state, 'reserved');
    assert.equal(entry.policyCode, 'unrestricted');
  });

  test('the same post is never held by two workers, but any number of different posts can be', async () => {
    const post = ids();
    assert.equal((await ledger.reserveSpend(post)).ok, true);
    const second = await ledger.reserveSpend(post);
    assert.equal(second.ok, false);
    assert.equal(second.code, 'content_in_progress');
    const results = await Promise.all(Array.from({ length: 25 }, () => ledger.reserveSpend(ids())));
    assert.equal(results.every((row) => row.ok), true, 'there is no job-count, daily or monthly limit');
  });

  test('releasing before any provider request records nothing as spent', async () => {
    const post = ids();
    const reserved = await ledger.reserveSpend(post);
    assert.equal((await ledger.releaseSpend({ reservationToken: reserved.reservationToken, reason: 'media_missing' })).ok, true);
    const entry = await Entry.findOne({ platformContentId: post.platformContentId }).lean();
    assert.equal(entry.state, 'released');
    assert.equal(entry.confirmedUnits + entry.estimatedUnits + entry.unresolvedUnits, 0);
    const again = await ledger.reserveSpend(post);
    assert.equal(again.ok, true, 'a released post can be reserved again');
  });

  test('a reservation that may have reached a provider can no longer be released as unpaid', async () => {
    const post = ids();
    const reserved = await ledger.reserveSpend(post);
    await ledger.markPaidRisk({ reservationToken: reserved.reservationToken });
    const released = await ledger.releaseSpend({ reservationToken: reserved.reservationToken });
    assert.equal(released.ok, false);
    assert.equal(released.code, 'paid_risk_cannot_release');
  });

  test('settling records confirmed and estimated amounts separately and nothing unresolved', async () => {
    const post = ids();
    const reserved = await ledger.reserveSpend(post);
    const settled = await ledger.settleSpend({
      reservationToken: reserved.reservationToken,
      settlement: { confirmedUsd: 0.001, estimatedUsd: 0.0045, unresolvedExposureUsd: 0, classification: { submitted: true, state: 'confirmed_usage' }, transcription: { submitted: true, state: 'estimated_upper_bound' } },
    });
    assert.equal(settled.ok, true);
    assert.equal(settled.confirmedUsd, 0.001);
    assert.equal(settled.estimatedUsd, 0.0045);
    assert.equal(settled.unresolvedUsd, 0);
    const day = await BudgetDay.findOne({ provider: ledger.LEDGER_PROVIDER }).lean();
    assert.equal(day.settledUsd, 0.0055);
  });

  test('an ambiguous outcome keeps the estimate as unresolved exposure and invents no confirmed charge', async () => {
    const post = ids();
    const reserved = await ledger.reserveSpend({ ...post, estimateUsd: 0.01 });
    const settled = await ledger.settleSpend({ reservationToken: reserved.reservationToken, ambiguous: true, settlement: { confirmedUsd: 0, estimatedUsd: 0, classification: { submitted: true, state: 'unknown' } } });
    assert.equal(settled.code, 'settled_unresolved');
    assert.equal(settled.confirmedUsd, 0);
    assert.equal(settled.unresolvedUsd, 0.01);
    const summary = await ledger.readSpendSummary({});
    assert.equal(summary.month.unresolvedUsd, 0.01);
    assert.equal(summary.month.totalUsd, 0, 'unresolved exposure is not counted as spend');
  });

  test('the summary separates confirmed, estimated and unresolved and gives the cost per content item', async () => {
    for (const confirmed of [0.001, 0.003]) {
      const reserved = await ledger.reserveSpend(ids());
      await ledger.settleSpend({ reservationToken: reserved.reservationToken, settlement: { confirmedUsd: confirmed, estimatedUsd: 0, classification: { submitted: true, state: 'confirmed_usage' } } });
    }
    const summary = await ledger.readSpendSummary({});
    assert.equal(summary.today.confirmedUsd, 0.004);
    assert.equal(summary.today.items, 2);
    assert.equal(summary.today.classificationRequests, 2);
    assert.equal(summary.costPerContentUsd, 0.002);
    assert.equal(summary.allTime.totalUsd, 0.004);
  });
});

describe('provider answers that prove a request was not processed', () => {
  const response = (status, retryAfter) => ({ status, headers: { get: (name) => (name === 'retry-after' ? retryAfter : null) } });

  test('a 429 is a rate limit and waits for Retry-After', () => {
    const failure = rejectedHttpFailure(response(429, '45'), { error: { code: 'rate_limit_exceeded' } });
    assert.equal(failure.code, 'rate_limited');
    assert.equal(failure.submission, 'rejected');
    assert.equal(failure.retryable, true);
    assert.equal(failure.retryAfterMs, 45000);
  });

  test('a 429 without a header waits a minute, and an hour at most', () => {
    assert.equal(rejectedHttpFailure(response(429, null), {}).retryAfterMs, 60000);
    assert.equal(rejectedHttpFailure(response(429, '999999'), {}).retryAfterMs, 3600000);
  });

  test('a quota or billing 429 is reported separately and retried much later', () => {
    const failure = rejectedHttpFailure(response(429, null), { error: { code: 'insufficient_quota' } });
    assert.equal(failure.code, 'billing_rejected');
    assert.ok(failure.retryAfterMs >= 60 * 60 * 1000);
  });

  test('502 and 503 are provider outages before processing', () => {
    for (const status of [502, 503]) {
      const failure = rejectedHttpFailure(response(status, null), {});
      assert.equal(failure.code, 'provider_unavailable', String(status));
      assert.equal(failure.submission, 'rejected');
    }
  });

  test('500 and 504 stay ambiguous because the provider may have processed the request', () => {
    for (const status of [500, 504, 408]) assert.equal(rejectedHttpFailure(response(status, null), {}), null, String(status));
  });
});
