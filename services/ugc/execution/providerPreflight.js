'use strict';

const { PRIMARY_ACTOR } = require('../providers/instagram/adapter');

const MINIMUM_REMAINING_USD = 1;

function failure(errors) {
  return { ok: false, code: 'preflight_failed', errors, liveCall: false };
}

function instagramChargeControl() {
  return Object.freeze({
    actor: PRIMARY_ACTOR,
    parameter: 'maxTotalChargeUsd',
    profileUsd: 0.1,
    contentUsd: 0.4,
    enforcedBy: 'adapter_query',
  });
}

function verifyProviderPreflight(snapshot, chargeControl = instagramChargeControl()) {
  const errors = [];
  if (!snapshot || typeof snapshot !== 'object') return failure(['preflight_missing']);
  if (!chargeControl || chargeControl.actor !== PRIMARY_ACTOR || chargeControl.parameter !== 'maxTotalChargeUsd' || chargeControl.enforcedBy !== 'adapter_query') {
    errors.push('provider_charge_control_unverified');
  }
  if (snapshot.planId !== 'FREE') errors.push('plan_not_free');
  if (snapshot.isPaying !== false) errors.push('paid_account');
  if (snapshot.monthlyBasePriceUsd !== 0) errors.push('paid_base_price');
  if (typeof snapshot.includedCreditsUsd !== 'number' || typeof snapshot.usageCeilingUsd !== 'number' || snapshot.usageCeilingUsd !== snapshot.includedCreditsUsd) {
    errors.push('overage_possible');
  }
  if (typeof snapshot.remainingUsd !== 'number' || snapshot.remainingUsd < MINIMUM_REMAINING_USD) errors.push('insufficient_included_credit');
  if (snapshot.activeRunCount !== 0) errors.push('active_run');
  if (typeof snapshot.usageUsd !== 'number') errors.push('usage_unverified');
  if (errors.length > 0) return failure(errors);
  return {
    ok: true,
    errors: [],
    liveCall: false,
    remainingUsd: snapshot.remainingUsd,
    minimumRemainingUsd: MINIMUM_REMAINING_USD,
    chargeControl,
  };
}

function snapshotFromApify({ user, limits, runs }) {
  const plan = user && user.plan ? user.plan : {};
  const current = limits && limits.current ? limits.current : {};
  const included = Number(plan.monthlyUsageCreditsUsd);
  const ceiling = Number(plan.maxMonthlyUsageUsd);
  const used = Number(current.monthlyUsageUsd);
  const items = runs && Array.isArray(runs.items) ? runs.items : null;
  return {
    planId: plan.id || null,
    userId: user && typeof user.id === 'string' ? user.id : null,
    username: user && typeof user.username === 'string' ? user.username : null,
    isPaying: user ? user.isPaying : null,
    monthlyBasePriceUsd: plan.monthlyBasePriceUsd == null ? null : plan.monthlyBasePriceUsd,
    includedCreditsUsd: Number.isFinite(included) ? included : null,
    usageCeilingUsd: Number.isFinite(ceiling) ? ceiling : null,
    usageUsd: Number.isFinite(used) ? used : null,
    remainingUsd: Number.isFinite(ceiling) && Number.isFinite(used) ? Number((ceiling - used).toFixed(6)) : null,
    activeRunCount: items ? items.length : null,
  };
}

async function readApifyPreflight(fetchImpl, token) {
  if (typeof fetchImpl !== 'function' || typeof token !== 'string' || token.length < 8) {
    return { ok: false, code: 'preflight_failed', errors: ['preflight_missing'], liveCall: false };
  }
  async function get(apiPath) {
    const response = await fetchImpl(`https://api.apify.com/v2${apiPath}`, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
    });
    const body = await response.json();
    return { status: response.status, data: body && body.data ? body.data : null };
  }
  const [user, limits, runs] = await Promise.all([
    get('/users/me'),
    get('/users/me/limits'),
    get('/acts/instagram-data-api~instagram-scraper/runs?status=RUNNING&limit=10'),
  ]);
  if (user.status !== 200 || limits.status !== 200 || runs.status !== 200) {
    return { ok: false, code: 'preflight_failed', errors: ['preflight_unreadable'], liveCall: true };
  }
  const snapshot = snapshotFromApify({ user: user.data, limits: limits.data, runs: runs.data });
  const verified = verifyProviderPreflight(snapshot);
  return { ...verified, snapshot, liveCall: true };
}

module.exports = {
  MINIMUM_REMAINING_USD,
  instagramChargeControl,
  verifyProviderPreflight,
  snapshotFromApify,
  readApifyPreflight,
};
