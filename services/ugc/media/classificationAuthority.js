'use strict';

const {
  assertMultimediaExecutionAuthorized,
  reserveMultimediaAuthorization,
  releaseMultimediaAuthorizationReservation,
  consumeMultimediaAuthorization,
  RESERVATION_USD,
} = require('./multimediaAuthorization');
const ledger = require('../classification/spendLedger');

/**
 * One financial authority interface for the multimedia classification path.
 *
 *  unrestricted: the permanent automatic mode. Nothing is approved, capped or consumed. The record-only ledger notes the
 *                worst-case estimate, then the confirmed, estimated and unresolved amounts.
 *  single_use:   the legacy ugc_multimedia_authorizations document, used only for the explicit historical upgrade
 *                grant, which is the sanctioned way to supersede a permanent classification lock.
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

function unrestrictedReservation(base) {
  return {
    ...base,
    kind: 'unrestricted',
    release: (note, reason, flags = {}) => ledger.releaseSpend({ reservationToken: base.reservationToken, note, reason, provenUnpaid: flags.provenUnpaid === true }),
    consume: (args) => ledger.settleSpend({
      reservationToken: base.reservationToken,
      spentUsd: Number(args.spentUsd) || 0,
      settlement: args.settlement || null,
      ambiguous: args.ambiguous === true,
      note: args.note,
    }),
    markPaidRisk: () => ledger.markPaidRisk({ reservationToken: base.reservationToken }),
    recordCleanup: (args) => ledger.recordCleanup({ entryId: base.entryId, ...args }),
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

function unrestrictedAuthority(env) {
  const estimate = ledger.defaultEstimateUsd();
  return {
    ok: true,
    kind: 'unrestricted',
    bound: { ok: true, code: 'unrestricted', authorization: { code: ledger.POLICY_CODE, reservationUsd: estimate, kind: 'unrestricted' } },
    authorizedUsd: null,
    estimatedUsd: estimate,
    code: ledger.POLICY_CODE,
    async reserve(args) {
      const reserved = await ledger.reserveSpend({
        contentId: args.contentId,
        platformContentId: args.platformContentId,
        note: args.note,
        estimateUsd: args.estimateUsd,
      });
      return reserved.ok ? unrestrictedReservation(reserved) : reserved;
    },
  };
}

async function resolveClassificationAuthority(options = {}) {
  const env = options.env || process.env;
  // Only the explicit historical upgrade grant uses a single-use document.
  if (options.authorizationCode || options.multimediaUpgrade === true) {
    const single = await assertMultimediaExecutionAuthorized({ env, code: options.authorizationCode || undefined });
    return single.ok ? singleUseAuthority(single, env, options.authorizationCode) : { ok: false, code: single.code, bound: single };
  }
  return unrestrictedAuthority(env);
}

module.exports = { resolveClassificationAuthority };
