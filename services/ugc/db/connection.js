'use strict';

/**
 * Scoped UGC database routing.
 *
 * - Application models keep the default mongoose connection (URI path, typically `test`).
 * - UGC models bind through getUgcConnection(), which uses the same MONGODB_URI client
 *   and selects `ugc_validation` when UGC_SCOPED_VALIDATION_DB=true.
 * - Local isolated processes that already connect with dbName ugc_validation continue to work.
 */

const mongoose = require('mongoose');

const VALIDATION_DB_NAME = 'ugc_validation';
const FORBIDDEN_APP_DB_NAMES = new Set(['test', 'niatawards', 'niat_awards_2026', 'admin', 'local', 'config']);

let cached = null;

function scopedValidationEnabled(env = process.env) {
  return env.UGC_SCOPED_VALIDATION_DB === 'true';
}

function getUgcConnection(env = process.env) {
  if (cached) return cached;

  const conn = mongoose.connection;
  if (!conn || conn.readyState === 0) {
    // Pre-connect (module load / some tests): register against default connection.
    return conn;
  }

  if (conn.name === VALIDATION_DB_NAME) {
    cached = conn;
    return cached;
  }

  if (!scopedValidationEnabled(env)) {
    return conn;
  }

  if (FORBIDDEN_APP_DB_NAMES.has(VALIDATION_DB_NAME) === false) {
    cached = conn.useDb(VALIDATION_DB_NAME, { useCache: true });
    return cached;
  }

  return conn;
}

function assertUgcConnection(env = process.env) {
  const conn = getUgcConnection(env);
  if (scopedValidationEnabled(env) || env.UGC_VALIDATION_DATABASE === VALIDATION_DB_NAME) {
    if (!conn || conn.name !== VALIDATION_DB_NAME) {
      const err = new Error(`UGC requires database ${VALIDATION_DB_NAME}, connected to ${conn && conn.name}`);
      err.code = 'ugc_database_mismatch';
      throw err;
    }
  }
  return conn;
}

function ugcDatabaseName(env = process.env) {
  const conn = getUgcConnection(env);
  return (conn && conn.name) || null;
}

function resetUgcConnectionCache() {
  cached = null;
}

function bindUgcModel(name, schema) {
  // Always ensure the schema exists on the default connection for tools/introspection.
  if (!mongoose.models[name]) {
    mongoose.model(name, schema);
  }

  const resolve = () => {
    const conn = getUgcConnection();
    if (!conn) return mongoose.models[name];
    if (conn.models[name]) return conn.models[name];
    return conn.model(name, schema);
  };

  // Proxy so existing `Model.find()` call sites use the scoped connection after connect.
  // Own properties on the proxy target hold static exports (STATUSES, PERMISSIONS, …).
  const target = function UgcModelProxy() {};
  return new Proxy(target, {
    get(proxyTarget, prop) {
      if (Object.prototype.hasOwnProperty.call(proxyTarget, prop)) return proxyTarget[prop];
      if (prop === 'schema') return schema;
      if (prop === 'modelName') return name;
      if (prop === 'collection') return resolve().collection;
      if (prop === 'db') return resolve().db;
      if (prop === 'prototype') return resolve().prototype;
      if (prop === Symbol.toStringTag) return 'UgcModelProxy';
      if (prop === 'then') return undefined;
      const model = resolve();
      const value = model[prop];
      if (typeof value === 'function') return value.bind(model);
      return value;
    },
    set(proxyTarget, prop, value) {
      proxyTarget[prop] = value;
      return true;
    },
    construct(_proxyTarget, args) {
      const Model = resolve();
      return new Model(...args);
    },
    apply(_proxyTarget, thisArg, args) {
      const Model = resolve();
      return Model.apply(thisArg, args);
    },
  });
}

module.exports = {
  VALIDATION_DB_NAME,
  FORBIDDEN_APP_DB_NAMES,
  scopedValidationEnabled,
  getUgcConnection,
  assertUgcConnection,
  ugcDatabaseName,
  resetUgcConnectionCache,
  bindUgcModel,
};
