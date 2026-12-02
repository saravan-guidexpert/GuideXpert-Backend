'use strict';

const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
require('../config/mongooseSafety');

process.env.ADMIN_JWT_SECRET = 'ugc-fixture-workspace-secret';
process.env.UGC_ENABLED = 'true';

const Admin = require('../models/Admin');
const UgcCreator = require('../models/UgcCreator');
const UgcCreatorAccount = require('../models/UgcCreatorAccount');
const UgcSynchronization = require('../models/UgcSynchronization');
const ugcAdminRoutes = require('../routes/ugcAdminRoutes');
const { buildOperationsRouter } = require('../routes/ugcOperationsRoutes');
const { issueOperatorGrant } = require('../services/ugc/operations/permissions');
const { issueOperationalAuthorization } = require('../services/ugc/execution/operationalAuthorization');
const { PRIMARY_ACTOR } = require('../services/ugc/providers/instagram/adapter');

function preflight() {
  return {
    planId: 'FREE',
    isPaying: false,
    monthlyBasePriceUsd: 0,
    includedCreditsUsd: 5,
    usageCeilingUsd: 5,
    usageUsd: 0,
    remainingUsd: 4,
    activeRunCount: 0,
    pricingModel: 'PAY_PER_EVENT',
    userId: 'fixture-account',
  };
}

async function main() {
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { dbName: 'ugc_fixture_workspace' });
  const admin = await Admin.create({
    username: 'fixture-operator',
    password: 'fixture-operator-pass',
    name: 'Fixture operator',
    isSuperAdmin: false,
    sectionAccess: ['ugc'],
  });
  await issueOperatorGrant({
    adminId: admin._id,
    issuedBy: admin._id,
    permissions: ['request_synchronization', 'verify_accounts'],
  });
  const creator = await UgcCreator.create({
    displayName: 'Fixture creator',
    status: 'active',
    createdBy: admin._id,
    updatedBy: admin._id,
  });
  const account = await UgcCreatorAccount.create({
    creatorId: creator._id,
    platform: 'instagram',
    platformAccountId: '1000000000000000888',
    handle: 'fixture.sample',
    canonicalProfileUrl: 'https://www.instagram.com/fixture.sample/',
    normalizedAccountKey: 'instagram:id:fixture-sample',
    identityStatus: 'verified',
    status: 'active',
    createdBy: admin._id,
    updatedBy: admin._id,
  });
  await issueOperationalAuthorization({
    authorizationKey: 'phase-6d-fixture-workspace',
    accountId: account._id,
    provider: PRIMARY_ACTOR,
    platform: 'instagram',
    operations: ['profile', 'content'],
    maxContentItems: 5,
    maxProfileExecutions: 1,
    maxContentExecutions: 1,
    maxExposureUsd: 0.5,
    expiresAt: new Date(Date.now() + 3600000),
    scope: 'single_use',
  }, admin._id, new Date());
  await UgcSynchronization.create({
    accountId: account._id,
    creatorId: creator._id,
    platform: 'instagram',
    intent: 'manual',
    scope: 'full',
    status: 'completed',
    startedAt: new Date('2026-12-03T00:00:00.000Z'),
    completedAt: new Date('2026-12-03T00:00:00.000Z'),
  });
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const origin = req.get('origin') || '';
    if (/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(origin)) {
      res.set('Access-Control-Allow-Origin', origin);
      res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-ugc-preview');
      res.set('Access-Control-Allow-Methods', 'GET, POST, PATCH, OPTIONS');
    }
    if (req.method === 'OPTIONS') return res.status(204).end();
    return next();
  });
  app.post('/api/admin/login', async (req, res) => {
    const found = await Admin.findOne({ username: req.body && req.body.username });
    if (!found || !(await found.comparePassword(req.body && req.body.password))) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }
    const token = jwt.sign({ adminId: String(found._id) }, process.env.ADMIN_JWT_SECRET, { expiresIn: '1h' });
    return res.status(200).json({
      success: true,
      token,
      user: { id: String(found._id), username: found.username, name: found.name, isSuperAdmin: false, sectionAccess: found.sectionAccess },
    });
  });
  app.use('/api/admin/ugc/operations', buildOperationsRouter({
    env: { UGC_LOCAL_EXECUTION: 'local' },
    readPreflight: async () => preflight(),
  }));
  app.use('/api/admin/ugc', ugcAdminRoutes);
  app.listen(5107, '127.0.0.1', () => {
    console.log('Fixture workspace listening on http://127.0.0.1:5107');
  });
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
