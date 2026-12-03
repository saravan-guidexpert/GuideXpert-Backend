'use strict';

/**
 * Connect operational UGC tooling to the Atlas-hosted ugc_validation database.
 * Uses MONGODB_URI only. Always selects dbName ugc_validation explicitly so a
 * cluster URI that defaults to the production application database cannot be
 * used by accident.
 */
const path = require('path');
const mongoose = require('mongoose');
require('../../../config/mongooseSafety');

const VALIDATION_DB_NAME = 'ugc_validation';
const FORBIDDEN_APP_DB_NAMES = new Set(['test', 'niatawards', 'niat_awards_2026', 'admin', 'local', 'config']);

function ensureEnvLoaded(env = process.env) {
  if (env.MONGODB_URI) return;
  require('dotenv').config({ path: path.join(__dirname, '../../../.env') });
}

function resolveMongoUri(env = process.env) {
  ensureEnvLoaded(env);
  const uri = env.MONGODB_URI;
  if (!uri || !String(uri).trim()) {
    throw Object.assign(new Error('MONGODB_URI is not defined.'), { code: 'mongodb_uri_missing' });
  }
  return String(uri).trim();
}

function databaseNameFromUri(uri) {
  const match = String(uri || '').match(/^mongodb(?:\+srv)?:\/\/[^/]+\/([^/?]+)/i);
  return match ? decodeURIComponent(match[1]) : '';
}

function assertValidationConnection(connection) {
  const name = connection && (connection.name || (connection.db && connection.db.databaseName));
  if (!name || name !== VALIDATION_DB_NAME) {
    throw Object.assign(new Error(`Refusing unexpected database ${name || '(unknown)'}`), {
      code: 'database_refused',
    });
  }
  if (FORBIDDEN_APP_DB_NAMES.has(name)) {
    throw Object.assign(new Error('Refusing production application database.'), {
      code: 'production_database_refused',
    });
  }
  return connection;
}

function validationConnectOptions(extra = {}) {
  return {
    autoIndex: false,
    serverSelectionTimeoutMS: 8000,
    dbName: VALIDATION_DB_NAME,
    ...extra,
  };
}

async function connectValidationDb(options = {}) {
  const env = options.env || process.env;
  const uri = resolveMongoUri(env);
  const uriDb = databaseNameFromUri(uri);
  if (!uri) {
    throw Object.assign(new Error('MONGODB_URI is not defined.'), { code: 'mongodb_uri_missing' });
  }
  if (uriDb && FORBIDDEN_APP_DB_NAMES.has(uriDb)) {
    throw Object.assign(new Error('MONGODB_URI selects a production application database.'), {
      code: 'production_database_refused',
    });
  }
  // Fail closed: never allow an implicit default database (Atlas path "/" → "test").
  env.UGC_VALIDATION_DATABASE = VALIDATION_DB_NAME;
  mongoose.set('autoIndex', false);
  await mongoose.connect(uri, validationConnectOptions({
    serverSelectionTimeoutMS: options.serverSelectionTimeoutMS || 8000,
  }));
  const connection = assertValidationConnection(mongoose.connection);
  if (!connection.db || connection.db.databaseName !== VALIDATION_DB_NAME) {
    await mongoose.disconnect().catch(() => {});
    throw Object.assign(new Error('Refusing missing or mismatched ugc_validation database.'), {
      code: 'database_refused',
    });
  }
  return connection;
}

module.exports = {
  VALIDATION_DB_NAME,
  FORBIDDEN_APP_DB_NAMES,
  resolveMongoUri,
  databaseNameFromUri,
  assertValidationConnection,
  validationConnectOptions,
  connectValidationDb,
};
