'use strict';

/**
 * Financial atomicity of the recurring classification policy.
 *
 * The crash tests do not mock the ledger: they let the real code run against a real (in-memory) MongoDB and
 * stop the "process" after every individual write of an admission, a release and a settlement. A restart then
 * runs the normal housekeeping and the ledgers must be exactly where an uninterrupted run would have left them.
 */

const assert = require('node:assert/strict');
const { after, before, beforeEach, describe, test } = require('node:test');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

const Policy = require('../models/UgcRecurringClassificationPolicy');
const Entry = require('../models/UgcClassificationSpendEntry');
const Period = require('../models/UgcClassificationUsagePeriod');
const BudgetDay = require('../models/UgcBudgetDay');
const UgcClassificationAttempt = require('../models/UgcClassificationAttempt');
const UgcContentClassification = require('../models/UgcContentClassification');
const svc = require('../services/ugc/media/recurringPolicy');

const PER_ITEM = 0.0066;
const TRACKED = new Set(['UgcClassificationSpendEntry', 'UgcClassificationUsagePeriod', 'UgcRecurringClassificationPolicy', 'UgcBudgetDay']);
const WRITE_OPS = new Set(['updateOne', 'updateMany', 'findOneAndUpdate', 'findOneAndReplace', 'replaceOne', 'deleteOne', 'deleteMany', 'insertMany']);

