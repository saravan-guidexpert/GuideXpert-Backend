'use strict';

/**
 * Read-only audit of permanent original-content links in ugc_content.
 *
 *   node scripts/ugcPermalinkAudit.js [--records]
 *
 * Writes nothing, calls no provider. --records adds one row per content item
 * (ids, type, status and the public permalink; never captions or media data).
 */
const { run } = require('./_ugcScriptBoot');
const { auditPermalinks } = require('../services/ugc/permalink/audit');

run(async () => {
  const report = await auditPermalinks({ includeRecords: process.argv.includes('--records') });
  console.log(JSON.stringify(report, null, 2));
});
