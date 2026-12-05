'use strict';

const { randomUUID } = require('crypto');
const mongoose = require('mongoose');
const UgcRecurringClassificationPolicy = require('../../../models/UgcRecurringClassificationPolicy');
const UgcClassificationSpendEntry = require('../../../models/UgcClassificationSpendEntry');
const UgcClassificationUsagePeriod = require('../../../models/UgcClassificationUsagePeriod');
const UgcBudgetDay = require('../../../models/UgcBudgetDay');
const UgcMediaHandoff = require('../../../models/UgcMediaHandoff');
const {
  reserveWithinLegacyLimits,
  settleKnownCharge,
  markChargeUnsettled,
  accountQuota,
} = require('../execution/budget');
const { PROMPT_VERSION } = require('../classification/prompt');
const { estimateTranscriptionUsd } = require('./transcribe');
const { recurringWorstCases } = require('./recurringExposure');

/**
 * Bounded recurring classification authorization.
 *
 * Reuses the existing provider ledger (ugc_budget_days) for the daily dollar and classification request
 * ceilings and adds one monthly document for the monthly ceiling and the daily transcription counter.
 * Every cap is enforced by a conditional atomic update, so concurrent reservations can never overshoot.
 * Nothing here activates itself: a policy is created prepared_inactive and only an explicit owner action
 * (scripts/ugcActivateRecurringClassification.js) can make it spendable.
 */

const UNIT = 1e8;
const LEDGER_PROVIDER = 'openai-multimedia-classification';
const DEFAULT_CODE = 'ugc-recurring-classification-1';
const LEASE_MS = 5 * 60 * 1000;
const MAX_ACTIVATION_DAYS = 62;
const DEFAULT_ACTIVATION_DAYS = 31;
const EPSILON_UNITS = 1;

function toUnits(usd) {
  const value = Number(usd);
  return Number.isFinite(value) && value > 0 ? Math.round(value * UNIT) : 0;
}

function fromUnits(units) {
  return Number((Number(units || 0) / UNIT).toFixed(8));
}

function mongoReady() {
  return mongoose.connection && mongoose.connection.readyState === 1;
}

function dayKeyOf(date) {
  return new Date(date).toISOString().slice(0, 10);
}

function monthKeyOf(date) {
  return new Date(date).toISOString().slice(0, 7);
}

function dayField(dayKey) {
  return `d${dayKey.replace(/-/g, '')}`;
}

function isDuplicateKey(err) {
  return Boolean(err && (err.code === 11000 || err.code === 11001));
}

/**
 * Planning arithmetic from verified pricing and realistic request bounds. Pure and deterministic.
 * The exchange rate is an input, never fetched, and is reported as unverified.
 */
function planRecurringBudget(input = {}) {
  const monthlyInr = Number(input.monthlyInr) > 0 ? Number(input.monthlyInr) : 150;
  const inrPerUsd = Number(input.inrPerUsd) > 0 ? Number(input.inrPerUsd) : 94;
  const maxVideoSeconds = Number(input.maxDurationSeconds) > 0 ? Number(input.maxDurationSeconds) : 60;
  const derivedMonthlyUsd = monthlyInr / inrPerUsd;
  // Worst cases come from the real prompt, schema, evidence caps, frame cap and output allowance (recurringExposure.js).
  const approvedPerContentUsd = Number(input.perContentUsd) > 0 ? Number(input.perContentUsd) : 0.0066;
  const maxFrames = 4;
  const worst = recurringWorstCases({ maxDurationSeconds: maxVideoSeconds, maxFrames, maxPerContentUsd: approvedPerContentUsd });
  const transcription = estimateTranscriptionUsd(maxVideoSeconds);
  const videoClassification = { maximumReservationUsd: worst.speechReel.classificationUsd };
  const imageClassification = { maximumReservationUsd: Math.max(worst.singleImage.classificationUsd, worst.carousel.classificationUsd) };
  const worstVideoUsd = worst.speechReel.totalUsd;
  const worstImageUsd = Number(Math.max(worst.singleImage.totalUsd, worst.carousel.totalUsd).toFixed(6));
  // Observed in the live v3 test: 6,780 input tokens, 425 output tokens, plus one billed minute of audio.
  const observedVideoUsd = Number(input.observedVideoUsd) > 0 ? Number(input.observedVideoUsd) : 0.00555992;
  // The approved per-content ceiling is an input, never silently raised: an item that does not fit is refused before submission.
  const perContentUsd = approvedPerContentUsd;
  // Round the monthly ceiling down to a whole cent so the INR budget is never exceeded by rounding.
  const monthlyCeilingUsd = Number(input.monthlyCeilingUsd) > 0
    ? Number(input.monthlyCeilingUsd)
    : Math.floor(derivedMonthlyUsd * 100) / 100 - 0.05;
  const perDayItems = Number(input.maxClassificationRequestsPerDay) > 0 ? Number(input.maxClassificationRequestsPerDay) : 8;
  const dailyCeilingUsd = Number(input.dailyCeilingUsd) > 0
    ? Number(input.dailyCeilingUsd)
    : Number((perDayItems * perContentUsd).toFixed(4));
  const monthlyCeilingRounded = Number(monthlyCeilingUsd.toFixed(2));
  return {
    planning: {
      monthlyInr,
      inrPerUsd,
      derivedMonthlyUsd: Number(derivedMonthlyUsd.toFixed(4)),
      exchangeRateVerified: false,
      note: 'Planning only. The INR to USD rate is an owner-supplied assumption and is not a live quote.',
    },
    pricing: {
      classificationModel: 'gpt-6-luna',
      transcriptionModel: 'gpt-transcribe',
      transcriptionUsdPerMinute: transcription.usdPerMinute,
      transcriptionBilledMinutesAtMaxDuration: transcription.billedMinutes,
      classificationCeilingVideoUsd: videoClassification.maximumReservationUsd,
      classificationCeilingImageUsd: imageClassification.maximumReservationUsd,
      imageMultiplierVerifiedForGpt6Luna: false,
      imageMultiplierNote: 'Image tokens use a planning multiplier that is not verified for gpt-6-luna. The figures bound a request for planning and refusal before submission; they are not a provider billing guarantee.',
      observedLiveVideoUsd: observedVideoUsd,
    },
    worstCaseRequests: worst,
    perItemUsd: {
      worstCaseVideoWithSpeech: worstVideoUsd,
      worstCaseImageOrCarousel: worstImageUsd,
      observedVideoWithSpeech: observedVideoUsd,
    },
    ceilings: {
      monthlyCeilingUsd: monthlyCeilingRounded,
      dailyCeilingUsd,
      maxPerContentUsd: perContentUsd,
      maxClassificationRequestsPerDay: perDayItems,
      maxTranscriptionRequestsPerDay: Number(input.maxTranscriptionRequestsPerDay) > 0 ? Number(input.maxTranscriptionRequestsPerDay) : perDayItems,
      maxConcurrentJobs: 1,
      maxDurationSeconds: maxVideoSeconds,
      maxFrames,
    },
    capacity: {
      monthlyReelsAtWorstCase: Math.floor(monthlyCeilingRounded / perContentUsd),
      monthlyReelsAtObservedCost: Math.floor(monthlyCeilingRounded / observedVideoUsd),
      monthlyImagesAtWorstCase: Math.floor(monthlyCeilingRounded / worstImageUsd),
      dailyItemsAtWorstCase: Math.min(perDayItems, Math.floor(dailyCeilingUsd / perContentUsd)),
      note: 'Capacity assumes every item is reserved at the per-content ceiling. Settling to actual usage frees the difference.',
    },
  };
}