describe('recurring classification financial atomicity', { timeout: 240000 }, () => {
  let mongo;
  const crash = { armed: false, dead: false, writes: 0, after: Infinity };
  const realExec = mongoose.Query.prototype.exec;
  const realSave = mongoose.Model.prototype.save;

  function guard(name) {
    if (!crash.armed || !TRACKED.has(name)) return null;
    if (crash.dead) throw Object.assign(new Error('process stopped'), { crashed: true });
    return true;
  }

  function afterWrite() {
    crash.writes += 1;
    if (crash.writes >= crash.after) {
      crash.dead = true;
      throw Object.assign(new Error('process stopped'), { crashed: true });
    }
  }

  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_recurring_atomicity_test' });
    await Promise.all([Policy.createIndexes(), Entry.createIndexes(), Period.createIndexes(), BudgetDay.createIndexes(), UgcClassificationAttempt.createIndexes(), UgcContentClassification.createIndexes()]);
    mongoose.Query.prototype.exec = async function patchedExec(...args) {
      const name = this.model && this.model.modelName;
      const isWrite = WRITE_OPS.has(this.op);
      if (isWrite && guard(name)) {
        const result = await realExec.apply(this, args);
        afterWrite();
        return result;
      }
      return realExec.apply(this, args);
    };
    mongoose.Model.prototype.save = async function patchedSave(...args) {
      const name = this.constructor && this.constructor.modelName;
      if (guard(name)) {
        const result = await realSave.apply(this, args);
        afterWrite();
        return result;
      }
      return realSave.apply(this, args);
    };
  });

  after(async () => {
    mongoose.Query.prototype.exec = realExec;
    mongoose.Model.prototype.save = realSave;
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
  });

  beforeEach(async () => {
    crash.armed = false;
    crash.dead = false;
    await Promise.all([Policy.deleteMany({}), Entry.deleteMany({}), Period.deleteMany({}), BudgetDay.deleteMany({})]);
  });

  async function policy(overrides = {}, { code = svc.DEFAULT_CODE, now } = {}) {
    await Policy.create({
      code,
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
    const activated = await svc.activatePolicy({ explicitOwnerApproval: true, code, now });
    assert.equal(activated.ok, true, activated.code);
  }

  let counter = 0;
  function admit(label, extra = {}) {
    counter += 1;
    return svc.reserveRecurringClassification({
      contentId: extra.contentId || new mongoose.Types.ObjectId(),
      platformContentId: label || `atomic-${counter}`,
      now: extra.now,
      env: {},
    });
  }

  const known = (confirmed = 0.001, estimated = 0.0045, transcription = true) => ({
    confirmedUsd: confirmed,
    estimatedUsd: estimated,
    unresolvedExposureUsd: 0,
    classification: { submitted: true, state: 'confirmed_usage' },
    transcription: { submitted: transcription, state: 'estimated_upper_bound' },
  });

  async function snapshot(now = new Date()) {
    const status = await svc.readRecurringStatus({ now });
    const period = await Period.findOne({ policyCode: svc.USAGE_ACCOUNT, monthKey: svc.monthKeyOf(now) }).lean();
    const day = await BudgetDay.findOne({ dayKey: svc.dayKeyOf(now), provider: svc.LEDGER_PROVIDER }).lean();
    const live = await Policy.findOne({ status: { $in: ['active', 'paused'] } }).lean();
    return { status, period, day, live };
  }

  function assertEmpty(view, label) {
    assert.equal(view.period ? view.period.monthCommittedUnits : 0, 0, `${label}: month committed`);
    assert.equal(view.period ? view.period.monthReservedUnits : 0, 0, `${label}: month reserved`);
    assert.equal(view.period ? view.period.monthTranscriptionRequests : 0, 0, `${label}: transcription requests`);
    assert.equal(view.period ? view.period.reservedEntryIds.length : 0, 0, `${label}: admitted set`);
    assert.equal(view.day ? Number(view.day.reservedUsd.toFixed(8)) : 0, 0, `${label}: day reserved`);
    assert.equal(view.day ? view.day.reservedQuota : 0, 0, `${label}: day reserved requests`);
    assert.equal(view.day ? view.day.executionIds.length : 0, 0, `${label}: day ledger members`);
    assert.equal(view.live.slots.length, 0, `${label}: concurrency slots`);
    assert.equal(view.live.inFlight, 0, `${label}: in flight`);
  }

  async function runWithCrash(after, operation) {
    Object.assign(crash, { armed: true, dead: false, writes: 0, after });
    let crashed = false;
    let value;
    try {
      value = await operation();
    } catch (error) {
      if (!error || error.crashed !== true) throw error;
      crashed = true;
    }
    const writes = crash.writes;
    crash.armed = false;
    crash.dead = false;
    return { crashed, writes, value };
  }

  describe('a process stopped at every write', () => {
    test('during admission: nothing stays reserved once the lease has passed, and the content can be admitted again', async () => {
      await policy();
      // Learn how many writes an uninterrupted admission performs.
      const probe = await runWithCrash(Infinity, () => admit('probe-1'));
      assert.equal(probe.value.ok, true);
      const total = probe.writes;
      assert.ok(total >= 4, `an admission performs several writes (${total})`);
      await svc.releaseRecurringReservation({ reservationToken: probe.value.reservationToken });
      await Promise.all([Entry.deleteMany({}), Period.deleteMany({}), BudgetDay.deleteMany({}), Policy.updateMany({}, { $set: { slots: [], inFlight: 0 } })]);

      for (let stopAfter = 1; stopAfter <= total; stopAfter += 1) {
        await Promise.all([Entry.deleteMany({}), Period.deleteMany({}), BudgetDay.deleteMany({}), Policy.updateMany({}, { $set: { slots: [], inFlight: 0 } })]);
        const outcome = await runWithCrash(stopAfter, () => admit('crash-admit'));
        assert.equal(outcome.crashed, true, `stop ${stopAfter}`);
        const later = new Date(Date.now() + 10 * 60 * 1000);
        await svc.reapExpiredReservations({ now: later });
        const view = await snapshot();
        assertEmpty(view, `admission stopped after write ${stopAfter}`);
        assert.equal((await svc.verifyRecurringLedger({})).ok, true, `ledger after write ${stopAfter}`);
        const again = await admit('crash-admit');
        assert.equal(again.ok, true, `re-admission after a stop at write ${stopAfter}`);
        await svc.releaseRecurringReservation({ reservationToken: again.reservationToken });
      }
    });

    test('during settlement of a known charge: the ledgers finish exactly as an uninterrupted settlement would', async () => {
      await policy();
      const probeAdmit = await admit('settle-probe');
      const probe = await runWithCrash(Infinity, () => svc.settleRecurringReservation({ reservationToken: probeAdmit.reservationToken, settlement: known() }));
      const total = probe.writes;
      assert.ok(total >= 4, `a settlement performs several writes (${total})`);
      const expectedCommitted = svc.toUnits(0.0055);
      const reference = await snapshot();
      assert.equal(reference.period.monthCommittedUnits, expectedCommitted);

      for (let stopAfter = 1; stopAfter < total; stopAfter += 1) {
        await Promise.all([Entry.deleteMany({}), Period.deleteMany({}), BudgetDay.deleteMany({}), Policy.updateMany({}, { $set: { slots: [], inFlight: 0 } })]);
        const reserved = await admit('settle-crash');
        assert.equal(reserved.ok, true);
        await svc.markPaidRisk({ reservationToken: reserved.reservationToken });
        const outcome = await runWithCrash(stopAfter, () => svc.settleRecurringReservation({ reservationToken: reserved.reservationToken, settlement: known() }));
        assert.equal(outcome.crashed, true, `settlement stopped after write ${stopAfter}`);
        // The restart: housekeeping runs before the next admission.
        const later = new Date(Date.now() + 5 * 60 * 1000);
        await svc.reapExpiredReservations({ now: later });
        const view = await snapshot();
        assert.equal(view.period.monthCommittedUnits, expectedCommitted, `committed after a stop at write ${stopAfter}`);
        assert.equal(view.period.monthReservedUnits, 0, `reserved after a stop at write ${stopAfter}`);
        assert.equal(view.period.monthConfirmedUnits, svc.toUnits(0.001));
        assert.equal(view.period.monthEstimatedUnits, svc.toUnits(0.0045));
        assert.equal(view.period.monthUnresolvedUnits, 0);
        assert.equal(view.period.reservedEntryIds.length, 0);
        assert.equal(Number(view.day.reservedUsd.toFixed(8)), 0);
        assert.equal(Number(view.day.settledUsd.toFixed(8)), 0.0055);
        assert.equal(view.live.slots.length, 0, `slot returned after a stop at write ${stopAfter}`);
        assert.equal((await svc.verifyRecurringLedger({})).ok, true);
        // The restart must not double count.
        await svc.reapExpiredReservations({ now: new Date(later.getTime() + 60 * 1000) });
        assert.equal((await snapshot()).period.monthCommittedUnits, expectedCommitted, 'recovery is idempotent');
      }
    });

    test('during an ambiguous settlement: the full reservation is retained as unresolved and never freed', async () => {
      await policy();
      const probeAdmit = await admit('ambiguous-probe');
      const probe = await runWithCrash(Infinity, () => svc.settleRecurringReservation({ reservationToken: probeAdmit.reservationToken, settlement: null, spentUsd: 0 }));
      const total = probe.writes;
      for (let stopAfter = 1; stopAfter < total; stopAfter += 1) {
        await Promise.all([Entry.deleteMany({}), Period.deleteMany({}), BudgetDay.deleteMany({}), Policy.updateMany({}, { $set: { slots: [], inFlight: 0 } })]);
        const reserved = await admit('ambiguous-crash');
        await svc.markPaidRisk({ reservationToken: reserved.reservationToken });
        const outcome = await runWithCrash(stopAfter, () => svc.settleRecurringReservation({ reservationToken: reserved.reservationToken, settlement: null, spentUsd: 0 }));
        assert.equal(outcome.crashed, true);
        await svc.reapExpiredReservations({ now: new Date(Date.now() + 5 * 60 * 1000) });
        const view = await snapshot();
        assert.equal(view.period.monthCommittedUnits, svc.toUnits(PER_ITEM), `still committed after a stop at write ${stopAfter}`);
        assert.equal(view.period.monthUnresolvedUnits, svc.toUnits(PER_ITEM));
        assert.equal(view.period.monthReservedUnits, 0);
        assert.equal(Number(view.day.reservedUsd.toFixed(8)), PER_ITEM, 'the day ledger keeps the reservation');
        assert.equal(view.day.unsettledExecutionIds.length, 1);
        assert.equal(view.live.slots.length, 0);
        assert.equal((await svc.verifyRecurringLedger({})).ok, true);
      }
    });

    test('during an unpaid release: everything is returned exactly once', async () => {
      await policy();
      const probeAdmit = await admit('release-probe');
      const probe = await runWithCrash(Infinity, () => svc.releaseRecurringReservation({ reservationToken: probeAdmit.reservationToken }));
      const total = probe.writes;
      assert.ok(total >= 3);
      for (let stopAfter = 1; stopAfter < total; stopAfter += 1) {
        await Promise.all([Entry.deleteMany({}), Period.deleteMany({}), BudgetDay.deleteMany({}), Policy.updateMany({}, { $set: { slots: [], inFlight: 0 } })]);
        const reserved = await admit('release-crash');
        const outcome = await runWithCrash(stopAfter, () => svc.releaseRecurringReservation({ reservationToken: reserved.reservationToken }));
        assert.equal(outcome.crashed, true);
        await svc.reapExpiredReservations({ now: new Date(Date.now() + 5 * 60 * 1000) });
        assertEmpty(await snapshot(), `release stopped after write ${stopAfter}`);
        assert.equal((await admit('release-crash')).ok, true, 'the content can be admitted again');
      }
    });
  });

  describe('lease expiry', () => {
    test('an expired unpaid reservation is released and an expired paid-risk reservation is retained as unresolved', async () => {
      await policy({ maxConcurrentJobs: 2 });
      const unpaid = await admit('lease-unpaid');
      const paid = await admit('lease-paid');
      await svc.markPaidRisk({ reservationToken: paid.reservationToken });
      const later = new Date(Date.now() + 6 * 60 * 1000);
      const reaped = await svc.reapExpiredReservations({ now: later });
      assert.equal(reaped.released.length, 1);
      assert.equal(reaped.retained.length, 1);
      const entries = await Entry.find({}).sort({ platformContentId: 1 }).lean();
      const byId = Object.fromEntries(entries.map((row) => [row.platformContentId, row]));
      assert.equal(byId['lease-unpaid'].state, 'released');
      assert.equal(byId['lease-paid'].state, 'settled');
      assert.equal(byId['lease-paid'].unresolvedUnits, svc.toUnits(PER_ITEM));
      assert.equal(byId['lease-paid'].confirmedUnits, 0, 'nothing is invented as confirmed');
      const view = await snapshot();
      assert.equal(view.period.monthCommittedUnits, svc.toUnits(PER_ITEM));
      assert.equal(view.live.slots.length, 0);
      assert.equal((await svc.verifyRecurringLedger({})).ok, true);
    });

    test('a slot taken by a process that stopped before it wrote an entry is returned', async () => {
      await policy();
      await Policy.updateOne({}, { $push: { slots: { token: 'orphan', at: new Date(Date.now() - 10 * 60 * 1000) } }, $inc: { inFlight: 1 } });
      assert.equal((await admit('blocked-by-orphan-slot-fresh')).ok, true, 'the stale slot is swept before the slot check');
    });
  });

  describe('month and day boundaries', () => {
    test('a reservation that crosses midnight and the month end settles against the day and month it was admitted in', async () => {
      const before = new Date('2026-12-31T23:59:50.000Z');
      const after = new Date('2027-01-01T00:00:20.000Z');
      await policy({}, { now: before });
      const reserved = await admit('boundary-1', { now: before });
      assert.equal(reserved.ok, true);
      await svc.markPaidRisk({ reservationToken: reserved.reservationToken, now: before });
      const settled = await svc.settleRecurringReservation({ reservationToken: reserved.reservationToken, settlement: known(), now: after });
      assert.equal(settled.ok, true);
      const december = await Period.findOne({ policyCode: svc.USAGE_ACCOUNT, monthKey: '2026-12' }).lean();
      assert.equal(december.monthCommittedUnits, svc.toUnits(0.0055));
      assert.equal(december.monthReservedUnits, 0);
      assert.equal(await Period.countDocuments({ monthKey: '2027-01' }), 0, 'January was never touched by the December reservation');
      const dayEnd = await BudgetDay.findOne({ dayKey: '2026-12-31', provider: svc.LEDGER_PROVIDER }).lean();
      assert.equal(Number(dayEnd.settledUsd.toFixed(8)), 0.0055);
      assert.equal(Number(dayEnd.reservedUsd.toFixed(8)), 0);
      // The new month and day start empty: daily and monthly ceilings reset, the old spend does not leak into them.
      const next = await admit('boundary-2', { now: after });
      assert.equal(next.ok, true);
      const january = await Period.findOne({ policyCode: svc.USAGE_ACCOUNT, monthKey: '2027-01' }).lean();
      assert.equal(january.monthCommittedUnits, svc.toUnits(PER_ITEM));
      assert.equal((await BudgetDay.findOne({ dayKey: '2027-01-01', provider: svc.LEDGER_PROVIDER }).lean()).settledUsd, 0);
    });

    test('the daily ceiling resets at midnight while the monthly ceiling carries over', async () => {
      const dayOne = new Date('2026-12-10T22:00:00.000Z');
      const dayTwo = new Date('2026-12-11T00:30:00.000Z');
      await policy({ dailyCeilingUsd: PER_ITEM, monthlyCeilingUsd: PER_ITEM * 2 }, { now: dayOne });
      const first = await admit('day-1', { now: dayOne });
      assert.equal(first.ok, true);
      await svc.settleRecurringReservation({ reservationToken: first.reservationToken, settlement: null, spentUsd: 0, now: dayOne });
      const sameDay = await admit('day-1b', { now: dayOne });
      assert.equal(sameDay.code, 'recurring_daily_ceiling');
      const nextDay = await admit('day-2', { now: dayTwo });
      assert.equal(nextDay.ok, true, 'a new day has a fresh daily ceiling');
      await svc.settleRecurringReservation({ reservationToken: nextDay.reservationToken, settlement: null, spentUsd: 0, now: dayTwo });
      const third = await admit('day-3', { now: new Date('2026-12-12T01:00:00.000Z') });
      assert.equal(third.code, 'recurring_monthly_ceiling', 'the month has no room left even on a fresh day');
    });
  });

  describe('pause, revocation and paid-risk exposure', () => {
    test('pause and revoke stop new admissions without disturbing a job that is already running', async () => {
      await policy();
      const running = await admit('running-1');
      await svc.markPaidRisk({ reservationToken: running.reservationToken });
      await svc.pausePolicy({ reason: 'test' });
      assert.equal((await admit('during-pause')).code, 'recurring_policy_paused');
      await svc.revokePolicy({ reason: 'test' });
      assert.equal((await admit('during-revoke')).code, 'recurring_policy_revoked');
      const settled = await svc.settleRecurringReservation({ reservationToken: running.reservationToken, settlement: known() });
      assert.equal(settled.ok, true, 'the running job still settles after the policy is revoked');
      const entry = await Entry.findOne({ platformContentId: 'running-1' }).lean();
      assert.equal(entry.state, 'settled');
      assert.equal((await Policy.findOne({}).lean()).slots.length, 0);
    });

    test('paid-risk exposure is never released without proof, and never after it became unresolved', async () => {
      await policy();
      const reserved = await admit('risk-1');
      await svc.markPaidRisk({ reservationToken: reserved.reservationToken });
      const refused = await svc.releaseRecurringReservation({ reservationToken: reserved.reservationToken });
      assert.equal(refused.ok, false);
      assert.equal(refused.code, 'paid_risk_cannot_release');
      await svc.settleRecurringReservation({ reservationToken: reserved.reservationToken, settlement: null, spentUsd: 0 });
      const after = await svc.releaseRecurringReservation({ reservationToken: reserved.reservationToken, provenUnpaid: true });
      assert.equal(after.ok, false);
      assert.equal((await snapshot()).period.monthUnresolvedUnits, svc.toUnits(PER_ITEM));
      // The unresolved exposure keeps counting against the month and the day, and the slot is free for other content.
      assert.equal((await snapshot()).day.reservedUsd, PER_ITEM);
      assert.equal((await admit('risk-2')).ok, true);
    });

    test('a schema-invalid provider response is still a paid request and settles to its reported usage', async () => {
      await policy();
      const reserved = await admit('invalid-1');
      await svc.markPaidRisk({ reservationToken: reserved.reservationToken });
      const settled = await svc.settleRecurringReservation({
        reservationToken: reserved.reservationToken,
        settlement: { confirmedUsd: 0.00105992, estimatedUsd: 0, unresolvedExposureUsd: 0, classification: { submitted: true, state: 'confirmed_usage' }, transcription: { submitted: false } },
      });
      assert.equal(settled.ok, true);
      assert.equal(settled.confirmedUsd, 0.00105992);
      assert.equal(settled.unresolvedUsd, 0);
      const view = await snapshot();
      assert.equal(view.period.monthCommittedUnits, svc.toUnits(0.00105992));
      assert.equal(view.day.classificationRequests === undefined, true);
      assert.equal(view.day.consumedQuota, 1, 'the request counts toward the daily request ceiling');
    });
  });

  describe('concurrency', () => {
    test('parallel admissions never exceed the concurrency, monthly, daily or per-content limits', async () => {
      await policy({ maxConcurrentJobs: 2, monthlyCeilingUsd: PER_ITEM * 3 + 0.00001, dailyCeilingUsd: PER_ITEM * 3 + 0.00001 });
      const results = await Promise.all(Array.from({ length: 12 }, async (_, index) => {
        const reserved = await admit(`parallel-${index}`);
        if (reserved.ok) {
          await svc.markPaidRisk({ reservationToken: reserved.reservationToken });
          await svc.settleRecurringReservation({ reservationToken: reserved.reservationToken, settlement: null, spentUsd: 0 });
        }
        return reserved;
      }));
      const admitted = results.filter((row) => row.ok).length;
      assert.ok(admitted >= 1 && admitted <= 3, `admitted ${admitted}`);
      const view = await snapshot();
      assert.ok(view.period.monthCommittedUnits <= svc.toUnits(PER_ITEM * 3 + 0.00001) + 1);
      assert.equal(view.live.slots.length, 0);
      assert.equal((await svc.verifyRecurringLedger({})).ok, true);
    });

    test('two simultaneous requests for one content id admit exactly once', async () => {
      await policy({ maxConcurrentJobs: 2 });
      const contentId = new mongoose.Types.ObjectId();
      const [first, second] = await Promise.all([admit('same-content', { contentId }), admit('same-content', { contentId })]);
      assert.equal([first, second].filter((row) => row.ok).length, 1);
      assert.equal(await Entry.countDocuments({ platformContentId: 'same-content' }), 1);
      assert.equal((await snapshot()).live.slots.length, 1, 'the loser returned its slot');
    });
  });

  describe('replacing or restarting a policy', () => {
    test('a replacement policy inherits the month and day spending and cannot re-admit paid content', async () => {
      await policy();
      const paid = await admit('paid-content');
      await svc.markPaidRisk({ reservationToken: paid.reservationToken });
      await svc.settleRecurringReservation({ reservationToken: paid.reservationToken, settlement: known() });
      const before = await snapshot();
      await svc.revokePolicy({ reason: 'replace' });
      // Preparing the same code again changes nothing, and a new code starts with the same month totals.
      assert.equal((await svc.preparePolicy({})).created, false);
      const second = await svc.preparePolicy({ code: 'ugc-recurring-classification-2' });
      assert.equal(second.created, true);
      assert.equal((await svc.activatePolicy({ explicitOwnerApproval: true, code: 'ugc-recurring-classification-2' })).ok, true);
      const after = await snapshot();
      assert.equal(after.period.monthCommittedUnits, before.period.monthCommittedUnits, 'month spending survives the replacement');
      assert.equal(after.status.usage.month.committedUsd, 0.0055);
      assert.equal(Number(after.day.settledUsd.toFixed(8)), 0.0055);
      assert.equal((await admit('paid-content')).code, 'content_already_admitted', 'the same content is never charged twice');
      // The month ceiling of the new policy counts what the old one spent.
      await Policy.updateOne({ code: 'ugc-recurring-classification-2' }, { $set: { monthlyCeilingUsd: 0.0055 + PER_ITEM - 0.001 } });
      assert.equal((await admit('fresh-content')).code, 'recurring_monthly_ceiling');
    });

    test('a replacement cannot be activated while the previous policy still has a reservation in flight', async () => {
      await policy();
      const running = await admit('inflight-1');
      await svc.revokePolicy({ reason: 'replace' });
      await svc.preparePolicy({ code: 'ugc-recurring-classification-2' });
      const refused = await svc.activatePolicy({ explicitOwnerApproval: true, code: 'ugc-recurring-classification-2' });
      assert.equal(refused.ok, false);
      assert.equal(refused.code, 'previous_policy_jobs_in_flight');
      await svc.releaseRecurringReservation({ reservationToken: running.reservationToken });
      assert.equal((await svc.activatePolicy({ explicitOwnerApproval: true, code: 'ugc-recurring-classification-2' })).ok, true);
    });
  });

  describe('database uniqueness', () => {
    test('the indexes themselves refuse duplicates, independent of application code', async () => {
      const contentId = new mongoose.Types.ObjectId();
      const entry = (overrides = {}) => ({ policyCode: 'a', contentId, platformContentId: 'dup', dayKey: '2026-12-04', monthKey: '2026-12', state: 'released', phase: 'admitted', reservedUnits: 0, ...overrides });
      await Entry.collection.insertOne(entry());
      await assert.rejects(Entry.collection.insertOne(entry({ policyCode: 'another-policy' })), /E11000/, 'one entry per content across policies');
      await Period.collection.insertOne({ policyCode: svc.USAGE_ACCOUNT, monthKey: '2026-12' });
      await assert.rejects(Period.collection.insertOne({ policyCode: svc.USAGE_ACCOUNT, monthKey: '2026-12' }), /E11000/, 'one usage period per month');
      const base = { platform: 'instagram', promptVersion: 'p', taxonomyVersion: 't', monthlyCeilingUsd: 1, dailyCeilingUsd: 0.05, maxPerContentUsd: 0.0066, maxClassificationRequestsPerDay: 1, maxTranscriptionRequestsPerDay: 1, maxConcurrentJobs: 1, maxDurationSeconds: 60, maxFrames: 4, maxOutputTokens: 1024, retries: 0, inFlight: 0, slots: [] };
      await Policy.collection.insertOne({ ...base, code: 'live-1', status: 'active' });
      await assert.rejects(Policy.collection.insertOne({ ...base, code: 'live-2', status: 'paused' }), /E11000/, 'only one live policy');
      await Policy.collection.insertOne({ ...base, code: 'revoked-1', status: 'revoked' });
      await assert.rejects(Policy.collection.insertOne({ ...base, code: 'live-1', status: 'revoked' }), /E11000/, 'policy codes are unique');
      await BudgetDay.collection.insertOne({ dayKey: '2026-12-04', provider: svc.LEDGER_PROVIDER, reservedUsd: 0, settledUsd: 0, reservedQuota: 0, consumedQuota: 0, executionIds: [] });
      await assert.rejects(BudgetDay.collection.insertOne({ dayKey: '2026-12-04', provider: svc.LEDGER_PROVIDER, reservedUsd: 0, settledUsd: 0, reservedQuota: 0, consumedQuota: 0, executionIds: [] }), /E11000/, 'one ledger row per provider day');
      // The permanent classification and submission locks.
      const attempt = (overrides = {}) => ({ idempotencyKey: `content:${contentId}`, contentId, platform: 'instagram', platformContentId: 'dup', evidenceFingerprint: 'f', taxonomyVersion: 't', promptVersion: 'p', modelId: 'm', status: 'pending', ...overrides });
      await UgcClassificationAttempt.collection.insertOne(attempt());
      await assert.rejects(UgcClassificationAttempt.collection.insertOne(attempt({ idempotencyKey: 'other-key' })), /E11000/, 'one attempt per content');
      const classification = (version, active) => ({ contentId, platform: 'instagram', platformContentId: 'dup', version, active, evidenceFingerprint: `f${version}`, taxonomyVersion: 't', promptVersion: 'p', modelId: 'm' });
      await UgcContentClassification.collection.insertOne(classification(1, true));
      await assert.rejects(UgcContentClassification.collection.insertOne(classification(2, true)), /E11000/, 'one active classification per content');
      await UgcContentClassification.collection.insertOne(classification(2, false));
    });
  });
});
