'use strict';

process.env.ADMIN_JWT_SECRET = 'ugc-instagram-fixture-secret';
process.env.UGC_ENABLED = 'true';

const express = require('express');
const jwt = require('jsonwebtoken');
const Admin = require('../models/Admin');
const analyticsRoutes = require('../routes/ugcAnalyticsRoutes');
const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const Account = require('../models/UgcCreatorAccount');
const Creator = require('../models/UgcCreator');
const Association = require('../models/UgcContentAssociation');
const Content = require('../models/UgcContent');
const AccountSnapshot = require('../models/UgcAccountMetricSnapshot');
const ContentSnapshot = require('../models/UgcContentMetricSnapshot');
const Classification = require('../models/UgcContentClassification');
const { GENRES } = require('../services/ugc/classification/taxonomy');
const { readInstagram, listInstagramAccounts } = require('../services/ugc/analytics/instagram');

const id = () => new mongoose.Types.ObjectId();
const date = (day) => new Date('2026-12-' + String(day).padStart(2, '0') + 'T00:00:00.000Z');
const metric = (value) => ({ availability: value == null ? 'missing' : value === 0 ? 'zero' : 'present', value });
const now = () => date(25);
let mongo;
let accounts;
let post;

before(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { dbName: 'ugc_instagram_intelligence', monitorCommands: true });
  const creators = [
    { _id: id(), displayName: 'Alpha', status: 'active' },
    { _id: id(), displayName: 'Beta', status: 'active' },
    { _id: id(), displayName: 'Archived', status: 'archived' },
    { _id: id(), displayName: 'Delta', status: 'active' },
    { _id: id(), displayName: 'Echo', status: 'active' },
  ];
  await Creator.collection.insertMany(creators);
  accounts = [0, 0, 1, 1, 1, 2, 3, 4, 4, 1].map((creator, index) => ({
    _id: id(), creatorId: creators[creator]._id, platform: index === 3 ? 'youtube' : 'instagram',
    normalizedAccountKey: 'fixture:' + index, platformAccountId: String(index + 1),
    status: index === 6 ? 'archived' : 'active', identityStatus: index === 2 ? 'pending_verification' : 'verified',
    handle: 'account' + index, verification: { publicAccessibility: index === 4 ? 'restricted' : 'public' },
  }));
  await Account.collection.insertMany(accounts);
  await AccountSnapshot.collection.insertMany([
    [0, 1, 5, 3], [0, 2, 6, 4], [0, 5, null, 4], [0, 23, 99, 99], [1, 2, 3, 1],
    [2, 2, null, 0], [3, 2, 400, 4], [4, 2, 900, 4], [8, 2, 8, 0], [9, 1, 10, 3], [9, 24, 10, 3],
  ].map(([a, day, followers, reported]) => ({
    accountId: accounts[a]._id, creatorId: accounts[a].creatorId, platform: accounts[a].platform,
    sourceExecutionId: id(), observedAt: date(day), followerCount: metric(followers), contentCount: metric(reported),
    ...(a === 9 ? { accountVisibility: { availability: 'present', value: day > 1 ? 'private' : 'public' } } : {}),
  })));
  const content = [[0, 3], [1, 4], [1, null], [3, 3], [4, 3], [0, 22], [0, 11], [4, 6]].map(([account, day], index) => ({
    _id: id(), platform: accounts[account].platform, platformContentId: 'media-' + index,
    publishedAt: day ? date(day) : null, contentType: index ? 'image' : 'reel', contentTypeAvailability: 'present',
    title: { availability: 'present', value: 'Post ' + index },
  }));
  post = content[0]._id;
  await Content.collection.insertMany(content);
  const association = (a, c, relationship = 'owned') => ({
    contentId: content[c]._id, accountId: accounts[a]._id, creatorId: accounts[a].creatorId,
    platform: accounts[a].platform, relationship, firstObservedAt: date(c === 5 ? 22 : 4),
  });
  await Association.collection.insertMany([
    association(0, 0), association(1, 0, 'collaborator'),
    association(1, 1), association(1, 2), association(3, 3), association(4, 4),
    association(0, 5), association(0, 6), association(0, 7, 'appeared'), association(4, 7),
  ]);
  await ContentSnapshot.collection.insertMany([
    [0, 0, 4, 10, 2, 10], [0, 0, 7, 30, 3, 10], [0, 0, 23, 100, 2, 1], [0, 4, 8, 900, 900, 900],
    [1, 1, 8, 60, 10, null], [2, 1, 8, 0, 0, null], [3, 3, 4, 500, 500, 500], [4, 4, 4, 500, 500, 500],
    [6, 0, 11, 5, 1, 10], [7, 4, 9, 999, 999, 999],
  ].map(([c, a, day, likes, comments, views]) => ({
    contentId: content[c]._id, accountId: accounts[a]._id, sourceExecutionId: id(), observedAt: date(day),
    likeCount: metric(likes), commentCount: metric(comments), viewCount: metric(views),
  })));
  await Classification.collection.insertMany([
    { contentId: post, status: 'classified', reviewStatus: 'approved' },
    { contentId: content[1]._id, status: 'classified', reviewStatus: 'rejected', reviewRequired: true },
  ].map((row) => ({ ...row, platform: 'instagram', primaryGenre: GENRES[0].id, active: true, createdAt: date(8) })));
  await Promise.all([Account, Creator, Content, Association, ContentSnapshot, AccountSnapshot, Classification].map((model) => model.init()));
});

