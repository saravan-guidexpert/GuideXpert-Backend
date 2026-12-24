'use strict';

process.env.NODE_ENV = 'test';

const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const jeeMockTestLoginRoutes = require('../routes/jeeMockTestLoginRoutes');
const { listJeeMockTestLogins, getJeeMockTestLoginSummary } = require('../controllers/jeeMockTestLoginController');
const JeeMockTestLogin = require('../models/JeeMockTestLogin');
const VerifiedPhoneSession = require('../models/VerifiedPhoneSession');
const otpStore = require('../utils/otpStore');

let mongo;
let server;
let baseUrl;

async function request(method, urlPath, { body } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json();
  return { status: response.status, payload };
}

async function markPhoneVerified(phone) {
  otpStore.addVerified(phone);
  await VerifiedPhoneSession.findOneAndUpdate(
    { phone },
    { phone, verifiedAt: new Date() },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
}

describe('JEE mock test login access', { timeout: 180000, concurrency: 1 }, () => {
  before(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'jee_mock_test_login_test' });
    const app = express();
    app.use(express.json());
    app.use('/api/mock-test-login', jeeMockTestLoginRoutes);
    app.get('/api/admin/mock-test-login/summary', getJeeMockTestLoginSummary);
    app.get('/api/admin/mock-test-login', listJeeMockTestLogins);
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', resolve);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    await mongo.stop();
  });

  beforeEach(async () => {
    await JeeMockTestLogin.deleteMany({});
    await VerifiedPhoneSession.deleteMany({});
    otpStore.removeVerified('9876543210');
    otpStore.removeVerified('9123456780');
  });

  test('start saves name and mobile after OTP is requested', async () => {
    const started = await request('POST', '/api/mock-test-login/start', {
      body: {
        name: 'Asha Reddy',
        mobileNumber: '9876543210',
        utm_source: 'instagram',
        utm_content: 'creator-a',
      },
    });
    assert.equal(started.status, 200);
    assert.equal(started.payload.success, true);
    assert.ok(started.payload.data.loginId);

    const row = await JeeMockTestLogin.findById(started.payload.data.loginId).lean();
    assert.equal(row.name, 'Asha Reddy');
    assert.equal(row.mobileNumber, '9876543210');
    assert.equal(row.otpVerified, false);
    assert.equal(row.utm_source, 'instagram');
    assert.equal(row.utm_content, 'creator-a');
  });

  test('complete rejects unverified phones', async () => {
    const started = await request('POST', '/api/mock-test-login/start', {
      body: { name: 'Asha Reddy', mobileNumber: '9876543210' },
    });
    const completed = await request('POST', '/api/mock-test-login/complete', {
      body: {
        loginId: started.payload.data.loginId,
        mobileNumber: '9876543210',
      },
    });
    assert.equal(completed.status, 400);
    assert.match(completed.payload.message, /verify your mobile number/i);

    const row = await JeeMockTestLogin.findById(started.payload.data.loginId).lean();
    assert.equal(row.otpVerified, false);
  });

  test('complete marks the login verified after OTP', async () => {
    const started = await request('POST', '/api/mock-test-login/start', {
      body: { name: 'Asha Reddy', mobileNumber: '9876543210' },
    });
    await markPhoneVerified('9876543210');
    const completed = await request('POST', '/api/mock-test-login/complete', {
      body: {
        loginId: started.payload.data.loginId,
        name: 'Asha Reddy',
        mobileNumber: '9876543210',
      },
    });
    assert.equal(completed.status, 200);
    assert.equal(completed.payload.success, true);
    assert.equal(completed.payload.data.otpVerified, true);
    assert.equal(completed.payload.data.status, 'verified');

    const row = await JeeMockTestLogin.findById(started.payload.data.loginId).lean();
    assert.equal(row.otpVerified, true);
    assert.ok(row.verifiedAt);
  });

  test('admin list returns login activity with status filter', async () => {
    const pending = await request('POST', '/api/mock-test-login/start', {
      body: { name: 'Pending Student', mobileNumber: '9876543210' },
    });
    const verifiedStart = await request('POST', '/api/mock-test-login/start', {
      body: { name: 'Verified Student', mobileNumber: '9123456780' },
    });
    await markPhoneVerified('9123456780');
    await request('POST', '/api/mock-test-login/complete', {
      body: {
        loginId: verifiedStart.payload.data.loginId,
        mobileNumber: '9123456780',
      },
    });

    const all = await request('GET', '/api/admin/mock-test-login');
    assert.equal(all.status, 200);
    assert.equal(all.payload.data.length, 2);

    const verifiedOnly = await request('GET', '/api/admin/mock-test-login?status=verified');
    assert.equal(verifiedOnly.payload.data.length, 1);
    assert.equal(verifiedOnly.payload.data[0].name, 'Verified Student');
    assert.equal(verifiedOnly.payload.data[0].status, 'verified');

    const pendingOnly = await request('GET', '/api/admin/mock-test-login?status=otp_sent');
    assert.equal(pendingOnly.payload.data.length, 1);
    assert.equal(pendingOnly.payload.data[0].id, pending.payload.data.loginId);
    assert.equal(pendingOnly.payload.data[0].status, 'otp_sent');

    const summary = await request('GET', '/api/admin/mock-test-login/summary');
    assert.equal(summary.status, 200);
    assert.equal(summary.payload.data.kpis.total, 2);
    assert.equal(summary.payload.data.kpis.verified, 1);
    assert.equal(summary.payload.data.kpis.otpSent, 1);
    assert.equal(summary.payload.data.kpis.unique, 2);
    assert.ok(Array.isArray(summary.payload.data.calendar.days));
    assert.ok(summary.payload.data.calendar.days.some((day) => day.count >= 1));
  });
});