async function readPolicy(code) {
  if (code) return UgcRecurringClassificationPolicy.findOne({ code }).lean();
  return UgcRecurringClassificationPolicy.findOne({ status: { $in: ['active', 'paused'] } }).lean();
}

async function preparePolicy(options = {}) {
  if (!mongoReady()) return { ok: false, code: 'mongo_unavailable' };
  const now = options.now || new Date();
  const plan = planRecurringBudget(options.plan || {});
  const code = options.code || DEFAULT_CODE;
  const existing = await UgcRecurringClassificationPolicy.findOne({ code }).lean();
  if (existing) return { ok: true, code: 'already_present', created: false, policy: existing, plan };
  const policy = await UgcRecurringClassificationPolicy.create({
    code,
    status: 'prepared_inactive',
    promptVersion: PROMPT_VERSION,
    taxonomyVersion: 'ugc-genres-1',
    ...plan.ceilings,
    planning: plan.planning,
    notes: 'Prepared inactive. The owner must explicitly activate it before any recurring spend.',
    audit: [{ action: 'prepared_inactive', at: now, actorId: options.actorId || null, note: 'Recurring classification policy prepared. Not activated.' }],
  });
  return { ok: true, code: 'prepared_inactive', created: true, policy: policy.toObject(), plan };
}

async function activatePolicy(options = {}) {
  if (options.explicitOwnerApproval !== true) {
    return { ok: false, code: 'explicit_owner_approval_required', message: 'Activation requires explicitOwnerApproval: true.' };
  }
  if (!mongoReady()) return { ok: false, code: 'mongo_unavailable' };
  const now = options.now || new Date();
  const days = Math.min(MAX_ACTIVATION_DAYS, Math.max(1, Number(options.activationDays) || DEFAULT_ACTIVATION_DAYS));
  const expiresAt = options.expiresAt ? new Date(options.expiresAt) : new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
  if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= now.getTime()
    || expiresAt.getTime() - now.getTime() > MAX_ACTIVATION_DAYS * 24 * 60 * 60 * 1000) {
    return { ok: false, code: 'invalid_expiry', message: `Expiry must be in the future and within ${MAX_ACTIVATION_DAYS} days.` };
  }
  const code = options.code || DEFAULT_CODE;
  // A replacement policy must not start while a previous policy still has jobs between admission and settlement.
  await reapExpiredReservations({ now });
  const otherJobs = await UgcClassificationSpendEntry.exists({ state: 'reserved', policyCode: { $ne: code } });
  if (otherJobs) return { ok: false, code: 'previous_policy_jobs_in_flight', message: 'A previous policy still has reservations in flight.' };
  try {
    const doc = await UgcRecurringClassificationPolicy.findOneAndUpdate(
      { code, status: 'prepared_inactive' },
      {
        $set: { status: 'active', activatedAt: now, activatedBy: options.actorId || null, expiresAt },
        $push: { audit: { action: 'activated', at: now, actorId: options.actorId || null, note: (options.note || 'Owner explicitly activated recurring classification.').slice(0, 200) } },
      },
      { new: true }
    ).lean();
    if (!doc) {
      const current = await UgcRecurringClassificationPolicy.findOne({ code }).lean();
      return { ok: false, code: current ? `cannot_activate_from_${current.status}` : 'policy_missing', policy: current };
    }
    return { ok: true, code: 'activated', policy: doc };
  } catch (err) {
    if (isDuplicateKey(err)) return { ok: false, code: 'another_policy_is_live' };
    throw err;
  }
}

async function pausePolicy(options = {}) {
  if (!mongoReady()) return { ok: false, code: 'mongo_unavailable' };
  const now = options.now || new Date();
  const code = options.code || DEFAULT_CODE;
  const doc = await UgcRecurringClassificationPolicy.findOneAndUpdate(
    { code, status: 'active' },
    {
      $set: { status: 'paused', pausedAt: now, pausedBy: options.actorId || null, pauseReason: String(options.reason || 'Emergency pause.').slice(0, 200) },
      $push: { audit: { action: 'paused', at: now, actorId: options.actorId || null, note: String(options.reason || 'Emergency pause.').slice(0, 200) } },
    },
    { new: true }
  ).lean();
  if (!doc) {
    const current = await UgcRecurringClassificationPolicy.findOne({ code }).lean();
    return { ok: false, code: current ? `cannot_pause_from_${current.status}` : 'policy_missing', policy: current };
  }
  return { ok: true, code: 'paused', policy: doc };
}