after(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

const query = { now, observedAt: date(20), publishedFrom: date(3), publishedTo: date(10), pageSize: 1 };

test('consolidates the authorized scope independently of page and ranks distinct stored content', async () => {
  const overview = await readInstagram(query);
  const second = await readInstagram({ ...query, page: 2 });
  assert.equal(overview.ok, true);
  assert.equal(overview.summary.accounts, 5);
  assert.equal(overview.summary.creators, 3);
  assert.deepEqual(overview.summary.followers, { value: 17, coverage: 3 });
  assert.deepEqual(overview.summary.reported, { value: 5, coverage: 4 });
  assert.equal(overview.summary.withContent, 2);
  assert.equal(overview.summary.withoutContent, 3);
  assert.equal(overview.counts.collected, 5);
  assert.equal(overview.counts.published, 3);
  assert.equal(overview.summary.publishingCreators, 1);
  assert.equal(overview.summary.publishingAccounts, 2);
  assert.equal(overview.metrics.likes.total, 90);
  assert.equal(overview.metrics.views.available, 1);
  assert.equal(overview.metrics.likes.missing, 1);
  assert.equal(overview.top.total, 2);
  assert.deepEqual(overview.top.rows.map((row) => row.title.value), ['Post 1', 'Post 0']);
  assert.equal(overview.counts.classified, 1);
  assert.equal(overview.counts.review, 1);
  assert.equal(overview.genres[0].count, 1);
  assert.deepEqual(overview.summary, second.summary);
  assert.notEqual(overview.accounts.rows[0].id, second.accounts.rows[0].id);
  assert.equal(overview.accounts.rows[0].followerRate, null);
  assert.ok(second.accounts.rows[0].followerRate > 100);
  assert.equal(second.accounts.rows[0].history.absolute, null);
});

test('preserves publication boundaries, ownership, restricted scope, and historical observations', async () => {
  const owned = await readInstagram({ ...query, ownership: 'owned' });
  assert.equal(owned.counts.published, 2);
  const collab = await readInstagram({ ...query, ownership: 'collaborator' });
  assert.equal(collab.counts.published, 2);
  const all = await readInstagram({ now, observedAt: date(20), accountIds: String(accounts[0]._id) });
  assert.equal(all.accounts.rows[0].history.count, 2);
  assert.equal(all.accounts.rows[0].history.absolute, 1);
  const edge = await readInstagram({ ...query, publishedTo: date(3) });
  assert.equal(edge.counts.published, 1);
  const localDay = await readInstagram({ now, publishedFrom: '2026-12-03', publishedTo: '2026-12-03' });
  assert.equal(localDay.counts.published, 1);
  assert.equal(localDay.scope.publishedFrom.toISOString(), '2026-12-02T18:30:00.000Z');
  const unrestricted = await readInstagram({ now });
  assert.equal(unrestricted.counts.collected, 6);
  assert.equal(unrestricted.counts.published, 5);
  assert.equal(unrestricted.accounts.total, 5);
  assert.equal(unrestricted.counts.eligible, 6);
  for (const index of [3, 4, 5, 6, 9]) {
    const restricted = await readInstagram({ ...query, accountIds: String(accounts[index]._id) });
    assert.equal(restricted.code, 'account_unavailable');
  }
  const directory = await listInstagramAccounts({ q: 'account0' });
  assert.equal(directory.total, 1);
  assert.equal(directory.rows[0].id, String(accounts[0]._id));
});

test('ranks comparable view-based engagement and sorts all follower observations before paging', async () => {
  const dashboard = await readInstagram({ ...query, sort: 'viewEngagement', accountSort: 'followersAsc' });
  assert.equal(dashboard.top.total, 1);
  assert.equal(dashboard.top.rows[0].rankValue, 330);
  assert.equal(dashboard.accounts.rows[0].id, String(accounts[1]._id));
});

test('shares the UGC feature and admin gates on both read-only routes', async (t) => {
  const app = express();
  app.use('/analytics', analyticsRoutes);
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = (adminId) => jwt.sign({ adminId }, process.env.ADMIN_JWT_SECRET);
  t.mock.method(Admin, 'findById', async (adminId) => ({ sectionAccess: adminId === 'ugc' ? ['ugc'] : ['leads'] }));
  const request = (pathname, admin) => fetch('http://127.0.0.1:' + server.address().port + '/analytics' + pathname, {
    headers: admin ? { Authorization: 'Bearer ' + token(admin) } : {},
  });
  for (const endpoint of ['/instagram', '/instagram/accounts']) {
    assert.equal((await request(endpoint)).status, 401);
    assert.equal((await request(endpoint, 'other')).status, 403);
    const response = await request(endpoint, 'ugc');
    assert.equal(response.status, 200);
    assert.equal((await response.json()).success, true);
  }
  const restricted = await request('/instagram?accountIds=' + accounts[4]._id, 'ugc');
  assert.equal(restricted.status, 404);
});

test('keeps complete totals on account directories with six to hundreds of accounts', async (t) => {
  const sample = [];
  const client = mongoose.connection.getClient();
  const commands = [];
  const capture = ({ commandName, command }) => {
    if (commandName === 'aggregate' && command.aggregate === Association.collection.name) {
      commands.push({ aggregate: command.aggregate, pipeline: command.pipeline, cursor: {}, allowDiskUse: true });
    }
  };
  client.on('commandStarted', capture);
  t.after(() => client.off('commandStarted', capture));
  for (const count of [6, 50, 100, 300]) {
    const extraAccounts = Array.from({ length: count - 5 - sample.length }, () => {
      const _id = id();
      sample.push(_id);
      return { _id, creatorId: accounts[2].creatorId, platform: 'instagram', status: 'active', normalizedAccountKey: 'scale:' + _id };
    });
    await Account.collection.insertMany(extraAccounts);
    const posts = extraAccounts.flatMap((account) => Array.from({ length: 5 }, () => ({ _id: id(), account })));
    await Content.collection.insertMany(posts.map(({ _id }) => ({
      _id, platform: 'instagram', platformContentId: String(_id), publishedAt: date(4),
    })));
    await Association.collection.insertMany(posts.map(({ _id, account }) => ({
      contentId: _id, accountId: account._id, creatorId: account.creatorId, platform: 'instagram',
      relationship: 'owned', firstObservedAt: date(4),
    })));
    await ContentSnapshot.collection.insertMany(posts.map(({ _id, account }) => ({
      contentId: _id, accountId: account._id, sourceExecutionId: id(), observedAt: date(4), likeCount: metric(1),
    })));
    const start = performance.now();
    const dashboard = await readInstagram({ ...query, page: 2 });
    assert.equal(dashboard.summary.accounts, count);
    assert.equal(dashboard.accounts.rows.length, 1);
    assert.equal(dashboard.summary.withoutContent, 3);
    assert.equal(dashboard.metrics.likes.total, 90 + 5 * (count - 5));
    assert.ok(dashboard.audience.length <= 10);
    t.diagnostic(count + ' accounts / ' + dashboard.summary.collected + ' collected posts: ' + Math.round(performance.now() - start) + ' ms in isolated MongoDB');
  }
  for (const command of commands.slice(-2)) {
    const plan = await mongoose.connection.db.command({ explain: command, verbosity: 'executionStats' });
    const cursor = plan.stages?.find((stage) => stage.$cursor)?.$cursor;
    assert.ok(cursor?.executionStats);
    const lookups = plan.stages.filter((stage) => stage.$lookup).flatMap((stage) => stage.indexesUsed || []);
    assert.ok(lookups.includes('ugc_content_snapshots_history'));
    t.diagnostic('Dashboard pipeline: ' + cursor.executionStats.totalDocsExamined + ' association documents, lookup indexes ' + [...new Set(lookups)].join(', '));
  }
  const associationPlan = await Association.find({ accountId: accounts[0]._id }).explain('executionStats');
  const snapshotPlan = await ContentSnapshot.find({ contentId: post, observedAt: { $lte: date(20) } }).sort({ observedAt: -1 }).limit(1).explain('executionStats');
  for (const explain of [associationPlan, snapshotPlan]) {
    assert.match(JSON.stringify(explain.queryPlanner.winningPlan), /IXSCAN/);
    t.diagnostic('Indexed probe: ' + explain.executionStats.totalKeysExamined + ' keys, ' + explain.executionStats.totalDocsExamined + ' documents');
  }
});
