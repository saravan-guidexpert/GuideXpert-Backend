'use strict';

/**
 * Seed UGC operator grants into ugc_validation for controlled production testing.
 * Usage:
 *   UGC_SCOPED_VALIDATION_DB=true node scripts/ugcSeedOperatorGrants.js --admin-id <ObjectId>
 */
require('dotenv').config();
const mongoose = require('mongoose');
const { issueOperatorGrant } = require('../services/ugc/operations/permissions');
const { PERMISSIONS } = require('../models/UgcOperatorGrant');
const { assertUgcConnection } = require('../services/ugc/db/connection');

async function main() {
  const adminId = process.argv.includes('--admin-id')
    ? process.argv[process.argv.indexOf('--admin-id') + 1]
    : process.env.UGC_OPERATOR_ADMIN_ID;
  if (!adminId) {
    throw new Error('Pass --admin-id <ObjectId> or set UGC_OPERATOR_ADMIN_ID');
  }
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is required');
  await mongoose.connect(process.env.MONGODB_URI);
  assertUgcConnection(process.env);
  const result = await issueOperatorGrant({
    adminId,
    issuedBy: adminId,
    permissions: [...PERMISSIONS],
    note: 'seeded for production controlled testing',
  });
  await mongoose.disconnect();
  if (!result.ok) {
    console.error(result);
    process.exit(1);
  }
  console.log(JSON.stringify({
    ok: true,
    adminId: String(result.grant.adminId),
    permissions: result.grant.permissions,
    database: mongoose.connection.name,
  }, null, 2));
}

main().catch(async (err) => {
  console.error(err);
  try { await mongoose.disconnect(); } catch { /* ignore */ }
  process.exit(1);
});