async function resumePolicy(options = {}) {
  if (options.explicitOwnerApproval !== true) {
    return { ok: false, code: 'explicit_owner_approval_required' };
  }
  if (!mongoReady()) return { ok: false, code: 'mongo_unavailable' };
  const now = options.now || new Date();
  const code = options.code || DEFAULT_CODE;
  const doc = await UgcRecurringClassificationPolicy.findOneAndUpdate(
    { code, status: 'paused' },
    {
      $set: { status: 'active', pausedAt: null, pausedBy: null, pauseReason: null },
      $push: { audit: { action: 'resumed', at: now, actorId: options.actorId || null, note: String(options.note || 'Owner resumed recurring classification.').slice(0, 200) } },
    },
    { new: true }
  ).lean();
  if (!doc) {
    const current = await UgcRecurringClassificationPolicy.findOne({ code }).lean();
    return { ok: false, code: current ? `cannot_resume_from_${current.status}` : 'policy_missing', policy: current };
  }
  return { ok: true, code: 'resumed', policy: doc };
}

async function revokePolicy(options = {}) {
  if (!mongoReady()) return { ok: false, code: 'mongo_unavailable' };
  const now = options.now || new Date();
  const code = options.code || DEFAULT_CODE;
  const doc = await UgcRecurringClassificationPolicy.findOneAndUpdate(
    { code, status: { $in: ['prepared_inactive', 'active', 'paused'] } },
    {
      $set: { status: 'revoked', revokedAt: now, revokedBy: options.actorId || null, revokeReason: String(options.reason || 'Revoked.').slice(0, 200) },
      $push: { audit: { action: 'revoked', at: now, actorId: options.actorId || null, note: String(options.reason || 'Revoked.').slice(0, 200) } },
    },
    { new: true }
  ).lean();
  if (!doc) {
    const current = await UgcRecurringClassificationPolicy.findOne({ code }).lean();
    return { ok: false, code: current ? `cannot_revoke_from_${current.status}` : 'policy_missing', policy: current };
  }
  return { ok: true, code: 'revoked', policy: doc };
}

/**
 * Read-only check that a policy can spend right now. Does not reserve anything.
 */
async function assertRecurringAuthorized(options = {}) {
  const env = options.env || process.env;
  const now = options.now || new Date();
  if (!mongoReady()) return { ok: false, code: 'mongo_unavailable', executable: false };
  if (env.UGC_EMERGENCY_PAUSE === 'true') return { ok: false, code: 'emergency_pause_env', executable: false };
  const policy = (await readPolicy(options.code))
    || (options.code ? null : await UgcRecurringClassificationPolicy.findOne({}).sort({ createdAt: -1 }).lean());
  if (!policy) return { ok: false, code: 'recurring_policy_missing', executable: false };
  if (policy.status === 'prepared_inactive') return { ok: false, code: 'recurring_policy_inactive', executable: false, policy };
  if (policy.status === 'paused') return { ok: false, code: 'recurring_policy_paused', executable: false, policy };
  if (policy.status === 'revoked') return { ok: false, code: 'recurring_policy_revoked', executable: false, policy };
  if (policy.status !== 'active') return { ok: false, code: 'recurring_policy_closed', executable: false, policy };
  if (!policy.expiresAt || new Date(policy.expiresAt).getTime() <= now.getTime()) {
    return { ok: false, code: 'recurring_policy_expired', executable: false, policy };
  }
  return { ok: true, code: 'recurring_policy_active', executable: true, policy };
}

// Spend and month counters are shared by every policy code: replacing, restarting or re-preparing a
// policy can never reset what was already committed in the same accounting period.
const USAGE_ACCOUNT = 'ugc-recurring-classification';
const FINALIZE_GRACE_MS = 30 * 1000;

async function ensurePeriod(monthKey) {
  try {
    await UgcClassificationUsagePeriod.updateOne(
      { policyCode: USAGE_ACCOUNT, monthKey },
      { $setOnInsert: { policyCode: USAGE_ACCOUNT, monthKey, days: {}, reservedEntryIds: [] } },
      { upsert: true }
    );
  } catch (err) {
    if (!isDuplicateKey(err)) throw err;
  }
}

/** Takes one concurrency slot. The slot is a token on the policy, so releasing it is idempotent. */
async function acquireSlot(policy, token, now) {
  return UgcRecurringClassificationPolicy.findOneAndUpdate(
    {
      code: policy.code,
      status: 'active',
      $expr: { $lt: [{ $size: { $ifNull: ['$slots', []] } }, '$maxConcurrentJobs'] },
    },
    { $inc: { inFlight: 1 }, $push: { slots: { token, at: now } } },
    { new: true }
  ).lean();
}

async function releaseSlot(policyCode, token) {
  if (!token) return;
  await UgcRecurringClassificationPolicy.updateOne(
    { code: policyCode, 'slots.token': token },
    { $pull: { slots: { token } }, $inc: { inFlight: -1 } }
  );
}

/**
 * Undoes whatever part of an admission was applied. Each step is gated on its own membership marker
 * (the month document lists admitted entry ids; the day ledger lists execution ids), so running it
 * twice, or after a crash at any point, never subtracts anything more than once.
 */
async function undoAdmission(entry) {
  const units = entry.reservedUnits;
  const period = await UgcClassificationUsagePeriod.findOneAndUpdate(
    { policyCode: USAGE_ACCOUNT, monthKey: entry.monthKey, reservedEntryIds: entry._id },
    {
      $inc: {
        monthCommittedUnits: -units,
        monthReservedUnits: -units,
        monthClassificationRequests: -1,
        monthTranscriptionRequests: -1,
        [`days.${dayField(entry.dayKey)}.transcriptionRequests`]: -1,
      },
      $pull: { reservedEntryIds: entry._id },
    },
    { new: false }
  ).lean();
  await UgcBudgetDay.updateOne(
    { dayKey: entry.dayKey, provider: LEDGER_PROVIDER, executionIds: entry._id, settledExecutionIds: { $ne: entry._id } },
    { $inc: { reservedUsd: -fromUnits(units), reservedQuota: -1 }, $pull: { executionIds: entry._id } }
  );
  return Boolean(period);
}

