'use strict';

/**
 * Bounded recurring classification policy: ceilings, atomic concurrent admission, settlement states,
 * pause, revocation, expiry, reaping, and ledger reconciliation. No provider is ever called.
 */

const assert = require('node:assert/strict');
const { after, before, beforeEach, describe, test } = require('node:test');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

const Policy = require('../models/UgcRecurringClassificationPolicy');
const Entry = require('../models/UgcClassificationSpendEntry');
const Period = require('../models/UgcClassificationUsagePeriod');
const BudgetDay = require('../models/UgcBudgetDay');
const UgcMultimediaAuthorization = require('../models/UgcMultimediaAuthorization');
const svc = require('../services/ugc/media/recurringPolicy');
const { verifyMultimediaExpenditure } = require('../services/ugc/media/expenditureVerification');

const ENV = {};
const PER_ITEM = 0.0066;

function oid() {
  return new mongoose.Types.ObjectId();
}

async function livePolicy(overrides = {}) {
  await Promise.all([Policy.deleteMany({}), Entry.deleteMany({}), Period.deleteMany({}), BudgetDay.deleteMany({})]);
  const doc = await Policy.create({
    code: svc.DEFAULT_CODE,
    status: 'prepared_inactive',
    promptVersion: 'ugc-genre-prompt-3',
    taxonomyVersion: 'ugc-genres-1',
    monthlyCeilingUsd: 1.54,
    dailyCeilingUsd: 0.0528,
    maxPerContentUsd: PER_ITEM,
    maxClassificationRequestsPerDay: 8,
    maxTranscriptionRequestsPerDay: 8,
    maxConcurrentJobs: 1,
    ...overrides,
  });
  const activated = await svc.activatePolicy({ explicitOwnerApproval: true });
  assert.equal(activated.ok, true, activated.code);
  return doc;
}

async function admit(label, extra = {}) {
  return svc.reserveRecurringClassification({ env: ENV, contentId: oid(), platformContentId: label, ...extra });
}

function knownSettlement({ confirmed = 0.00105992, estimated = 0.0045, transcription = true } = {}) {
  return {
    confirmedUsd: confirmed,
    estimatedUsd: transcription ? estimated : 0,
    unresolvedExposureUsd: 0,
    classification: { submitted: true, state: 'confirmed_usage' },
    transcription: { submitted: transcription, state: transcription ? 'estimated_upper_bound' : 'none', transcriptState: transcription ? 'received_text' : null },
  };
}

