'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { calculateObjectSize } = require('bson');
const {
  delta,
  velocity,
  momentumFromPoints,
  followerEngagement,
  viewEngagement,
  engagementTrend,
  classifyDiscovery,
  coverageAssessment,
  compareContent,
  selectAccountPair,
} = require('../services/ugc/analytics/performanceMath');

const HOUR = 60 * 60 * 1000;
const T0 = new Date('2026-12-05T00:30:00.000Z');

function metric(availability, value = null) {
  return { availability, value };
}

describe('historical performance calculations', () => {
  test('keeps missing, zero, unchanged, and negative deltas distinct', () => {
    const missing = delta(metric('missing'), metric('present', 5));
    assert.equal(missing.status, 'unavailable');
    assert.equal(missing.absolute, null);
    const zeroBase = delta(metric('zero', 0), metric('present', 5));
    assert.equal(zeroBase.absolute, 5);
    assert.equal(zeroBase.percentageStatus, 'unavailable');
    const unchanged = delta(metric('present', 642), metric('present', 642));
    assert.equal(unchanged.change, 'unchanged');
    assert.equal(unchanged.absolute, 0);
    const decrease = delta(metric('present', 14893), metric('present', 14890));
    assert.equal(decrease.change, 'decrease');
    assert.equal(decrease.absolute, -3);
    assert.ok(decrease.absolute < 0);
  });

  test('classifies 100 views per hour then 90 views per hour as slowing', () => {
    const result = momentumFromPoints([
      { observedAt: T0, value: 0 },
      { observedAt: new Date(T0.getTime() + (10 * HOUR)), value: 1000 },
      { observedAt: new Date(T0.getTime() + (24 * HOUR)), value: 2260 },
    ]);
    assert.equal(result.state, 'slowing');
    assert.equal(result.velocities[0].perHour, 100);
    assert.equal(result.velocities[1].perHour, 90);
    assert.equal(result.velocities[1].absolute, 1260);
    assert.equal(result.velocities[1].elapsedHours, 14);
    const missing = momentumFromPoints([
      { observedAt: T0, value: 10 },
      { observedAt: new Date(T0.getTime() + HOUR), value: 20 },
    ]);
    assert.equal(missing.state, 'insufficient_data');
    const unavailable = velocity(1000, 1260, T0, T0);
    assert.equal(unavailable.status, 'unavailable');
  });

  test('does not mix follower and view engagement or treat missing views as zero', () => {
    const items = [
      { contentId: 'a', likes: metric('present', 10), comments: metric('present', 0), views: metric('missing') },
      { contentId: 'b', likes: metric('present', 4), comments: metric('present', 1), views: metric('present', 100) },
    ];
    const followers = followerEngagement(items, metric('present', 100));
    assert.equal(followers.contributingCount, 2);
    assert.equal(followers.mean, 7.5);
    const views = viewEngagement(items);
    assert.equal(views.contributingCount, 1);
    assert.equal(views.mean, 5);
    assert.deepEqual(views.ids, ['b']);
    const zeroViews = viewEngagement([
      { contentId: 'c', likes: metric('present', 1), comments: metric('present', 1), views: metric('zero', 0) },
    ]);
    assert.equal(zeroViews.status, 'insufficient_data');
    const different = engagementTrend(
      { status: 'present', mean: 5, ids: ['a'] },
      { status: 'present', mean: 8, ids: ['a', 'b'] }
    );
    assert.equal(different.status, 'insufficient_comparable_data');
    assert.equal(different.percentagePoints, null);
    const same = engagementTrend(
      { status: 'present', mean: 5, ids: ['a'] },
      { status: 'present', mean: 8, ids: ['a'] }
    );
    assert.equal(same.percentagePoints, 3);
  });

  test('separates new posts, unsampled older posts, and posts that left the five-item window', () => {
    const previousAt = new Date('2026-12-04T10:30:00.000Z');
    assert.equal(classifyDiscovery({ inPrevious: false, inLatest: true, publishedAt: null }, previousAt).recentlyPublished, false);
    assert.equal(classifyDiscovery({
      inPrevious: false,
      inLatest: true,
      publishedAt: '2026-07-14T13:46:31.000Z',
    }, previousAt).classification, 'previously_published_newly_sampled');
    assert.equal(classifyDiscovery({
      inPrevious: false,
      inLatest: true,
      publishedAt: '2026-12-05T01:00:00.000Z',
    }, previousAt).classification, 'recently_published');
    const absent = classifyDiscovery({ inPrevious: true, inLatest: false, publishedAt: '2026-07-14T13:46:31.000Z' }, previousAt);
    assert.equal(absent.deleted, false);
    assert.equal(absent.classification, 'absent_from_latest_sample');
    const compared = compareContent(
      [{ contentId: 'old', relationship: 'owned', likes: metric('present', 10), comments: metric('present', 1), views: metric('present', 100) }],
      [{ contentId: 'collab', relationship: 'collaborator', publishedAt: '2026-12-05T02:00:00.000Z', likes: metric('present', 3), comments: metric('present', 1), views: metric('missing') }],
      previousAt,
      T0,
      6
    );
    const collaborator = compared.rows.find((row) => row.contentId === 'collab');
    assert.equal(collaborator.owned, false);
    assert.equal(collaborator.collaborator, true);
    const missing = compared.rows.find((row) => row.contentId === 'old');
    assert.equal(missing.stale, true);
    assert.equal(missing.deleted, undefined);
    assert.equal(missing.discovery.deleted, false);
    assert.equal(compared.coverage.warning, true);
    assert.equal(compared.coverage.completeness, 'partial');
    const quiet = coverageAssessment({ matchedCount: 2, newlyDiscovered: 0, absentFromLatest: 0, latestCount: 2, previousCount: 2, reportedPostDelta: 0 });
    assert.equal(quiet.completeness, 'complete');
    assert.equal(quiet.warning, false);
  });

  test('selects stored comparison windows and reports a missing interval as unavailable', () => {
    const morning = { observedAt: '2026-12-05T00:30:00.000Z', followerCount: metric('present', 642) };
    const afternoon = { observedAt: '2026-12-05T10:30:00.000Z', followerCount: metric('present', 643) };
    const nextMorning = { observedAt: '2026-12-06T00:30:00.000Z', followerCount: metric('present', 644) };
    const pair = selectAccountPair([morning, afternoon, nextMorning], 'morning_afternoon');
    assert.equal(pair.from.observedAt, morning.observedAt);
    assert.equal(pair.to.observedAt, afternoon.observedAt);
    const overnight = selectAccountPair([morning, afternoon, nextMorning], 'previous_afternoon_current_morning');
    assert.equal(overnight.from.observedAt, afternoon.observedAt);
    assert.equal(overnight.to.observedAt, nextMorning.observedAt);
    const tooSoon = selectAccountPair([morning, afternoon], 'thirty_days');
    assert.equal(tooSoon.status, 'unavailable');
  });

  test('measures representative fixture documents without claiming production storage', () => {
    const accountSnapshot = {
      schemaVersion: 1,
      accountId: '6b0d9c7f6485dc04190f76c8',
      creatorId: '6b0d9c7f6485dc04190f76c0',
      platform: 'instagram',
      platformAccountId: '44314487500',
      provider: 'instagram-data-api/instagram-scraper',
      observedAt: T0,
      sourceExecutionId: '6b1110bca976c41bf3d6af4d',
      followerCount: metric('present', 642),
      followingCount: metric('present', 395),
      subscriberCount: metric('unsupported'),
      contentCount: metric('present', 10),
      totalViews: metric('unsupported'),
      displayName: metric('present', 'Fixture'),
      handle: metric('present', 'fixture.sample'),
      biography: metric('present', 'short biography'),
      description: metric('missing'),
      accountVisibility: metric('present', 'public'),
      badgeVerified: { availability: 'present', value: false },
    };
    const contentSnapshot = {
      schemaVersion: 1,
      contentId: '6b0d9c7f6485dc04190f76d0',
      accountId: '6b0d9c7f6485dc04190f76c8',
      creatorId: '6b0d9c7f6485dc04190f76c0',
      observedAt: T0,
      sourceExecutionId: '6b1110bca976c41bf3d6af4e',
      likeCount: metric('present', 432),
      commentCount: metric('present', 10),
      viewCount: metric('present', 14893),
      playCount: metric('missing'),
      saveCount: metric('unsupported'),
      shareCount: metric('unsupported'),
      repostCount: metric('unsupported'),
    };
    const accountBytes = calculateObjectSize(accountSnapshot);
    const contentBytes = calculateObjectSize(contentSnapshot);
    const occurrenceKey = calculateObjectSize({ requestKey: 'scheduled:6b0d9c7f6485dc04190f76c8:phase-6e2-instagram-twice-daily-pilot:2026-12-05:afternoon' });
    assert.ok(accountBytes > 200 && accountBytes < 2000);
    assert.ok(contentBytes > 100 && contentBytes < 1500);
    assert.ok(occurrenceKey > 20 && occurrenceKey < 400);
    console.log(JSON.stringify({ accountSnapshotBytes: accountBytes, contentSnapshotBytes: contentBytes, occurrenceKeyBytes: occurrenceKey }));
  });
});
