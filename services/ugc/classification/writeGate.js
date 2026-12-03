'use strict';

/**
 * Classification persistence gate.
 *
 * Historically `ugc_validation` refused classification writes because it was a
 * disposable local validation database. Production intentionally routes UGC to
 * the same database name via UGC_SCOPED_VALIDATION_DB while the app stays on
 * the URI database (`test`). Owner-approved classification may persist there.
 */
function classificationWritesBlocked(env = process.env, options = {}) {
  if (options && options.approvedValidationWrite === true) return false;
  const { ugcDatabaseName, scopedValidationEnabled } = require('../db/connection');
  if (ugcDatabaseName(env) !== 'ugc_validation') return false;
  if (
    scopedValidationEnabled(env)
    && (
      env.UGC_CLASSIFICATION_APPROVAL === 'owner-approved'
      || env.UGC_MULTIMEDIA_APPROVAL === 'owner-approved'
    )
  ) {
    return false;
  }
  return true;
}

module.exports = {
  classificationWritesBlocked,
};