async function finalizeRelease(entry) {
  await undoAdmission(entry);
  await releaseSlot(entry.policyCode, entry.slotToken);
  await UgcClassificationSpendEntry.updateOne({ _id: entry._id }, { $set: { 'finalization.pending': false } });
}

async function finalizeSettlement(entry) {
  const reserved = entry.reservedUnits;
  const ambiguous = entry.finalization && entry.finalization.ambiguous === true;
  const known = entry.confirmedUnits + entry.estimatedUnits;
  const inc = {
    monthReservedUnits: -reserved,
    monthConfirmedUnits: entry.confirmedUnits,
    monthEstimatedUnits: entry.estimatedUnits,
    monthUnresolvedUnits: entry.unresolvedUnits,
    monthCommittedUnits: ambiguous ? 0 : known - reserved,
  };
  // Unused request slots are returned; a request that reached the provider keeps its slot.
  if (entry.finalization && entry.finalization.returnTranscriptionSlot === true) {
    inc.monthTranscriptionRequests = -1;
    inc[`days.${dayField(entry.dayKey)}.transcriptionRequests`] = -1;
  }
  // Applied once: only while the entry is still a member of the month's admitted set.
  await UgcClassificationUsagePeriod.updateOne(
    { policyCode: USAGE_ACCOUNT, monthKey: entry.monthKey, reservedEntryIds: entry._id },
    { $inc: inc, $pull: { reservedEntryIds: entry._id } }
  );
  if (ambiguous) {
    await markChargeUnsettled({ dayKey: entry.dayKey, provider: LEDGER_PROVIDER, executionId: entry._id });
  } else {
    const settled = await settleKnownCharge({
      dayKey: entry.dayKey,
      provider: LEDGER_PROVIDER,
      executionId: entry._id,
      reservedUsd: fromUnits(reserved),
      actualUsd: fromUnits(known),
    });
    if (!settled.ok && settled.code !== 'already_settled') {
      console.error('[ugc] recurring daily ledger settle did not apply');
    }
  }
  await accountQuota({ dayKey: entry.dayKey, provider: LEDGER_PROVIDER, executionId: entry._id, knownUnits: 1 }).catch(() => null);
  await releaseSlot(entry.policyCode, entry.slotToken);
  await UgcClassificationSpendEntry.updateOne({ _id: entry._id }, { $set: { 'finalization.pending': false } });
}

/** Re-runs the idempotent finalization of entries whose process stopped between the claim and the last ledger update. */
async function recoverPendingFinalizations(options = {}) {
  const now = options.now || new Date();
  const cutoff = new Date(now.getTime() - (options.graceMs != null ? options.graceMs : FINALIZE_GRACE_MS));
  const pending = await UgcClassificationSpendEntry.find({ 'finalization.pending': true, 'finalization.at': { $lte: cutoff } }).limit(20).lean();
  const recovered = [];
  for (const entry of pending) {
    if (entry.state === 'settled') await finalizeSettlement(entry);
    else if (entry.state === 'released') await finalizeRelease(entry);
    else continue;
    recovered.push(String(entry._id));
  }
  return recovered;
}

/** Slots whose holder died before an entry existed (or whose entry is long finished) are returned. */
async function sweepOrphanSlots(options = {}) {
  const now = options.now || new Date();
  const cutoff = new Date(now.getTime() - LEASE_MS);
  const policies = await UgcRecurringClassificationPolicy.find({ 'slots.at': { $lte: cutoff } }).select('code slots').lean();
  const freed = [];
  for (const policy of policies) {
    for (const slot of policy.slots || []) {
      if (new Date(slot.at).getTime() > cutoff.getTime()) continue;
      const entry = await UgcClassificationSpendEntry.findOne({ slotToken: slot.token }).select('state finalization').lean();
      const live = entry && (entry.state === 'reserved' || (entry.finalization && entry.finalization.pending === true));
      if (live) continue;
      await releaseSlot(policy.code, slot.token);
      freed.push(slot.token);
    }
  }
  return freed;
}

async function decrementInFlight(code, token) {
  await releaseSlot(code, token);
}

const WAITING_OUTCOMES = Object.freeze({
  recurring_monthly_ceiling: 'waiting_for_budget',
  recurring_daily_ceiling: 'waiting_for_budget',
  recurring_transcription_daily_limit: 'waiting_for_budget',
  recurring_concurrency_limit: 'waiting_for_concurrency',
});

/** Remembers that a content item was refused only because of a limit, so it stays visible. */
async function recordWaiting(options = {}) {
  const now = options.now || new Date();
  const outcomeCode = options.outcomeCode;
  if (!WAITING_OUTCOMES[outcomeCode] || !options.contentId || !options.platformContentId) return { ok: false };
  const base = {
    policyCode: options.policyCode,
    contentId: options.contentId,
    platformContentId: String(options.platformContentId),
    dayKey: dayKeyOf(now),
    monthKey: monthKeyOf(now),
    state: 'released',
    phase: 'admitted',
    reservedUnits: 0,
    outcomeCode,
    releasedAt: now,
  };
  try {
    await UgcClassificationSpendEntry.updateOne(
      { platformContentId: base.platformContentId },
      { $setOnInsert: base },
      { upsert: true }
    );
  } catch (err) {
    if (!isDuplicateKey(err)) throw err;
  }
  // Only an entry that is already released (nothing held, nothing paid) may have its reason refreshed.
  await UgcClassificationSpendEntry.updateOne(
    { platformContentId: base.platformContentId, state: 'released', 'finalization.pending': { $ne: true } },
    { $set: { outcomeCode, releasedAt: now } }
  );
  return { ok: true };
}

/**
 * Atomically admit one content item against every ceiling. On success the item holds a reservation at
 * the per-content ceiling. On refusal nothing remains reserved and the refusal names the ceiling that blocked it.
 */
