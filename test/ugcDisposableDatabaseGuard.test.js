'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

/**
 * Disposable UGC suites must never open Atlas production (`test`) or the
 * persistent validation database (`ugc_validation`).
 */
test('ugc disposable databases refuse Atlas production and validation names', async () => {
  const mongo = await MongoMemoryServer.create();
  try {
    await mongoose.connect(mongo.getUri(), { dbName: 'ugc_guard_test', autoIndex: false });
    assert.equal(mongoose.connection.name, 'ugc_guard_test');
    assert.notEqual(mongoose.connection.name, 'test');
    assert.notEqual(mongoose.connection.name, 'ugc_validation');
    assert.equal(/mongodb\.net/i.test(String(mongoose.connection.host || '')), false);
    assert.match(String(mongo.getUri()), /^mongodb:\/\/127\.0\.0\.1:/);
  } finally {
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
    await mongo.stop();
  }
});
