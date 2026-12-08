'use strict';

const { hostedSideEffectsBlocked } = require('../../config/deploymentRuntime');

function requireUgcEnabled(req, res, next) {
  if (hostedSideEffectsBlocked() || process.env.UGC_ENABLED !== 'true') {
    return res.status(403).json({
      success: false,
      code: 'ugc_disabled',
      message: 'UGC Analytics is disabled.',
    });
  }
  return next();
}

module.exports = requireUgcEnabled;