async function reserveRecurringClassification(options = {}) {
  const now = options.now || new Date();
  const authorized = await assertRecurringAuthorized({ env: options.env, now, code: options.code });
  if (!authorized.ok) return { ok: false, code: authorized.code, reservationToken: null, authorization: null };
  const policy = authorized.policy;
  if (!options.contentId || !options.platformContentId) {
    return { ok: false, code: 'content_identity_required', reservationToken: null };
  }

  await reapExpiredReservations({ now });

  const units = toUnits(policy.maxPerContentUsd);
  const dayKey = dayKeyOf(now);
  const monthKey = monthKeyOf(now);
  const field = dayField(dayKey);
  const reservationToken = randomUUID().replace(/-/g, '');
  const waitingBase = { policyCode: policy.code, contentId: options.contentId, platformContentId: options.platformContentId, now };

  // 1. Concurrency: a slot token on the policy.
  const slot = await acquireSlot(policy, reservationToken, now);
  if (!slot) {
    await recordWaiting({ ...waitingBase, outcomeCode: 'recurring_concurrency_limit' });
    return { ok: false, code: 'recurring_concurrency_limit', reservationToken: null, authorization: policy };
  }

  // 2. Per-content uniqueness across every policy: one admission per canonical content id, ever, unless it was released unpaid.
  let entry = null;
  try {
    entry = await UgcClassificationSpendEntry.create({
      policyCode: policy.code,
      contentId: options.contentId,
      platformContentId: String(options.platformContentId),
      dayKey,
      monthKey,
      state: 'reserved',
      phase: 'admitted',
      reservationToken,
      slotToken: reservationToken,
      reservedUnits: units,
      leaseExpiresAt: new Date(now.getTime() + LEASE_MS),
      audit: [{ action: 'reserved', at: now, note: String(options.note || 'Reserved before multimedia processing.').slice(0, 200) }],
    });
  } catch (err) {
    if (!isDuplicateKey(err)) {
      await releaseSlot(policy.code, reservationToken);
      throw err;
    }
    entry = await UgcClassificationSpendEntry.findOneAndUpdate(
      { platformContentId: String(options.platformContentId), state: 'released', 'finalization.pending': { $ne: true } },
      {
        $set: {
          policyCode: policy.code,
          contentId: options.contentId,
          dayKey,
          monthKey,
          state: 'reserved',
          phase: 'admitted',
          reservationToken,
          slotToken: reservationToken,
          reservedUnits: units,
          confirmedUnits: 0,
          estimatedUnits: 0,
          unresolvedUnits: 0,
          overrunUnits: 0,
          outcomeCode: null,
          releasedAt: null,
          leaseExpiresAt: new Date(now.getTime() + LEASE_MS),
          finalization: { pending: false },
        },
        $push: { audit: { $each: [{ action: 'reserved_again', at: now, note: 'Reopened after an unpaid release.' }], $slice: -20 } },
      },
      { new: true }
    );
    if (!entry) {
      await releaseSlot(policy.code, reservationToken);
      return { ok: false, code: 'content_already_admitted', reservationToken: null, authorization: policy };
    }
  }

  // 3. Monthly dollar ceiling and daily transcription request ceiling, shared by every policy.
  await ensurePeriod(monthKey);
  const monthlyUnits = toUnits(policy.monthlyCeilingUsd) + EPSILON_UNITS;
  const transcriptionPath = `$days.${field}.transcriptionRequests`;
  const periodUpdate = await UgcClassificationUsagePeriod.findOneAndUpdate(
    {
      policyCode: USAGE_ACCOUNT,
      monthKey,
      reservedEntryIds: { $ne: entry._id },
      $expr: {
        $and: [
          { $lte: [{ $add: ['$monthCommittedUnits', units] }, monthlyUnits] },
          { $lt: [{ $ifNull: [transcriptionPath, 0] }, policy.maxTranscriptionRequestsPerDay] },
        ],
      },
    },
    {
      $inc: {
        monthCommittedUnits: units,
        monthReservedUnits: units,
        monthClassificationRequests: 1,
        monthTranscriptionRequests: 1,
        [`days.${field}.transcriptionRequests`]: 1,
      },
      $addToSet: { reservedEntryIds: entry._id },
    },
    { new: true }
  ).lean();
  if (!periodUpdate) {
    const current = await UgcClassificationUsagePeriod.findOne({ policyCode: USAGE_ACCOUNT, monthKey }).lean();
    const monthlyBlocked = current && (current.monthCommittedUnits + units > monthlyUnits);
    const code = monthlyBlocked ? 'recurring_monthly_ceiling' : 'recurring_transcription_daily_limit';
    await releaseFreshEntry(entry, now, code);
    return { ok: false, code, reservationToken: null, authorization: policy };
  }

  // 4. Daily dollar ceiling and daily classification request ceiling (existing provider ledger).
  let ledger;
  try {
    ledger = await reserveWithinLegacyLimits({
      dayKey,
      provider: LEDGER_PROVIDER,
      executionId: entry._id,
      usd: fromUnits(units),
      quota: 1,
      policy: { dailyLimitUsd: policy.dailyCeilingUsd + 1e-9, dailyQuotaUnits: policy.maxClassificationRequestsPerDay },
    });
  } catch (err) {
    await releaseFreshEntry(entry, now, 'recurring_ledger_error');
    throw err;
  }
  if (!ledger.ok) {
    await releaseFreshEntry(entry, now, 'recurring_daily_ceiling');
    return { ok: false, code: 'recurring_daily_ceiling', reservationToken: null, authorization: policy };
  }

  return {
    ok: true,
    code: 'reserved',
    reservationToken,
    entryId: String(entry._id),
    authorization: { code: policy.code, reservationUsd: policy.maxPerContentUsd, kind: 'recurring_policy' },
    policy,
  };
}

/** Releases an admission that was refused by a ceiling part-way through, through the same idempotent path. */
async function releaseFreshEntry(entry, now, outcomeCode) {
  const claimed = await UgcClassificationSpendEntry.findOneAndUpdate(
    { _id: entry._id, state: 'reserved' },
    {
      $set: {
        state: 'released', releasedAt: now, outcomeCode, reservationToken: null, leaseExpiresAt: null,
        finalization: { pending: true, kind: 'release', at: now },
      },
      $push: { audit: { $each: [{ action: 'released', at: now, note: outcomeCode }], $slice: -20 } },
    },
    { new: true }
  ).lean();
  if (claimed) await finalizeRelease(claimed);
}

