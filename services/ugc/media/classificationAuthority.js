'use strict';

const {
  assertMultimediaExecutionAuthorized,
  reserveMultimediaAuthorization,
  releaseMultimediaAuthorizationReservation,
  consumeMultimediaAuthorization,
  RESERVATION_USD,
} = require('./multimediaAuthorization');
const recurring = require('./recurringPolicy');

/**
 * One financial authority interface for the multimedia classification path.
 *
 *  single_use: the existing ugc_multimedia_authorizations document (one request, then consumed).
 *  recurring:  the bounded recurring policy (monthly, daily, per-content, request and concurrency ceilings).
 *
 * An explicit authorization code (the owner-approved historical upgrade) always uses the single-use
 * document it names and can never fall through to the recurring policy.
 */

function singleUseReservation(base, env) {
  return {
    ...base,
    kind: 'single_use',
    release: (note) => releaseMultimediaAuthorizationReservation({ reservationToken: base.reservationToken, note }),
    consume: (args) => consumeMultimediaAuthorization({
      env,
      reservationToken: base.reservationToken,
      contentId: args.contentId,
      platformContentId: args.platformContentId,
      spentUsd: Number(args.spentUsd) || 0,
      settlement: args.settlement || null,
      note: args.note,
    }),
    markPaidRisk: async () => ({ ok: true }),
    recordCleanup: async () => ({ ok: true, skipped: true }),
  };
}

function recurringReservation(base, env) {
  return {
    ...base,
    kind: 'recurring',
    release: (note, reason, flags = {}) => recurring.releaseRecurringReservation({ reservationToken: base.reservationToken, note, reason, provenUnpaid: flags.provenUnpaid === true }),
    consume: (args) => recurring.settleRecurringReservation({
      reservationToken: base.reservationToken,
      spentUsd: Number(args.spentUsd) || 0,
      settlement: args.settlement || null,
      ambiguous: args.ambiguous === true,
      note: args.note,
    }),
    markPaidRisk: () => recurring.markPaidRisk({ reservationToken: base.reservationToken }),
    recordCleanup: (args) => recurring.recordCleanup({ entryId: base.entryId, ...args }),
  };
}

function singleUseAuthority(single, env, code) {
  return {
    ok: true,
    kind: 'single_use',
    bound: single,
    authorizedUsd: Number(single.authorization && single.authorization.reservationUsd) || RESERVATION_USD,
    code: single.authorization ? single.authorization.code : code || null,
    async reserve(args) {
      const reserved = await reserveMultimediaAuthorization({
        env,
        code: single.authorization ? single.authorization.code : undefined,
        contentId: args.contentId,
        platformContentId: args.platformContentId,
        note: args.note,
      });
      return reserved.ok ? singleUseReservation(reserved, env) : reserved;
    },
  };
}

function recurringAuthority(policyResult, env) {
  const policy = policyResult.policy;
  return {
    ok: true,
    kind: 'recurring',
    bound: { ok: true, code: 'recurring_policy_active', authorization: { code: policy.code, reservationUsd: policy.maxPerContentUsd, kind: 'recurring_policy' } },
    authorizedUsd: policy.maxPerContentUsd,
    code: policy.code,
    policy,
    async reserve(args) {
      const reserved = await recurring.reserveRecurringClassification({
        env,
        contentId: args.contentId,
        platformContentId: args.platformContentId,
        note: args.note,
      });
      return reserved.ok ? recurringReservation(reserved, env) : reserved;
    },
  };
}

async function resolveClassificationAuthority(options = {}) {
  const env = options.env || process.env;
  if (options.authorizationCode || options.multimediaUpgrade === true) {
    const single = await assertMultimediaExecutionAuthorized({ env, code: options.authorizationCode || undefined });
    return single.ok ? singleUseAuthority(single, env, options.authorizationCode) : { ok: false, code: single.code, bound: single };
  }
  const single = await assertMultimediaExecutionAuthorized({ env });
  if (single.ok) return singleUseAuthority(single, env);
  if (options.allowRecurring === false) return { ok: false, code: single.code, bound: single };
  const policy = await recurring.assertRecurringAuthorized({ env, now: options.now });
  if (policy.ok) return recurringAuthority(policy, env);
  // Report the most informative reason: a prepared or paused policy explains more than a consumed single-use code.
  const code = policy.code === 'recurring_policy_missing' ? single.code : policy.code;
  return { ok: false, code, bound: single, recurring: { code: policy.code } };
}

module.exports = { resolveClassificationAuthority };