describe('recurring classification policy', { timeout: 180000 }, () => {
  let mongo;

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_recurring_policy_test' });
    await Promise.all([Policy.createIndexes(), Entry.createIndexes(), Period.createIndexes(), BudgetDay.createIndexes()]);
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  beforeEach(async () => {
    await Promise.all([Policy.deleteMany({}), Entry.deleteMany({}), Period.deleteMany({}), BudgetDay.deleteMany({}), UgcMultimediaAuthorization.deleteMany({})]);
  });

  describe('planning from verified pricing', () => {
    test('the proposed policy values and the worst-case request exposure of each admitted shape', () => {
      const plan = svc.planRecurringBudget({});
      assert.deepEqual(plan.ceilings, {
        monthlyCeilingUsd: 1.54,
        dailyCeilingUsd: 0.0528,
        maxPerContentUsd: 0.0066,
        maxClassificationRequestsPerDay: 8,
        maxTranscriptionRequestsPerDay: 8,
        maxConcurrentJobs: 1,
        maxDurationSeconds: 60,
        maxFrames: 4,
      });
      const { speechReel, silentReel, singleImage, carousel, speechReelAtDefaultSixFrames } = plan.worstCaseRequests;
      assert.equal(speechReel.images, 4);
      assert.equal(speechReel.transcriptionBilledMinutes, 1);
      assert.equal(speechReel.outputTokenAllowance, 1024);
      assert.equal(speechReel.fitsCeiling, true);
      assert.ok(speechReel.totalUsd <= 0.0066 && speechReel.headroomUsd >= 0);
      for (const item of [silentReel, singleImage, carousel]) assert.equal(item.fitsCeiling, true);
      assert.ok(carousel.images === 4 && singleImage.images === 1);
      // Six frames, the default plan for a 31 to 60 second reel, would not fit; the policy cap of four is what makes it fit.
      assert.equal(speechReelAtDefaultSixFrames.fitsCeiling, false);
      // Every figure states that the image multiplier is not verified and is not a billing guarantee.
      for (const item of Object.values(plan.worstCaseRequests)) assert.equal(item.imageMultiplierVerified, false);
      assert.match(plan.pricing.imageMultiplierNote, /not a provider billing guarantee/);
    });

    test('derives ceilings that fit INR 150 and cover the verified worst case per item', () => {
      const plan = svc.planRecurringBudget({ monthlyInr: 150, inrPerUsd: 94 });
      assert.equal(plan.planning.exchangeRateVerified, false);
      assert.ok(plan.ceilings.monthlyCeilingUsd * 94 <= 150, 'the monthly ceiling never exceeds the INR budget at the planning rate');
      assert.ok(plan.ceilings.maxPerContentUsd >= plan.perItemUsd.worstCaseVideoWithSpeech, 'the per-content ceiling covers the worst reel');
      assert.ok(plan.ceilings.dailyCeilingUsd >= plan.ceilings.maxPerContentUsd);
      assert.ok(plan.ceilings.dailyCeilingUsd <= plan.ceilings.monthlyCeilingUsd);
      assert.equal(plan.ceilings.maxConcurrentJobs, 1);
      assert.ok(plan.capacity.monthlyReelsAtWorstCase >= 200);
      assert.equal(plan.pricing.transcriptionUsdPerMinute, 0.0045);
      assert.equal(plan.pricing.imageMultiplierVerifiedForGpt6Luna, false);
      // A weaker rupee shrinks the dollar budget rather than hiding the difference.
      const weaker = svc.planRecurringBudget({ monthlyInr: 150, inrPerUsd: 110 });
      assert.ok(weaker.ceilings.monthlyCeilingUsd < plan.ceilings.monthlyCeilingUsd);
    });
  });

  describe('preparation, activation and the schema safety invariants', () => {
    test('a prepared policy spends nothing, and activation needs explicit owner approval', async () => {
      const prepared = await svc.preparePolicy({});
      assert.equal(prepared.created, true);
      assert.equal(prepared.policy.status, 'prepared_inactive');
      assert.equal((await svc.preparePolicy({})).created, false, 'idempotent');
      const inactive = await admit('inactive-reel');
      assert.equal(inactive.ok, false);
      assert.equal(inactive.code, 'recurring_policy_inactive');
      assert.equal(await Entry.countDocuments({}), 0);
      const refused = await svc.activatePolicy({});
      assert.equal(refused.code, 'explicit_owner_approval_required');
      assert.equal((await Policy.findOne({}).lean()).status, 'prepared_inactive');
      const badExpiry = await svc.activatePolicy({ explicitOwnerApproval: true, expiresAt: new Date(Date.now() + 400 * 24 * 3600 * 1000) });
      assert.equal(badExpiry.code, 'invalid_expiry');
      const active = await svc.activatePolicy({ explicitOwnerApproval: true });
      assert.equal(active.ok, true);
      assert.ok(active.policy.expiresAt, 'activation is always time bounded');
      assert.equal((await svc.activatePolicy({ explicitOwnerApproval: true })).ok, false, 'cannot be activated twice');
    });

    test('the schema refuses retries, fallback, reclassification, backfill and comparison authority', async () => {
      const base = { code: 'unsafe', promptVersion: 'p', taxonomyVersion: 't', monthlyCeilingUsd: 1, dailyCeilingUsd: 0.05, maxPerContentUsd: 0.0066, maxClassificationRequestsPerDay: 4, maxTranscriptionRequestsPerDay: 4 };
      for (const field of ['providerFallback', 'storeProviderPayload', 'reclassifyExisting', 'historicalBackfill', 'aiComparisonAuthorized']) {
        await assert.rejects(Policy.create({ ...base, code: `unsafe-${field}`, [field]: true }), { name: 'ValidationError' }, field);
      }
      await assert.rejects(Policy.create({ ...base, code: 'unsafe-retries', retries: 1 }), { name: 'ValidationError' });
      await assert.rejects(Policy.create({ ...base, code: 'unsafe-monthly', monthlyCeilingUsd: 50 }), { name: 'ValidationError' });
      await assert.rejects(Policy.create({ ...base, code: 'unsafe-content', maxPerContentUsd: 0.5 }), { name: 'ValidationError' });
      await assert.rejects(Policy.create({ ...base, code: 'unsafe-concurrency', maxConcurrentJobs: 9 }), { name: 'ValidationError' });
    });

    test('only one policy may be spendable at a time', async () => {
      await livePolicy();
      await Policy.create({ code: 'second', promptVersion: 'p', taxonomyVersion: 't', monthlyCeilingUsd: 1, dailyCeilingUsd: 0.05, maxPerContentUsd: 0.0066, maxClassificationRequestsPerDay: 4, maxTranscriptionRequestsPerDay: 4 });
      const second = await svc.activatePolicy({ explicitOwnerApproval: true, code: 'second' });
      assert.equal(second.ok, false);
      assert.equal(second.code, 'another_policy_is_live');
    });
  });

  describe('admission, settlement and the financial states', () => {
    test('reserve then settle to confirmed usage plus the estimated transcription bound', async () => {
      await livePolicy();
      const reserved = await admit('reel-1');
      assert.equal(reserved.ok, true);
      let status = await svc.readRecurringStatus({});
      assert.equal(status.usage.inFlight, 1);
      assert.equal(status.usage.month.reservedUsd, PER_ITEM);
      const settled = await svc.settleRecurringReservation({ reservationToken: reserved.reservationToken, settlement: knownSettlement() });
      assert.equal(settled.ok, true);
      assert.equal(settled.code, 'settled');
      assert.equal(settled.confirmedUsd, 0.00105992);
      assert.equal(settled.estimatedUsd, 0.0045);
      assert.equal(settled.unresolvedUsd, 0);
      status = await svc.readRecurringStatus({});
      assert.equal(status.usage.inFlight, 0);
      assert.equal(status.usage.month.reservedUsd, 0);
      assert.equal(status.usage.month.confirmedUsd, 0.00105992);
      assert.equal(status.usage.month.estimatedUsd, 0.0045);
      assert.equal(status.usage.month.unresolvedUsd, 0);
      assert.equal(status.usage.month.committedUsd, 0.00555992, 'the reservation is replaced by the actual amount');
      assert.equal(status.usage.day.settledUsd, 0.00555992);
      assert.equal(status.usage.day.classificationRequests, 1);
      assert.equal(status.usage.day.transcriptionRequests, 1);
      const entry = await Entry.findOne({ platformContentId: 'reel-1' }).lean();
      assert.equal(entry.state, 'settled');
      assert.equal(entry.reservationToken, null);
      assert.equal(entry.transcription.transcriptState, 'received_text');
      assert.equal((await svc.verifyRecurringLedger({})).ok, true);
      // Settling twice never double counts.
      assert.equal((await svc.settleRecurringReservation({ reservationToken: reserved.reservationToken, settlement: knownSettlement() })).code, 'reservation_not_held');
      assert.equal((await svc.readRecurringStatus({})).usage.month.committedUsd, 0.00555992);
    });

    test('an image or carousel settles without a transcription request', async () => {
      await livePolicy();
      const reserved = await admit('carousel-1');
      await svc.settleRecurringReservation({ reservationToken: reserved.reservationToken, settlement: knownSettlement({ confirmed: 0.0012, transcription: false }) });
      const status = await svc.readRecurringStatus({});
      assert.equal(status.usage.day.transcriptionRequests, 0, 'the unused transcription slot is returned');
      assert.equal(status.usage.day.classificationRequests, 1);
      assert.equal(status.usage.month.estimatedUsd, 0);
      assert.equal(status.usage.month.committedUsd, 0.0012);
    });

    test('an ambiguous or unknown outcome keeps the whole reservation as unresolved exposure', async () => {
      await livePolicy();
      const first = await admit('ambiguous-1');
      const done = await svc.settleRecurringReservation({ reservationToken: first.reservationToken, settlement: null, spentUsd: 0 });
      assert.equal(done.code, 'settled_unresolved');
      assert.equal(done.unresolvedUsd, PER_ITEM, 'nothing is freed and nothing is invented as confirmed');
      assert.equal(done.confirmedUsd, 0);
      let status = await svc.readRecurringStatus({});
      assert.equal(status.usage.month.unresolvedUsd, PER_ITEM);
      assert.equal(status.usage.month.committedUsd, PER_ITEM, 'unresolved exposure still counts against the ceilings');
      assert.equal(status.usage.day.unsettledCharges, 1);
      const second = await admit('unknown-usage-1');
      const unknown = await svc.settleRecurringReservation({
        reservationToken: second.reservationToken,
        settlement: {
          confirmedUsd: 0,
          estimatedUsd: 0.0045,
          unresolvedExposureUsd: 0.001745,
          classification: { submitted: true, state: 'unknown' },
          transcription: { submitted: true, state: 'estimated_upper_bound', transcriptState: 'received_text' },
        },
      });
      assert.equal(unknown.code, 'settled_unresolved');
      assert.equal(unknown.estimatedUsd, 0.0045);
      assert.equal(unknown.unresolvedUsd, Number((PER_ITEM - 0.0045).toFixed(8)));
      status = await svc.readRecurringStatus({});
      assert.equal(status.usage.month.committedUsd, Number((PER_ITEM * 2).toFixed(8)));
      assert.equal((await svc.verifyRecurringLedger({})).ok, true);
    });

    test('a reservation is released only while no provider request has begun', async () => {
      await livePolicy();
      const unpaid = await admit('unpaid-1');
      const released = await svc.releaseRecurringReservation({ reservationToken: unpaid.reservationToken, reason: 'media_unavailable' });
      assert.equal(released.ok, true);
      let status = await svc.readRecurringStatus({});
      assert.equal(status.usage.month.committedUsd, 0);
      assert.equal(status.usage.day.committedUsd, 0);
      assert.equal(status.usage.day.classificationRequests, 0);
      assert.equal(status.usage.inFlight, 0);
      const paid = await admit('paid-1');
      await svc.markPaidRisk({ reservationToken: paid.reservationToken });
      const refused = await svc.releaseRecurringReservation({ reservationToken: paid.reservationToken });
      assert.equal(refused.ok, false);
      assert.equal(refused.code, 'paid_risk_cannot_release');
      status = await svc.readRecurringStatus({});
      assert.equal(status.usage.month.reservedUsd, PER_ITEM, 'the paid-risk reservation is still held');
      await svc.settleRecurringReservation({ reservationToken: paid.reservationToken, settlement: null, spentUsd: 0 });
      // A content item released unpaid may be admitted again; one that reached the provider never is.
      const again = await admit('unpaid-1');
      assert.equal(again.ok, true, 'reopened after an unpaid release');
      assert.equal(await Entry.countDocuments({ platformContentId: 'unpaid-1' }), 1, 'the same history row is reused');
      await svc.settleRecurringReservation({ reservationToken: again.reservationToken, settlement: knownSettlement() });
      assert.equal((await admit('paid-1')).code, 'content_already_admitted');
    });

    test('a content item is admitted at most once, however the request arrives', async () => {
      await livePolicy({ maxConcurrentJobs: 2 });
      const results = await Promise.all(Array.from({ length: 6 }, () => svc.reserveRecurringClassification({ env: ENV, contentId: oid(), platformContentId: 'same-canonical-id' })));
      assert.equal(results.filter((row) => row.ok).length, 1);
      assert.equal(results.filter((row) => row.code === 'content_already_admitted' || row.code === 'recurring_concurrency_limit').length, 5);
      assert.equal(await Entry.countDocuments({ platformContentId: 'same-canonical-id' }), 1);
      const winner = results.find((row) => row.ok);
      await svc.settleRecurringReservation({ reservationToken: winner.reservationToken, settlement: knownSettlement() });
      const later = await admit('same-canonical-id');
      assert.equal(later.code, 'content_already_admitted');
      assert.equal((await svc.verifyRecurringLedger({})).ok, true);
    });
  });

  describe('every ceiling is enforced atomically', () => {
    test('the daily dollar ceiling refuses the item that would exceed it and leaves nothing reserved', async () => {
      await livePolicy({ dailyCeilingUsd: PER_ITEM * 2, monthlyCeilingUsd: 1, maxClassificationRequestsPerDay: 50, maxTranscriptionRequestsPerDay: 50 });
      // Unresolved exposure keeps its full reservation, so two such items exactly fill the day.
      for (const label of ['d-1', 'd-2']) {
        const reserved = await admit(label);
        assert.equal(reserved.ok, true, label);
        await svc.settleRecurringReservation({ reservationToken: reserved.reservationToken, settlement: null, spentUsd: 0 });
      }
      const refused = await admit('d-3');
      assert.equal(refused.ok, false);
      assert.equal(refused.code, 'recurring_daily_ceiling');
      const status = await svc.readRecurringStatus({});
      assert.ok(status.usage.day.committedUsd <= PER_ITEM * 2 + 1e-9, 'the day never exceeds its ceiling');
      assert.equal(status.usage.month.committedUsd, PER_ITEM * 2, 'the refused item holds nothing in the month');
      assert.equal(status.usage.inFlight, 0);
      assert.equal(status.remaining.dailyUsd, 0);
      assert.equal((await svc.verifyRecurringLedger({})).ok, true);
      // Items that settle to a known actual amount free the unspent part of the reservation for later items.
      await livePolicy({ dailyCeilingUsd: PER_ITEM * 2, monthlyCeilingUsd: 1, maxClassificationRequestsPerDay: 50, maxTranscriptionRequestsPerDay: 50 });
      for (const label of ['k-1', 'k-2', 'k-3']) {
        const reserved = await admit(label);
        assert.equal(reserved.ok, true, label);
        await svc.settleRecurringReservation({ reservationToken: reserved.reservationToken, settlement: knownSettlement({ confirmed: 0.0012, transcription: false }) });
      }
    });

    test('the monthly ceiling refuses an item that would exceed it, even when the day has room', async () => {
      await livePolicy({ monthlyCeilingUsd: PER_ITEM * 2.5, dailyCeilingUsd: 0.05, maxClassificationRequestsPerDay: 50, maxTranscriptionRequestsPerDay: 50 });
      for (const label of ['m-1', 'm-2']) {
        const reserved = await admit(label);
        assert.equal(reserved.ok, true);
        await svc.settleRecurringReservation({ reservationToken: reserved.reservationToken, settlement: null, spentUsd: 0 });
      }
      const refused = await admit('m-3');
      assert.equal(refused.ok, false);
      assert.equal(refused.code, 'recurring_monthly_ceiling');
      const status = await svc.readRecurringStatus({});
      assert.equal(status.usage.month.committedUsd, PER_ITEM * 2);
      assert.equal(status.usage.day.classificationRequests, 2, 'the refused item never reached the daily ledger');
      assert.equal(status.usage.inFlight, 0);
      const blocked = await Entry.findOne({ platformContentId: 'm-3' }).lean();
      assert.equal(blocked.state, 'released');
      assert.equal(blocked.outcomeCode, 'recurring_monthly_ceiling');
    });

    test('the per-day transcription request limit is enforced and an unused slot is returned at settlement', async () => {
      await livePolicy({ maxClassificationRequestsPerDay: 50, maxTranscriptionRequestsPerDay: 1, monthlyCeilingUsd: 1, dailyCeilingUsd: 0.05 });
      const first = await admit('t-1');
      assert.equal(first.ok, true);
      await svc.settleRecurringReservation({ reservationToken: first.reservationToken, settlement: knownSettlement() });
      const refused = await admit('t-2');
      assert.equal(refused.ok, false);
      assert.equal(refused.code, 'recurring_transcription_daily_limit');
      assert.equal((await svc.readRecurringStatus({})).usage.inFlight, 0, 'the refusal holds nothing');
      // A second policy window where the first item never transcribed: its slot is returned, so another item fits.
      await livePolicy({ maxClassificationRequestsPerDay: 50, maxTranscriptionRequestsPerDay: 1, monthlyCeilingUsd: 1, dailyCeilingUsd: 0.05 });
      const image = await admit('t-3');
      await svc.settleRecurringReservation({ reservationToken: image.reservationToken, settlement: knownSettlement({ confirmed: 0.0012, transcription: false }) });
      const reel = await admit('t-4');
      assert.equal(reel.ok, true, 'the image did not use the only transcription slot');
    });

    test('the per-day classification request limit is enforced', async () => {
      await livePolicy({ maxClassificationRequestsPerDay: 2, maxTranscriptionRequestsPerDay: 50, monthlyCeilingUsd: 1, dailyCeilingUsd: 0.05 });
      for (const label of ['q-1', 'q-2']) {
        const reserved = await admit(label);
        assert.equal(reserved.ok, true, label);
        await svc.settleRecurringReservation({ reservationToken: reserved.reservationToken, settlement: knownSettlement({ confirmed: 0.0012, transcription: false }) });
      }
      const refused = await admit('q-3');
      assert.equal(refused.ok, false);
      assert.equal(refused.code, 'recurring_daily_ceiling', 'two classification requests are already used today');
      const status = await svc.readRecurringStatus({});
      assert.equal(status.usage.day.classificationRequests, 2);
      assert.equal(status.remaining.classificationRequestsToday, 0);
      assert.equal(status.remaining.authorizedItems, 0);
    });

    test('concurrent reservations never overshoot the concurrency, daily or monthly bounds', async () => {
      await livePolicy({ maxConcurrentJobs: 2, dailyCeilingUsd: PER_ITEM, monthlyCeilingUsd: 1 });
      const results = await Promise.all(Array.from({ length: 12 }, (_, index) => admit(`c-${index}`)));
      const admitted = results.filter((row) => row.ok);
      assert.equal(admitted.length, 1, 'only one item fits the daily ceiling');
      const status = await svc.readRecurringStatus({});
      assert.equal(status.usage.inFlight, 1);
      assert.equal(status.usage.month.reservedUsd, PER_ITEM);
      assert.equal(status.usage.day.reservedUsd, PER_ITEM);
      assert.equal(await Entry.countDocuments({ state: 'reserved' }), 1);
      assert.equal((await svc.verifyRecurringLedger({})).ok, true);
      // Two slots, ample budget: never more than two reserved at once.
      await livePolicy({ maxConcurrentJobs: 2, dailyCeilingUsd: 0.05, monthlyCeilingUsd: 1, maxClassificationRequestsPerDay: 50, maxTranscriptionRequestsPerDay: 50 });
      const wide = await Promise.all(Array.from({ length: 12 }, (_, index) => admit(`w-${index}`)));
      assert.equal(wide.filter((row) => row.ok).length, 2);
      assert.equal(wide.filter((row) => row.code === 'recurring_concurrency_limit').length, 10);
      assert.equal((await Policy.findOne({}).lean()).inFlight, 2);
      assert.equal((await svc.verifyRecurringLedger({})).ok, true);
    });
  });

  describe('emergency pause, revocation, expiry and abandoned work', () => {
    test('pause stops new admissions but lets in-flight work settle; resume needs owner approval', async () => {
      await livePolicy({ maxConcurrentJobs: 2 });
      const inFlight = await admit('p-1');
      assert.equal((await svc.pausePolicy({ reason: 'investigating spend' })).ok, true);
      const blocked = await admit('p-2');
      assert.equal(blocked.ok, false);
      assert.equal(blocked.code, 'recurring_policy_paused');
      const status = await svc.readRecurringStatus({});
      assert.equal(status.policy.paused, true);
      assert.equal(status.policy.pauseReason, 'investigating spend');
      assert.equal(status.spendable, false);
      assert.equal((await svc.settleRecurringReservation({ reservationToken: inFlight.reservationToken, settlement: knownSettlement() })).ok, true);
      assert.equal((await svc.resumePolicy({})).code, 'explicit_owner_approval_required');
      assert.equal((await svc.resumePolicy({ explicitOwnerApproval: true })).ok, true);
      assert.equal((await admit('p-3')).ok, true);
    });

    test('revocation is permanent and the environment emergency pause overrides an active policy', async () => {
      await livePolicy();
      const env = await admit('e-1', { env: { UGC_EMERGENCY_PAUSE: 'true' } });
      assert.equal(env.ok, false);
      assert.equal(env.code, 'emergency_pause_env');
      assert.equal((await svc.revokePolicy({ reason: 'owner decision' })).ok, true);
      assert.equal((await admit('e-2')).code, 'recurring_policy_revoked');
      assert.equal((await svc.activatePolicy({ explicitOwnerApproval: true })).ok, false, 'a revoked policy cannot be reactivated');
      assert.equal((await svc.resumePolicy({ explicitOwnerApproval: true })).ok, false);
    });

    test('an expired authorization admits nothing', async () => {
      await livePolicy();
      await Policy.updateOne({}, { $set: { expiresAt: new Date(Date.now() - 1000) } });
      const refused = await admit('x-1');
      assert.equal(refused.code, 'recurring_policy_expired');
      const status = await svc.readRecurringStatus({});
      assert.equal(status.policy.status, 'expired');
      assert.equal(status.spendable, false);
    });

    test('abandoned reservations: unpaid work is released, paid-risk work stays as unresolved exposure', async () => {
      await livePolicy({ maxConcurrentJobs: 2 });
      const unpaid = await admit('a-1');
      const paid = await admit('a-2');
      await svc.markPaidRisk({ reservationToken: paid.reservationToken });
      await Entry.updateMany({}, { $set: { leaseExpiresAt: new Date(Date.now() - 1000) } });
      const reaped = await svc.reapExpiredReservations({});
      assert.equal(reaped.released.length, 1);
      assert.equal(reaped.retained.length, 1);
      const unpaidEntry = await Entry.findOne({ platformContentId: 'a-1' }).lean();
      const paidEntry = await Entry.findOne({ platformContentId: 'a-2' }).lean();
      assert.equal(unpaidEntry.state, 'released');
      assert.equal(paidEntry.state, 'settled');
      assert.equal(paidEntry.unresolvedUnits, svc.toUnits(PER_ITEM));
      assert.equal(paidEntry.confirmedUnits, 0);
      const status = await svc.readRecurringStatus({});
      assert.equal(status.usage.inFlight, 0);
      assert.equal(status.usage.month.unresolvedUsd, PER_ITEM);
      assert.equal((await svc.verifyRecurringLedger({})).ok, true);
      assert.ok(unpaid.ok);
    });
  });

  describe('capacity, history and reconciliation', () => {
    test('reports remaining authorized capacity from the tightest ceiling', async () => {
      await livePolicy({ dailyCeilingUsd: PER_ITEM * 3 + 0.00001, monthlyCeilingUsd: 1 });
      let status = await svc.readRecurringStatus({});
      assert.equal(status.remaining.authorizedItems, 3);
      const reserved = await admit('cap-1');
      await svc.settleRecurringReservation({ reservationToken: reserved.reservationToken, settlement: knownSettlement() });
      status = await svc.readRecurringStatus({});
      assert.equal(status.remaining.authorizedItems, 2, 'real spend of $0.0056 leaves room for two more reservations');
      assert.equal(status.remaining.dailyUsd, Number((PER_ITEM * 3 + 0.00001 - 0.00555992).toFixed(8)), 'the unspent part of the reservation is freed');
      assert.equal(status.remaining.classificationRequestsToday, 7);
      assert.equal(status.limits.maxConcurrentJobs, 1);
      assert.deepEqual(status.entries.map((row) => row.state), ['settled']);
    });

    test('the expenditure verification reports the single-use gap and reconciles the recurring ledger', async () => {
      await livePolicy();
      const reserved = await admit('v-1');
      await svc.settleRecurringReservation({ reservationToken: reserved.reservationToken, settlement: knownSettlement() });
      await UgcMultimediaAuthorization.create({
        code: 'ugc-production-multimedia-2',
        status: 'consumed',
        reservationUsd: 0.0066,
        remainingQuota: 0,
        maxQuota: 1,
        maxDurationSeconds: 30,
        maxFrames: 4,
        maxOutputTokens: 1024,
        promptVersion: 'ugc-genre-prompt-3',
        taxonomyVersion: 'ugc-genres-1',
        classificationModel: 'gpt-6-luna',
        transcriptionModel: 'gpt-transcribe',
        spentUsd: 0.00555992,
        consumedAt: new Date(),
        settlement: { confirmedUsd: 0.00105992, estimatedUsd: 0.0045, unresolvedExposureUsd: 0 },
      });
      const report = await verifyMultimediaExpenditure({});
      assert.equal(report.ok, true);
      assert.equal(report.recurringReconciliation.ok, true);
      assert.equal(report.writes, false);
      assert.equal(report.providerRequests, 0);
      assert.equal(report.unmirroredSingleUseSpentUsd, 0.00555992);
      assert.equal(report.singleUseAuthorizations[0].mirroredToBudgetDays, false);
      assert.equal(report.recurringLedger.length, 1);
      // Corrupting the daily ledger is detected, never silently corrected.
      await BudgetDay.updateOne({}, { $inc: { settledUsd: 0.01 } });
      const corrupted = await verifyMultimediaExpenditure({});
      assert.equal(corrupted.ok, false);
      assert.equal(corrupted.recurringReconciliation.mismatches[0].ledger, 'ugc_budget_days');
    });
  });
});
