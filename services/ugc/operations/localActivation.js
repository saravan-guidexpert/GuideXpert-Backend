'use strict';

const PREVIEW_TOKEN = 'local.e30.preview';

function localExecutionActivation(env = process.env) {
  if (!env || env.VERCEL || env.VERCEL_ENV || env.UGC_PROVIDER_EXECUTION_ENABLED === 'true') {
    return {
      ok: false,
      code: 'live_execution_disabled',
      message: 'Production provider execution remains disabled.',
    };
  }
  if (env.UGC_LOCAL_EXECUTION !== 'local') {
    return {
      ok: false,
      code: 'live_execution_disabled',
      message: 'Live provider execution is disabled. This endpoint does not accept a browser budget or submit a provider request.',
    };
  }
  return { ok: true, mode: 'local' };
}

function isPreviewToken(token) {
  return token === PREVIEW_TOKEN;
}

module.exports = {
  PREVIEW_TOKEN,
  localExecutionActivation,
  isPreviewToken,
};
