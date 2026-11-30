'use strict';

const { isLocalUri } = require('../../../config/mongooseSafety');

const ALLOWED_BACKFILL_IDS = [
  '6b0da0b18a5ed4c33ebcc885',
  '6b0da0c08a5ed4c33ebcc8c6',
  '6b0d9c7f6485dc04190f76d9',
];

function databaseNameFromUri(uri) {
  const match = String(uri || '').match(/^mongodb(?:\+srv)?:\/\/[^/]+\/([^/?]+)/i);
  return match ? decodeURIComponent(match[1]) : '';
}

function assertIngestionTarget(env, executionIds) {
  if (!env || !isLocalUri(env.MONGODB_URI)) {
    throw Object.assign(new Error('Refusing to ingest on a remote database.'), { code: 'remote_refused' });
  }
  if (databaseNameFromUri(env.MONGODB_URI) !== 'ugc_validation') {
    throw Object.assign(new Error('Ingestion is limited to the local ugc_validation database.'), { code: 'database_mismatch' });
  }
  const ids = executionIds && executionIds.length ? executionIds : ALLOWED_BACKFILL_IDS;
  const refused = ids.filter((id) => !ALLOWED_BACKFILL_IDS.includes(id));
  if (refused.length > 0) {
    throw Object.assign(new Error('An execution id is outside the backfill allow list.'), { code: 'execution_not_allowed' });
  }
  return { uri: env.MONGODB_URI, executionIds: ids };
}

module.exports = {
  ALLOWED_BACKFILL_IDS,
  assertIngestionTarget,
};