async function markPaidRisk(options = {}) {
  if (!options.reservationToken) return { ok: false, code: 'reservation_token_required' };
  const updated = await UgcClassificationSpendEntry.findOneAndUpdate(
    { reservationToken: options.reservationToken, state: 'reserved' },
    { $set: { phase: 'paid_risk', leaseExpiresAt: new Date((options.now || new Date()).getTime() + LEASE_MS) } },
    { new: true }
  ).lean();
  return { ok: Boolean(updated), code: updated ? 'paid_risk_marked' : 'reservation_not_held' };
}

/**
 * Release a reservation when no provider request began. Refuses once a paid path started, unless the
 * caller proves no provider request was made (`provenUnpaid`): otherwise it must be settled (or retained
 * as unresolved), never freed.
 */
async function releaseRecurringReservation(options = {}) {
  if (!options.reservationToken) return { ok: false, code: 'reservation_token_required' };
  const now = options.now || new Date();
  const claimed = await UgcClassificationSpendEntry.findOneAndUpdate(
    // A paid-risk reservation is only freed when the caller proves no provider request began (e.g. media rejected before transcription).
    { reservationToken: options.reservationToken, state: 'reserved', ...(options.provenUnpaid === true ? {} : { phase: 'admitted' }) },
    {
      $set: {
        state: 'released',
        releasedAt: now,
        outcomeCode: String(options.reason || 'released_unpaid').slice(0, 80),
        reservationToken: null,
        leaseExpiresAt: null,
        finalization: { pending: true, kind: 'release', at: now },
      },
      $push: { audit: { $each: [{ action: 'released', at: now, note: String(options.note || 'Released before any provider request.').slice(0, 200) }], $slice: -20 } },
    },
    { new: true }
  ).lean();
  if (!claimed) {
    const held = await UgcClassificationSpendEntry.findOne({ reservationToken: options.reservationToken }).lean();
    if (held && held.state === 'reserved' && held.phase === 'paid_risk') {
      return { ok: false, code: 'paid_risk_cannot_release' };
    }
    return { ok: false, code: 'reservation_not_held' };
  }
  await finalizeRelease(claimed);
  return { ok: true, code: 'reservation_released' };
}

/**
 * Settle a reservation after a paid path. Never invents a charge and never frees an ambiguous reservation:
 * when the classification outcome is unknown the full reservation stays counted as unresolved exposure.
 */
async function settleRecurringReservation(options = {}) {
  if (!options.reservationToken) return { ok: false, code: 'reservation_token_required' };
  const now = options.now || new Date();
  const entry = await UgcClassificationSpendEntry.findOne({ reservationToken: options.reservationToken, state: 'reserved' }).lean();
  if (!entry) return { ok: false, code: 'reservation_not_held' };
  const settlement = options.settlement || null;
  const reserved = entry.reservedUnits;
  const confirmed = toUnits(settlement && settlement.confirmedUsd);
  let estimated = toUnits(settlement && (settlement.estimatedUsd != null ? settlement.estimatedUsd : 0));
  if (!settlement) estimated = toUnits(options.spentUsd);
  const explicitUnresolved = toUnits(settlement && settlement.unresolvedExposureUsd);
  const classificationSubmitted = Boolean(settlement && settlement.classification && settlement.classification.submitted);
  const transcriptionSubmitted = Boolean(settlement && settlement.transcription && settlement.transcription.submitted);
  // No settlement at all means an ambiguous retain: keep the whole reservation as unresolved exposure.
  const ambiguous = !settlement || explicitUnresolved > 0 || (options.ambiguous === true);
  const known = confirmed + estimated;
  const unresolved = ambiguous ? Math.max(0, reserved - known) : 0;
  const overrun = Math.max(0, known - reserved);

  const claimed = await UgcClassificationSpendEntry.findOneAndUpdate(
    { _id: entry._id, state: 'reserved', reservationToken: options.reservationToken },
    {
      $set: {
        state: 'settled',
        settledAt: now,
        reservationToken: null,
        leaseExpiresAt: null,
        confirmedUnits: confirmed,
        estimatedUnits: estimated,
        unresolvedUnits: unresolved,
        overrunUnits: overrun,
        outcomeCode: String(options.outcomeCode || (ambiguous ? 'retained_unresolved' : 'settled')).slice(0, 80),
        finalization: { pending: true, kind: 'settle', at: now, ambiguous, returnTranscriptionSlot: !transcriptionSubmitted && !ambiguous },
        'transcription.submitted': transcriptionSubmitted,
        'transcription.state': settlement && settlement.transcription ? settlement.transcription.state || null : null,
        'transcription.transcriptState': settlement && settlement.transcription ? settlement.transcription.transcriptState || null : null,
        'classification.submitted': classificationSubmitted,
        'classification.state': settlement && settlement.classification ? settlement.classification.state || null : null,
      },
      $push: { audit: { $each: [{ action: ambiguous ? 'settled_unresolved' : 'settled', at: now, note: String(options.note || '').slice(0, 200) }], $slice: -20 } },
    },
    { new: true }
  ).lean();
  if (!claimed) return { ok: false, code: 'reservation_not_held' };
  await finalizeSettlement(claimed);
  return {
    ok: true,
    code: ambiguous ? 'settled_unresolved' : 'settled',
    confirmedUsd: fromUnits(confirmed),
    estimatedUsd: fromUnits(estimated),
    unresolvedUsd: fromUnits(unresolved),
    overrunUsd: fromUnits(overrun),
  };
}

async function recordCleanup(options = {}) {
  if (!options.entryId && !options.contentId) return { ok: false, code: 'entry_required' };
  const filter = options.entryId ? { _id: options.entryId } : { contentId: options.contentId };
  const state = options.state === 'cleanup_completed' ? 'cleanup_completed' : 'cleanup_failed';
  const result = await UgcClassificationSpendEntry.updateOne(filter, {
    $set: {
      'cleanup.state': state,
      'cleanup.remainingEntries': Number.isFinite(Number(options.remainingEntries)) ? Number(options.remainingEntries) : null,
      'cleanup.recordedAt': options.now || new Date(),
    },
  });
  return { ok: result.matchedCount > 0 };
}

