'use strict';

const path = require('path');
const mongoose = require('mongoose');

/** Shared boot for operator scripts: loads .env, scopes to ugc_validation, connects. Never prints secrets. */
async function boot() {
  require('dotenv').config({ path: path.join(__dirname, '../.env') });
  process.env.UGC_VALIDATION_DATABASE = 'ugc_validation';
  process.env.UGC_SCOPED_VALIDATION_DB = 'true';
  const { connectValidationDb } = require('../services/ugc/validation/connectValidationDb');
  await connectValidationDb();
}

function run(main) {
  boot()
    .then(main)
    .catch((error) => {
      console.error(JSON.stringify({ ok: false, code: error && error.code ? error.code : 'script_failed', message: String(error && error.message).slice(0, 200) }));
      process.exitCode = 1;
    })
    .finally(async () => {
      try { await mongoose.disconnect(); } catch { /* ignore */ }
    });
}

function arg(name, fallback = null) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

module.exports = { run, arg };
