'use strict';

/**
 * DEPRECATED. Permanent unrestricted automation no longer reads a recurring classification policy, so this
 * script has no effect on whether posts are classified. It is kept only to read or close historical policy
 * records. Do not use it to run production.
 *
 * OWNER-ONLY. Activates, resumes, or revokes the recurring classification policy.
 * Activation begins automatic spending on newly discovered Instagram content, bounded by the policy ceilings.
 * Nothing runs without --approve-recurring-classification.
 *
 *   node scripts/ugcActivateRecurringClassification.js --approve-recurring-classification [--days 31]
 *   node scripts/ugcActivateRecurringClassification.js --approve-recurring-classification --resume
 *   node scripts/ugcActivateRecurringClassification.js --revoke --reason "text"
 *   node scripts/ugcActivateRecurringClassification.js --pause --reason "text"
 */
const { run, arg } = require('./_ugcScriptBoot');

run(async () => {
  const policyService = require('../services/ugc/media/recurringPolicy');
  const approved = process.argv.includes('--approve-recurring-classification');
  const reason = arg('--reason', null);
  let result;
  if (process.argv.includes('--revoke')) {
    result = await policyService.revokePolicy({ reason: reason || 'Owner revoked recurring classification.' });
  } else if (process.argv.includes('--pause')) {
    result = await policyService.pausePolicy({ reason: reason || 'Owner emergency pause.' });
  } else if (process.argv.includes('--resume')) {
    result = await policyService.resumePolicy({ explicitOwnerApproval: approved });
  } else {
    result = await policyService.activatePolicy({ explicitOwnerApproval: approved, activationDays: Number(arg('--days', 31)) });
  }
  console.log(JSON.stringify({
    ok: result.ok,
    code: result.code,
    status: result.policy ? result.policy.status : null,
    expiresAt: result.policy ? result.policy.expiresAt : null,
    providerRequests: 0,
  }, null, 2));
  if (!result.ok) process.exitCode = 2;
});