/**
 * Housekeeping that makes every crash point recoverable:
 *  - finalizations that stopped after the claim are re-run (idempotent);
 *  - reservations whose function died: work that never reached the provider is released; anything that
 *    may have reached the provider stays counted as unresolved exposure and is never freed;
 *  - concurrency slots whose holder died before an entry existed are returned;
 *  - waiting content whose encrypted media has expired is marked media_expired (visibility, no retrieval).
 */
async function reapExpiredReservations(options = {}) {
  const now = options.now || new Date();
  const recovered = await recoverPendingFinalizations({ now });
  const filter = { state: 'reserved', leaseExpiresAt: { $lte: now } };
  const stale = await UgcClassificationSpendEntry.find(filter).limit(20).lean();
  const released = [];
  const retained = [];
  for (const entry of stale) {
    if (entry.phase === 'admitted') {
      const done = await releaseRecurringReservation({ reservationToken: entry.reservationToken, now, reason: 'lease_expired_unpaid', note: 'Lease expired before any provider request.' });
      if (done.ok) released.push(String(entry._id));
    } else {
      const done = await settleRecurringReservation({
        reservationToken: entry.reservationToken,
        now,
        settlement: null,
        spentUsd: 0,
        ambiguous: true,
        outcomeCode: 'lease_expired_paid_risk',
        note: 'Lease expired after a provider request may have started. Exposure retained.',
      });
      if (done.ok) retained.push(String(entry._id));
    }
  }
  const freedSlots = await sweepOrphanSlots({ now });
  const expired = await markExpiredWaiting({ now });
  return { released, retained, recovered, freedSlots, expired };
}

async function markExpiredWaiting(options = {}) {
  const now = options.now || new Date();
  const waiting = await UgcClassificationSpendEntry.find({
    state: 'released',
    outcomeCode: { $in: Object.keys(WAITING_OUTCOMES) },
  }).select('platformContentId').limit(50).lean();
  const expired = [];
  for (const row of waiting) {
    const ready = await UgcMediaHandoff.exists({ platform: 'instagram', platformContentId: row.platformContentId, status: 'ready', expiresAt: { $gt: now } });
    if (ready) continue;
    await UgcClassificationSpendEntry.updateOne(
      { _id: row._id, state: 'released', outcomeCode: { $in: Object.keys(WAITING_OUTCOMES) } },
      {
        $set: { outcomeCode: 'media_expired' },
        $push: { audit: { $each: [{ action: 'media_expired', at: now, note: 'The encrypted media handoff expired while waiting. No retrieval was started.' }], $slice: -20 } },
      }
    );
    expired.push(String(row._id));
  }
  return expired;
}


function sum(...values) {
  return values.reduce((total, value) => total + Number(value || 0), 0);
}

/**
 * Sanitized financial and capacity view of the live (or most recent) policy. Read-only.
 */
