'use strict';

const {
  VALIDATION_DB_NAME,
  FORBIDDEN_APP_DB_NAMES,
  databaseNameFromUri,
} = require('../validation/connectValidationDb');

const ALLOWED_BACKFILL_IDS = [
  '6b0da0b18a5ed4c33ebcc885',
  '6b0da0c08a5ed4c33ebcc8c6',
  '6b0d9c7f6485dc04190f76d9',
];

function assertIngestionTarget(env, executionIds) {
  if (!env || !env.MONGODB_URI) {
    throw Object.assign(new Error('MONGODB_URI is required for ingestion.'), { code: 'mongodb_uri_missing' });
  }
  const uriDb = databaseNameFromUri(env.MONGODB_URI);
  const selectedDb = env.UGC_VALIDATION_DATABASE || uriDb;
  if (uriDb && FORBIDDEN_APP_DB_NAMES.has(uriDb)) {
    throw Object.assign(new Error('Refusing to ingest on the production application database.'), {
      code: 'production_database_refused',
    });
  }
  if (selectedDb !== VALIDATION_DB_NAME) {
    throw Object.assign(new Error('Ingestion is limited to the ugc_validation database.'), {
      code: 'database_mismatch',
    });
  }
  const ids = executionIds && executionIds.length ? executionIds : ALLOWED_BACKFILL_IDS;
  const refused = ids.filter((id) => !ALLOWED_BACKFILL_IDS.includes(id));
  if (refused.length > 0) {
    throw Object.assign(new Error('An execution id is outside the backfill allow list.'), { code: 'execution_not_allowed' });
  }
  return { uri: env.MONGODB_URI, dbName: VALIDATION_DB_NAME, executionIds: ids };
}

module.exports = {
  ALLOWED_BACKFILL_IDS,
  assertIngestionTarget,
};
