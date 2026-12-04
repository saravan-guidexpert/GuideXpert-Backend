'use strict';

/**
 * Historical permalink reconciliation. DRY RUN BY DEFAULT.
 *
 *   node scripts/ugcPermalinkReconcile.js            # report only, writes nothing
 *   node scripts/ugcPermalinkReconcile.js --apply    # applies the plan it just built
 *
 * Recovers links only from stored metadata, stored provider execution datasets
 * and verified identifiers. It never starts a provider run and never builds a
 * link from a MongoDB id. Unrecoverable links are marked unavailable.
 */
const { run } = require('./_ugcScriptBoot');
const { planReconciliation, applyReconciliation } = require('../services/ugc/permalink/reconcile');

run(async () => {
  const plan = await planReconciliation();
  if (!process.argv.includes('--apply')) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }
  const applied = await applyReconciliation(plan, { confirm: true });
  console.log(JSON.stringify({ plan: { counts: plan.counts, byAction: plan.byAction }, applied }, null, 2));
});