async function readRecurringStatus(options = {}) {
  const now = options.now || new Date();
  if (!mongoReady()) return { ok: false, code: 'mongo_unavailable' };
  const policy = options.code
    ? await UgcRecurringClassificationPolicy.findOne({ code: options.code }).lean()
    : (await readPolicy()) || await UgcRecurringClassificationPolicy.findOne({}).sort({ createdAt: -1 }).lean();
  if (!policy) return { ok: true, code: 'no_policy', policy: null };
  const monthKey = monthKeyOf(now);
  const dayKey = dayKeyOf(now);
  const [period, day] = await Promise.all([
    UgcClassificationUsagePeriod.findOne({ policyCode: USAGE_ACCOUNT, monthKey }).lean(),
    UgcBudgetDay.findOne({ dayKey, provider: LEDGER_PROVIDER }).lean(),
  ]);
  const monthlyCommitted = period ? period.monthCommittedUnits : 0;
  const monthlyRemainingUsd = Math.max(0, Number((policy.monthlyCeilingUsd - fromUnits(monthlyCommitted)).toFixed(8)));
  const dayCommittedUsd = day ? sum(day.reservedUsd, day.settledUsd) : 0;
  const dailyRemainingUsd = Math.max(0, Number((policy.dailyCeilingUsd - dayCommittedUsd).toFixed(8)));
  const classificationToday = day ? sum(day.reservedQuota, day.consumedQuota) : 0;
  const transcriptionToday = period && period.days && period.days[dayField(dayKey)]
    ? period.days[dayField(dayKey)].transcriptionRequests || 0
    : 0;
  const classificationRemainingToday = Math.max(0, policy.maxClassificationRequestsPerDay - classificationToday);
  const transcriptionRemainingToday = Math.max(0, policy.maxTranscriptionRequestsPerDay - transcriptionToday);
  const perItem = policy.maxPerContentUsd || 1;
  const remainingItems = Math.max(0, Math.min(
    Math.floor(monthlyRemainingUsd / perItem + 1e-9),
    Math.floor(dailyRemainingUsd / perItem + 1e-9),
    classificationRemainingToday,
    transcriptionRemainingToday
  ));
  const expired = policy.status === 'active' && policy.expiresAt && new Date(policy.expiresAt).getTime() <= now.getTime();
  const [entryStates, cleanup] = await Promise.all([
    UgcClassificationSpendEntry.aggregate([
      { $match: {} },
      { $group: { _id: { state: '$state', outcome: '$outcomeCode' }, count: { $sum: 1 } } },
    ]),
    UgcClassificationSpendEntry.aggregate([
      { $match: { 'cleanup.state': { $ne: null } } },
      { $group: { _id: '$cleanup.state', count: { $sum: 1 } } },
    ]),
  ]);
  return {
    ok: true,
    code: 'policy_status',
    spendable: policy.status === 'active' && !expired,
    expired: Boolean(expired),
    policy: {
      code: policy.code,
      status: expired ? 'expired' : policy.status,
      paused: policy.status === 'paused',
      pauseReason: policy.pauseReason || null,
      pausedAt: policy.pausedAt || null,
      activatedAt: policy.activatedAt || null,
      expiresAt: policy.expiresAt || null,
      revokedAt: policy.revokedAt || null,
      classificationModel: policy.classificationModel,
      transcriptionModel: policy.transcriptionModel,
      promptVersion: policy.promptVersion,
      contentTypes: policy.contentTypes,
      retries: policy.retries,
      providerFallback: policy.providerFallback,
      reclassifyExisting: policy.reclassifyExisting,
      historicalBackfill: policy.historicalBackfill,
      aiComparisonAuthorized: policy.aiComparisonAuthorized,
      planning: policy.planning || null,
    },
    limits: {
      monthlyCeilingUsd: policy.monthlyCeilingUsd,
      dailyCeilingUsd: policy.dailyCeilingUsd,
      maxPerContentUsd: policy.maxPerContentUsd,
      maxClassificationRequestsPerDay: policy.maxClassificationRequestsPerDay,
      maxTranscriptionRequestsPerDay: policy.maxTranscriptionRequestsPerDay,
      maxConcurrentJobs: policy.maxConcurrentJobs,
      maxDurationSeconds: policy.maxDurationSeconds,
      maxFrames: policy.maxFrames,
    },
    usage: {
      monthKey,
      dayKey,
      inFlight: policy.inFlight,
      month: {
        committedUsd: fromUnits(monthlyCommitted),
        reservedUsd: fromUnits(period ? period.monthReservedUnits : 0),
        confirmedUsd: fromUnits(period ? period.monthConfirmedUnits : 0),
        estimatedUsd: fromUnits(period ? period.monthEstimatedUnits : 0),
        unresolvedUsd: fromUnits(period ? period.monthUnresolvedUnits : 0),
        classificationRequests: period ? period.monthClassificationRequests : 0,
        transcriptionRequests: period ? period.monthTranscriptionRequests : 0,
      },
      day: {
        committedUsd: Number(dayCommittedUsd.toFixed(8)),
        reservedUsd: day ? Number(day.reservedUsd.toFixed(8)) : 0,
        settledUsd: day ? Number(day.settledUsd.toFixed(8)) : 0,
        classificationRequests: classificationToday,
        transcriptionRequests: transcriptionToday,
        unsettledCharges: day ? day.unsettledExecutionIds.length : 0,
      },
    },
    remaining: {
      monthlyUsd: monthlyRemainingUsd,
      dailyUsd: dailyRemainingUsd,
      classificationRequestsToday: classificationRemainingToday,
      transcriptionRequestsToday: transcriptionRemainingToday,
      authorizedItems: remainingItems,
      concurrentSlots: Math.max(0, policy.maxConcurrentJobs - policy.inFlight),
    },
    entries: entryStates.map((row) => ({ state: row._id.state, outcome: row._id.outcome || null, count: row.count })),
    cleanup: cleanup.map((row) => ({ state: row._id, count: row.count })),
  };
}

/**
 * Cross-check of the three ledgers: per-content entries, the monthly document and ugc_budget_days.
 * Read-only. A mismatch is reported, never silently corrected.
 */
async function verifyRecurringLedger(options = {}) {
  const policyCode = USAGE_ACCOUNT;
  const entries = await UgcClassificationSpendEntry.find({}).lean();
  const byDay = new Map();
  const byMonth = new Map();
  for (const entry of entries) {
    if (entry.state === 'released') continue;
    const held = entry.state === 'reserved' ? entry.reservedUnits : (entry.confirmedUnits + entry.estimatedUnits + entry.unresolvedUnits);
    const day = byDay.get(entry.dayKey) || { units: 0, items: 0 };
    day.units += held;
    day.items += 1;
    byDay.set(entry.dayKey, day);
    const month = byMonth.get(entry.monthKey) || { units: 0 };
    month.units += held;
    byMonth.set(entry.monthKey, month);
  }
  const mismatches = [];
  for (const [dayKey, expected] of byDay) {
    const row = await UgcBudgetDay.findOne({ dayKey, provider: LEDGER_PROVIDER }).lean();
    const actualUsd = row ? sum(row.reservedUsd, row.settledUsd) : 0;
    if (Math.abs(actualUsd - fromUnits(expected.units)) > 1e-7) {
      mismatches.push({ ledger: 'ugc_budget_days', key: dayKey, entriesUsd: fromUnits(expected.units), ledgerUsd: Number(actualUsd.toFixed(8)) });
    }
  }
  for (const [monthKey, expected] of byMonth) {
    const period = await UgcClassificationUsagePeriod.findOne({ policyCode: USAGE_ACCOUNT, monthKey }).lean();
    const actual = period ? period.monthCommittedUnits : 0;
    if (actual !== expected.units) {
      mismatches.push({ ledger: 'usage_period', key: monthKey, entriesUsd: fromUnits(expected.units), ledgerUsd: fromUnits(actual) });
    }
  }
  return { ok: mismatches.length === 0, code: mismatches.length ? 'ledger_mismatch' : 'ledger_consistent', policyCode, entries: entries.length, mismatches };
}

module.exports = {
  USAGE_ACCOUNT,
  WAITING_OUTCOMES,
  recordWaiting,
  recoverPendingFinalizations,
  sweepOrphanSlots,
  markExpiredWaiting,
  LEDGER_PROVIDER,
  DEFAULT_CODE,
  LEASE_MS,
  UNIT,
  toUnits,
  fromUnits,
  dayKeyOf,
  monthKeyOf,
  planRecurringBudget,
  readPolicy,
  preparePolicy,
  activatePolicy,
  pausePolicy,
  resumePolicy,
  revokePolicy,
  assertRecurringAuthorized,
  reserveRecurringClassification,
  markPaidRisk,
  releaseRecurringReservation,
  settleRecurringReservation,
  recordCleanup,
  reapExpiredReservations,
  readRecurringStatus,
  verifyRecurringLedger,
};
