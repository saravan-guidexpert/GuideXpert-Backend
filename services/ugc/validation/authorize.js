'use strict';

const { isLocalUri } = require('../../../config/mongooseSafety');
const { PLAN } = require('./plan');

function authorizeLive(env) {
  const source = env || {};
  const missing = [];
  if (source.UGC_VALIDATION_AUTHORIZATION !== 'approved') missing.push('UGC_VALIDATION_AUTHORIZATION');
  if (source.UGC_ENABLED !== 'true') missing.push('UGC_ENABLED');
  if (source.UGC_PROVIDER_EXECUTION_ENABLED !== 'true') missing.push('UGC_PROVIDER_EXECUTION_ENABLED');
  if (source.UGC_VALIDATION_YOUTUBE_PROJECT_QUOTA_VERIFIED !== 'true') missing.push('UGC_VALIDATION_YOUTUBE_PROJECT_QUOTA_VERIFIED');
  if (source.UGC_INSTAGRAM_PRIMARY_ACTOR !== PLAN.actor) missing.push('UGC_INSTAGRAM_PRIMARY_ACTOR');
  if (!source.APIFY_API_TOKEN) missing.push('APIFY_API_TOKEN');
  if (!source.YOUTUBE_API_KEY) missing.push('YOUTUBE_API_KEY');
  if (Number(source.UGC_VALIDATION_DAILY_LIMIT_USD) !== PLAN.totalCapUsd) missing.push('UGC_VALIDATION_DAILY_LIMIT_USD');
  if (Number(source.UGC_VALIDATION_DAILY_QUOTA_UNITS) !== PLAN.youtubeQuotaUnits) missing.push('UGC_VALIDATION_DAILY_QUOTA_UNITS');
  if (!source.MONGODB_URI) missing.push('MONGODB_URI');
  if (source.MONGODB_URI && !isLocalUri(source.MONGODB_URI)) {
    return { ok: false, live: false, code: 'remote_refused', message: 'Validation refuses a remote database.', missing };
  }
  if (missing.length > 0) {
    return { ok: false, live: false, code: 'approval_required', message: 'Live validation is missing required approvals.', missing };
  }
  return {
    ok: true,
    live: true,
    dailyLimitUsd: PLAN.totalCapUsd,
    dailyQuotaUnits: PLAN.youtubeQuotaUnits,
  };
}

module.exports = { authorizeLive };
