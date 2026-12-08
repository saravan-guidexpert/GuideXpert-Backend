'use strict';

const { isProductionVercel } = require('./config/deploymentRuntime');

// Preview and unclassified deployments never load application routes, migrations, or startup hooks.
if (isProductionVercel()) {
  module.exports = require('./server');
} else {
  module.exports = (_req, res) => {
    res.statusCode = 503;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify({
      success: false,
      code: 'preview_api_disabled',
      message: 'The live GuideXpert API is unavailable in this deployment.',
    }));
  };
}
