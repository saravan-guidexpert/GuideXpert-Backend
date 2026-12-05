'use strict';

/**
 * DEPRECATED. Permanent unrestricted automation no longer reads a recurring classification policy, so this
 * script has no effect on whether posts are classified. It is kept only to read or close historical policy
 * records. Do not use it to run production.
 *
 * Prepares the bounded recurring classification policy as prepared_inactive. It never activates anything and
 * never calls a provider. Dry run unless --apply is passed.
 *
 *   node scripts/ugcPrepareRecurringClassification.js [--inr 150] [--inr-per-usd 94] [--apply]
 *
 * The exchange rate is a planning input you supply. It is not fetched and is stored as unverified.
 */
const { run, arg } = require('./_ugcScriptBoot');

run(async () => {
  const apply = process.argv.includes('--apply');
  const policyService = require('../services/ugc/media/recurringPolicy');
  const plan = policyService.planRecurringBudget({
    monthlyInr: Number(arg('--inr', 150)),
    inrPerUsd: Number(arg('--inr-per-usd', 94)),
  });
  if (!apply) {
    console.log(JSON.stringify({ apply: false, wouldPrepare: { code: policyService.DEFAULT_CODE, status: 'prepared_inactive', ...plan }, activated: false, providerRequests: 0 }, null, 2));
    return;
  }
  // autoIndex is off on remote clusters; the unique indexes that make admission race-safe are created explicitly.
  const models = [
    require('../models/UgcRecurringClassificationPolicy'),
    require('../models/UgcClassificationSpendEntry'),
    require('../models/UgcClassificationUsagePeriod'),
    require('../models/UgcBudgetDay'),
    // Its unique revision key is what makes an audited charge revision idempotent; production has the collection without it.
    require('../models/UgcChargeRevision'),
  ];
  for (const model of models) await model.createIndexes();
  const result = await policyService.preparePolicy({ plan: { monthlyInr: Number(arg('--inr', 150)), inrPerUsd: Number(arg('--inr-per-usd', 94)) } });
  console.log(JSON.stringify({
    apply: true,
    ok: result.ok,
    code: result.code,
    created: result.created,
    status: result.policy ? result.policy.status : null,
    limits: result.policy ? {
      monthlyCeilingUsd: result.policy.monthlyCeilingUsd,
      dailyCeilingUsd: result.policy.dailyCeilingUsd,
      maxPerContentUsd: result.policy.maxPerContentUsd,
      maxClassificationRequestsPerDay: result.policy.maxClassificationRequestsPerDay,
      maxTranscriptionRequestsPerDay: result.policy.maxTranscriptionRequestsPerDay,
      maxConcurrentJobs: result.policy.maxConcurrentJobs,
    } : null,
    activated: false,
    providerRequests: 0,
    indexes: (await Promise.all(models.map(async (model) => (await model.collection.indexes()).map((i) => i.name)))).flat(),
  }, null, 2));
});
