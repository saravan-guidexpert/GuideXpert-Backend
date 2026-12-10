'use strict';

/**
 * UGC read-path benchmark.
 *
 * Replays the requests the UGC dashboard sends against the real Express router
 * and the real services, on a seeded in-memory MongoDB, and reports for every
 * request: wall time, response size, how many database commands it issued, how
 * long the database was busy versus the application, and (with --explain) the
 * MongoDB execution plan of its slowest queries.
 *
 * Safety: it only ever talks to a MongoDB started by mongodb-memory-server. It
 * never reads MONGODB_URI, removes every provider credential from the
 * environment, and fails the run if anything attempts an outbound network call.
 *
 * Usage:
 *   node scripts/ugcPerfBenchmark.js [--scale small|prod] [--runs 5] [--only text[,text]]
 *                                    [--explain] [--latency-ms 2] [--out file.json] [--compare before.json]
 */

const path = require('path');
const http = require('http');
const https = require('https');

const args = process.argv.slice(2);
function flag(name, fallback = null) {
  const index = args.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const next = args[index + 1];
  return next && !next.startsWith('--') ? next : true;
}

const SCALES = {
  small: { creators: 24, ytShare: 0.7, igPosts: 1500, ytPosts: 6000 },
  prod: { creators: 120, ytShare: 0.8, igPosts: 6000, ytPosts: 30000 },
};
const scaleName = flag('scale', 'prod');
const SCALE = SCALES[scaleName];
if (!SCALE) {
  console.error(`Unknown --scale ${scaleName}. Use small or prod.`);
  process.exit(2);
}
const RUNS = Math.max(1, Number(flag('runs', 5)) || 5);
const ONLY = flag('only') && flag('only') !== true ? String(flag('only')).split(',').map((s) => s.trim().toLowerCase()) : null;
const EXPLAIN = Boolean(flag('explain', false));
const OUT = flag('out') && flag('out') !== true ? String(flag('out')) : null;
const COMPARE = flag('compare') && flag('compare') !== true ? String(flag('compare')) : null;
// One-way delay added between the application and MongoDB, to model an Atlas round trip (2 ms each way = 4 ms RTT).
const LATENCY_MS = Math.max(0, Number(flag('latency-ms', 0)) || 0);
// Also create the proposed indexes of scripts/ugcPerformanceIndexes.js (not in production until approved), to measure them.
const CANDIDATE_INDEXES = Boolean(flag('candidate-indexes', false));

// Nothing in this script may reach a real database or a provider.
for (const key of ['MONGODB_URI', 'MONGODB_URI_FALLBACK', 'APIFY_API_TOKEN', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY',
  'YOUTUBE_API_KEY', 'GEMINI_API_KEY', 'UGC_YOUTUBE_API_KEY']) delete process.env[key];
process.env.NODE_ENV = 'test';
process.env.UGC_ENABLED = 'true';
process.env.ADMIN_JWT_SECRET = 'ugc-perf-benchmark-secret';

const outbound = [];
globalThis.fetch = async (url) => {
  outbound.push(String(url));
  throw new Error('outbound network is blocked in the UGC benchmark');
};
for (const lib of [https, http]) {
  const original = lib.request;
  lib.request = function guarded(first, ...rest) {
    const host = typeof first === 'string' ? new URL(first).hostname : (first && (first.hostname || first.host)) || '';
    if (host && host !== '127.0.0.1' && host !== 'localhost') {
      outbound.push(String(host));
      throw new Error('outbound network is blocked in the UGC benchmark');
    }
    return original.call(this, first, ...rest);
  };
}

const root = path.join(__dirname, '..');
const mongoose = require(path.join(root, 'node_modules', 'mongoose'));
const express = require(path.join(root, 'node_modules', 'express'));
const jwt = require(path.join(root, 'node_modules', 'jsonwebtoken'));
const { MongoMemoryServer } = require(path.join(root, 'node_modules', 'mongodb-memory-server'));
require(path.join(root, 'config', 'mongooseSafety'));
const fs = require('fs');
const net = require('net');

// A delaying TCP proxy: every chunk, in both directions, is held for LATENCY_MS and released in order.
function startLatencyProxy(targetPort, delayMs) {
  return new Promise((resolve) => {
    const sockets = new Set();
    const server = net.createServer((client) => {
      const upstream = net.connect(targetPort, '127.0.0.1');
      sockets.add(client).add(upstream);
      const relay = (from, to) => {
        from.on('data', (chunk) => setTimeout(() => { if (!to.destroyed) to.write(chunk); }, delayMs));
        from.on('close', () => setTimeout(() => to.destroy(), delayMs));
        from.on('error', () => to.destroy());
      };
      relay(client, upstream);
      relay(upstream, client);
    });
    server.listen(0, '127.0.0.1', () => resolve({
      port: server.address().port,
      close: () => { for (const socket of sockets) socket.destroy(); server.close(); },
    }));
  });
}

const model = (name) => require(path.join(root, 'models', name));
const Admin = model('Admin');
const admins = new Map();
Admin.findById = (id) => Promise.resolve(admins.get(String(id)) || null);

const oid = () => new mongoose.Types.ObjectId();
const metric = (value, availability = 'present') => ({ value, availability });
const missing = { value: null, availability: 'missing' };
const unsupported = { value: null, availability: 'unsupported' };

// Small deterministic generator so every run seeds the same library.
let seed = 20260901;
function rand() {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
}
const pick = (list) => list[Math.floor(rand() * list.length)];

const GENRES = ['travel', 'food', 'fitness', 'education', 'technology', 'fashion', 'comedy', 'finance', 'gaming', 'music'];
const TOPICS = ['budgeting', 'street food', 'workout', 'exam prep', 'gadgets', 'styling', 'sketch', 'investing', 'esports', 'covers'];
const WORDS = ('learn today best simple guide review how to reasons budget travel food street market morning routine student college career '
  + 'exam prepare strategy results daily watch subscribe channel episode story honest tips mistakes beginner advanced complete full plan').split(' ');
// Real captions, descriptions and model output are kilobytes, not bytes; the seed keeps that so payload costs are measured.
function text(length) {
  let out = '';
  while (out.length < length) out += `${WORDS[Math.floor(rand() * WORDS.length)]} `;
  return out.slice(0, length).trim();
}

async function seedLibrary() {
  const now = new Date();
  const day = 86400000;
  const adminId = oid();
  const creators = [];
  const accounts = [];
  const policies = [];
  for (let i = 0; i < SCALE.creators; i += 1) {
    const creatorId = oid();
    creators.push({
      _id: creatorId, displayName: `Creator ${String(i).padStart(3, '0')}`, status: i % 25 === 24 ? 'archived' : 'active',
      organizationName: `Org ${i % 9}`, createdBy: adminId, updatedBy: adminId, createdAt: new Date(now - (400 - i) * day), updatedAt: now,
    });
    const platforms = ['instagram'];
    if (rand() < SCALE.ytShare) platforms.push('youtube');
    for (const platform of platforms) {
      const accountId = oid();
      accounts.push({
        _id: accountId, creatorId, platform, platformAccountId: `${platform === 'instagram' ? '44' : 'UC'}${100000 + i}`,
        handle: `${platform}_${i}`, canonicalProfileUrl: `https://www.${platform}.com/h${i}`,
        normalizedAccountKey: `${platform}:id:${100000 + i}:active`, status: 'active', deletionStatus: null,
        identityStatus: 'verified', syncStatus: 'synced', lastSyncedAt: now, onboardingStage: 'active', initialCollectionMode: 'latest_five',
        priority: pick(['low', 'normal', 'high']), verification: { publicAccessibility: 'public', displayName: `Creator ${i}`, followerCount: 1000 + i },
        createdBy: adminId, updatedBy: adminId, createdAt: new Date(now - (399 - i) * day), updatedAt: now,
      });
      policies.push({
        _id: oid(), accountId, creatorId, platform, enabled: platform === 'instagram', paused: false,
        profileIntervalMs: day, contentIntervalMs: day, cooldownMs: 3600000, maxContentItems: 50, lastSucceededAt: now,
        lastAttemptedAt: now, nextEligibleAt: new Date(now.getTime() + rand() * day), consecutiveFailures: 0,
        preferenceSource: 'default', createdAt: now, updatedAt: now,
      });
    }
  }
  await model('UgcCreator').collection.insertMany(creators);
  await model('UgcCreatorAccount').collection.insertMany(accounts);
  await model('UgcSyncPolicy').collection.insertMany(policies);

  const byPlatform = {
    instagram: accounts.filter((a) => a.platform === 'instagram' && creators.find((c) => String(c._id) === String(a.creatorId)).status === 'active'),
    youtube: accounts.filter((a) => a.platform === 'youtube' && creators.find((c) => String(c._id) === String(a.creatorId)).status === 'active'),
  };

  // Account snapshots: 30 daily observations per account.
  const accountSnapshots = [];
  for (const account of accounts) {
    for (let k = 0; k < 30; k += 1) {
      accountSnapshots.push({
        _id: oid(), schemaVersion: 1, accountId: account._id, creatorId: account.creatorId, platform: account.platform,
        platformAccountId: account.platformAccountId, provider: account.platform, observedAt: new Date(now - k * day - 1000),
        sourceExecutionId: oid(), followerCount: metric(50000 - k * 40), followingCount: metric(300), subscriberCount: account.platform === 'youtube' ? metric(80000 - k * 60) : unsupported,
        contentCount: metric(100 + k), totalViews: account.platform === 'youtube' ? metric(9000000 - k * 9000) : unsupported,
        displayName: metric(account.handle), handle: metric(account.handle), biography: metric('bio'), description: unsupported,
        accountVisibility: missing, badgeVerified: missing, createdAt: now, updatedAt: now,
      });
    }
  }
  await model('UgcAccountMetricSnapshot').collection.insertMany(accountSnapshots);

  const ids = { content: { instagram: [], youtube: [] } };
  // Each account has one latest provider execution whose stored result lists its newest posts (what thumbnails are read from).
  const latestExecution = new Map(accounts.map((account) => [String(account._id), oid()]));
  const recentPosts = new Map();
  async function makeContent(platform, total) {
    const list = byPlatform[platform];
    for (let start = 0; start < total; start += 2500) {
      const content = [];
      const associations = [];
      const snapshots = [];
      const classifications = [];
      for (let i = start; i < Math.min(total, start + 2500); i += 1) {
        const id = oid();
        const account = list[i % list.length];
        const publishedAt = new Date(now - (i * (700 * day / total)) - rand() * day);
        const platformContentId = `${platform}-${i}`;
        const executionId = latestExecution.get(String(account._id));
        const recent = recentPosts.get(String(account._id)) || [];
        if (recent.length < 30) {
          recent.push({ platformContentId: metric(platformContentId), thumbnailUrl: metric(`https://scontent.cdninstagram.com/v/t51/${i}.jpg`),
            ownerHandle: metric(account.handle), caption: metric(text(300)), description: metric(text(600)), hashtags: [pick(TOPICS), pick(TOPICS)] });
          recentPosts.set(String(account._id), recent);
        }
        content.push({
          _id: id, schemaVersion: 1, platform, platformContentId, ownerPlatformAccountId: account.platformAccountId,
          contentType: platform === 'instagram' ? pick(['reel', 'image', 'carousel']) : pick(['video', 'short']),
          contentTypeAvailability: 'present', shortsClassification: unsupported, officialCategory: platform === 'youtube' ? pick(['Education', 'Entertainment', 'People & Blogs']) : null,
          title: platform === 'youtube' ? metric(`Video ${i} ${text(40)}`) : unsupported,
          caption: metric(platform === 'instagram' ? text(180 + Math.floor(rand() * 520)) : text(60)),
          description: platform === 'youtube' ? metric(text(1200 + Math.floor(rand() * 2600))) : unsupported,
          nativeMetadata: platform === 'youtube'
            ? { tags: Array.from({ length: 12 }, () => pick(TOPICS)), categoryId: '27', defaultLanguage: 'en', licensedContent: false }
            : { hashtags: Array.from({ length: 8 }, () => pick(TOPICS)), mentions: [], locationName: null },
          permalink: metric(platform === 'instagram' ? `https://www.instagram.com/p/Cx${i}Qw3rty12/` : `https://www.youtube.com/watch?v=v${i}abcdefgh`),
          publishedAt, publishedAtAvailability: 'present', durationSeconds: metric(15 + (i % 600)), firstDiscoveredAt: publishedAt, lastObservedAt: now,
          provider: platform, firstSourceExecutionId: executionId, lastSourceExecutionId: executionId, fieldAvailability: {}, createdAt: publishedAt, updatedAt: now,
        });
        associations.push({
          _id: oid(), accountId: account._id, creatorId: account.creatorId, contentId: id, platform, trackedPlatformAccountId: account.platformAccountId,
          relationship: 'owned', collaboratorOwned: false, relationshipEvidence: 'owner_id_matches_tracked_account', publishedAt,
          firstObservedAt: publishedAt, lastObservedAt: now, firstSourceExecutionId: executionId, lastSourceExecutionId: executionId, createdAt: publishedAt, updatedAt: now,
        });
        const observations = platform === 'instagram' ? 4 : 2;
        for (let k = 0; k < observations; k += 1) {
          snapshots.push({
            _id: oid(), schemaVersion: 1, contentId: id, accountId: account._id, creatorId: account.creatorId, observedAt: new Date(now - k * 3 * day - 1000),
            sourceExecutionId: oid(), likeCount: metric(Math.floor(rand() * 5000)), commentCount: metric(Math.floor(rand() * 200)),
            viewCount: metric(Math.floor(rand() * 90000)), playCount: platform === 'instagram' ? metric(Math.floor(rand() * 90000)) : unsupported,
            saveCount: unsupported, shareCount: unsupported, repostCount: unsupported, createdAt: now, updatedAt: now,
          });
        }
        if (platform === 'instagram' || rand() < 0.7) {
          const genre = pick(GENRES);
          classifications.push({
            _id: oid(), contentId: id, platform, platformContentId, version: 1, active: true, locked: false, primaryGenre: genre,
            secondaryGenres: [pick(GENRES)], presentationStyle: 'talking_head', promotionalIntent: 'none', sponsorshipIndicators: [],
            evidenceMode: pick(['text', 'multimodal']), modelId: 'mock', provider: 'mock', modelCalled: false, taxonomyVersion: '1', promptVersion: '1',
            evidenceFingerprint: `f${i}`, classifiedAt: publishedAt, modelConfidence: 0.8, confidenceIndicator: 'high', topics: [pick(TOPICS)], language: 'en',
            languages: ['en'], contentTitle: `T${i}`, detailedGenre: genre, contentSummary: text(300), contentIntent: 'educate',
            explanation: text(480), keyTakeaways: [text(90), text(90), text(90)], keywords: Array.from({ length: 8 }, () => pick(TOPICS)),
            evidenceTypes: ['caption', 'thumbnail'], missingEvidence: [], evidenceCoverage: { caption: true, thumbnail: true, audio: false },
            provenance: { source: 'stored_evidence', fingerprint: `f${i}`, collectedAt: publishedAt },
            modelOutput: { primary_genre: genre, secondary_genres: [pick(GENRES)], confidence: 0.82, rationale: text(520), summary: text(260), topics: [pick(TOPICS), pick(TOPICS)], evidence_used: ['caption', 'thumbnail'] },
            status: rand() < 0.9 ? 'classified' : 'review_required', reviewStatus: rand() < 0.8 ? 'unreviewed' : 'approved', reviewRequired: false,
            createdAt: publishedAt, updatedAt: now,
          });
        }
        if (i < 50) ids.content[platform].push(String(id));
      }
      await model('UgcContent').collection.insertMany(content);
      await model('UgcContentAssociation').collection.insertMany(associations);
      await model('UgcContentMetricSnapshot').collection.insertMany(snapshots);
      if (classifications.length) await model('UgcContentClassification').collection.insertMany(classifications);
    }
  }
  await makeContent('instagram', SCALE.igPosts);
  await makeContent('youtube', SCALE.ytPosts);

  // Operational history: synchronizations, executions, classification attempts.
  const synchronizations = [];
  const executions = [];
  for (let i = 0; i < accounts.length * 14; i += 1) {
    const account = accounts[i % accounts.length];
    const createdAt = new Date(now - Math.floor(i / accounts.length) * day - rand() * 3600000);
    synchronizations.push({
      _id: oid(), accountId: account._id, creatorId: account.creatorId, platform: account.platform, intent: i % 5 === 0 ? 'manual' : 'scheduled',
      scope: pick(['profile', 'content', 'full']), status: rand() < 0.9 ? 'completed' : 'failed', executionIds: [], ingestionIds: [], discoveredContentIds: [],
      refreshedContentIds: [], startedAt: createdAt, completedAt: new Date(createdAt.getTime() + 60000), createdAt, updatedAt: createdAt,
    });
    executions.push({
      _id: oid(), creatorId: account.creatorId, accountId: account._id, platform: account.platform, provider: account.platform === 'instagram' ? 'apify' : 'youtube',
      operation: account.platform === 'instagram' ? 'instagram_content' : 'youtube_uploads', idempotencyKey: `bench-${i}`, status: rand() < 0.95 ? 'succeeded' : 'failed',
      attemptCount: 1, pollCount: 1, estimatedUsd: 0.02, reservedUsd: 0.02, actualUsd: 0.02, chargeState: 'known', budgetStatus: 'settled',
      request: { resultsLimit: 50 }, result: {}, createdBy: adminId, updatedBy: adminId, createdAt, updatedAt: createdAt, completedAt: createdAt,
    });
  }
  for (const account of accounts) {
    executions.push({
      _id: latestExecution.get(String(account._id)), creatorId: account.creatorId, accountId: account._id, platform: account.platform,
      provider: account.platform === 'instagram' ? 'apify' : 'youtube', operation: account.platform === 'instagram' ? 'instagram_content' : 'youtube_uploads',
      idempotencyKey: `bench-latest-${account._id}`, status: 'succeeded', attemptCount: 1, pollCount: 1, estimatedUsd: 0.02, reservedUsd: 0.02, actualUsd: 0.02,
      chargeState: 'known', budgetStatus: 'settled', request: { resultsLimit: 30 }, result: { content: recentPosts.get(String(account._id)) || [] },
      createdBy: adminId, updatedBy: adminId, createdAt: now, updatedAt: now, completedAt: now,
    });
  }
  await model('UgcSynchronization').collection.insertMany(synchronizations);
  await model('UgcProviderExecution').collection.insertMany(executions);

  const ytContent = await model('UgcContent').collection.find({ platform: 'youtube' }, { projection: { _id: 1, platformContentId: 1 } }).limit(4000).toArray();
  await model('UgcClassificationAttempt').collection.insertMany(ytContent.map((row, i) => ({
    _id: oid(), idempotencyKey: `attempt-${i}`, contentId: row._id, platform: 'youtube', platformContentId: row.platformContentId, evidenceFingerprint: `f${i}`,
    taxonomyVersion: '1', promptVersion: '1', modelId: 'mock', status: pick(['classified', 'classified', 'pending', 'failed', 'review_required']),
    attemptCount: 1, maxAttempts: 1, ambiguous: false, provider: 'mock', queueSource: 'automatic', queueAttempts: 0, createdAt: new Date(now - i * 60000), updatedAt: now,
  })));

  const sample = {
    creatorId: String(creators.find((c) => c.status === 'active')._id),
    igAccountId: String(byPlatform.instagram[0]._id),
    ytAccountId: String(byPlatform.youtube[0]._id),
    igContentId: ids.content.instagram[0],
    ytContentId: ids.content.youtube[0],
    adminId,
  };
  const creatorAccounts = accounts.filter((a) => String(a.creatorId) === sample.creatorId);
  sample.creatorHasYouTube = creatorAccounts.some((a) => a.platform === 'youtube');
  return { sample, counts: {
    creators: creators.length, accounts: accounts.length, content: SCALE.igPosts + SCALE.ytPosts,
    contentSnapshots: SCALE.igPosts * 4 + SCALE.ytPosts * 2, accountSnapshots: accountSnapshots.length,
    synchronizations: synchronizations.length, executions: executions.length, attempts: ytContent.length,
  } };
}

function buildScenarios(sample) {
  const A = '/api/admin/ugc';
  const an = `${A}/analytics`;
  const ops = `${A}/operations`;
  const cr = sample.creatorId;
  const q = (params) => '?' + new URLSearchParams(params).toString();
  return [
    // Workspace shell (every page)
    ['shell: status', `${A}/status`],
    ['shell: operator grants', `${A}/operator-grants/me`],
    // Overview page
    ['overview: summary', `${an}/overview`],
    ['overview: youtube summary', `${an}/overview${q({ scope: 'youtube' })}`],
    ['overview: creator directory (10)', `${an}/creators${q({ pageSize: 10, page: 1 })}`],
    ['overview: recent content', `${an}/content${q({ sort: 'publishedAt', page: 1, pageSize: 5 })}`],
    ['overview: top instagram content', `${an}/content${q({ platform: 'instagram', sort: 'likes', page: 1, pageSize: 5 })}`],
    ['overview: top youtube content', `${an}/content${q({ platform: 'youtube', sort: 'likes', page: 1, pageSize: 5 })}`],
    // Influencers workspace (loads whole directory)
    ['influencers: creators list (100)', `${A}/creators${q({ status: 'active', directory: 'true', limit: 100, page: 1 })}`],
    ['influencers: onboarding list (100)', `${A}/influencers${q({ status: 'active', limit: 100, page: 1 })}`],
    ['influencers: analytics directory (100)', `${an}/creators${q({ pageSize: 100, page: 1 })}`],
    ['influencers: operations overview', `${ops}/overview`],
    ['influencers: operations history', `${ops}/history`],
    ['influencers: automation overview', `${ops}/automation-overview`],
    ['influencers: genre workspace', `${an}/genres`],
    // Creator page
    ['creator: analytics', `${an}/creators/${cr}`],
    ['creator: genre portfolio', `${an}/creators/${cr}/genre-portfolio`],
    ['creator: performance', `${A}/creators/${cr}/analytics`],
    ['creator: accounts', `${A}/creators/${cr}/accounts`],
    ['creator: operations overview', `${ops}/overview${q({ creatorId: cr })}`],
    ['creator: operations history', `${ops}/history${q({ creatorId: cr })}`],
    // Account page
    ['account: instagram analytics', `${an}/accounts/${sample.igAccountId}`],
    ['account: youtube analytics', `${an}/accounts/${sample.ytAccountId}`],
    ['account: instagram content', `${an}/accounts/${sample.igAccountId}/content${q({ page: 1, pageSize: 10 })}`],
    ['account: youtube content', `${an}/accounts/${sample.ytAccountId}/content${q({ page: 1, pageSize: 10 })}`],
    ['account: changes', `${A}/accounts/${sample.igAccountId}/changes${q({ comparison: 'previous_latest', timezone: 'Asia/Kolkata' })}`],
    ['account: history', `${A}/accounts/${sample.igAccountId}/history`],
    ['account: content performance', `${A}/accounts/${sample.igAccountId}/content`],
    // Content page
    ['content: instagram detail', `${an}/content/${sample.igContentId}`],
    ['content: youtube detail', `${an}/content/${sample.ytContentId}`],
    ['content: performance', `${A}/content/${sample.igContentId}/performance${q({ timezone: 'Asia/Kolkata' })}`],
    // Content library studio
    ['studio: all platforms', `${an}/content/studio${q({ page: 1, pageSize: 24, timezone: 'Asia/Kolkata' })}`],
    ['studio: instagram', `${an}/content/studio${q({ platform: 'instagram', page: 1, pageSize: 24 })}`],
    ['studio: youtube', `${an}/content/studio${q({ platform: 'youtube', page: 1, pageSize: 24 })}`],
    ['studio: search text', `${an}/content/studio${q({ q: 'workout', page: 1, pageSize: 24 })}`],
    ['studio: genre filter', `${an}/content/studio${q({ primaryGenre: 'travel', page: 1, pageSize: 24 })}`],
    ['studio: creator filter', `${an}/content/studio${q({ creatorId: cr, page: 1, pageSize: 24 })}`],
    ['studio: creator picker', `${A}/creators${q({ status: 'active', q: '', page: 1, limit: 100 })}`],
    // Instagram / YouTube intelligence
    ['instagram: accounts picker', `${an}/instagram/accounts${q({ q: '', page: 1 })}`],
    ['instagram: analytics (30d)', `${an}/instagram${q({ range: '30d', ownership: 'associated', page: 1, pageSize: 10, sort: 'likes', timezone: 'Asia/Kolkata' })}`],
    ['youtube: creators (10)', `${an}/creators${q({ platform: 'youtube', page: 1, pageSize: 10 })}`],
    // Genre intelligence
    ['genre: workspace', `${an}/genres`],
    ['genre: queue', `${an}/genres/queue`],
    ['genre: discovery', `${an}/discovery`],
    // Comparison
    ['comparison: two accounts', `${an}/comparisons${q({ subjects: `account:${sample.igAccountId},account:${sample.ytAccountId}` })}`],
    ['comparison: history', `${an}/comparisons/history`],
    // Operations pages
    ['ops: providers', `${ops}/providers`],
    ['ops: classification status', `${ops}/classification-status`],
    ['ops: classification inventory', `${ops}/classification-inventory`],
    ['ops: automation settings', `${ops}/automation-settings`],
    ['ops: financial summary', `${ops}/financial-summary`],
    ['ops: multimedia expenditure', `${ops}/multimedia-expenditure`],
    ['ops: multimedia authorization', `${ops}/multimedia-authorization`],
    ['ops: historical upgrade', `${ops}/historical-multimedia-upgrade`],
    // Compliance / lifecycle
    ['compliance: summary', `${A}/compliance`],
    ['compliance: retention impact', `${A}/compliance/retention-impact`],
    ['compliance: deletion requests', `${A}/deletion-requests`],
    ['lifecycle: dashboard', `${A}/account-lifecycle/dashboard`],
    ['lifecycle: accounts', `${A}/account-lifecycle/accounts`],
    ['lifecycle: deletions', `${A}/account-lifecycle/deletions`],
    ['lifecycle: pending', `${A}/account-lifecycle/pending`],
  ];
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}
const round = (n) => (n == null ? null : Math.round(n * 10) / 10);

function mergeIntervals(intervals) {
  const sorted = intervals.filter((i) => i.end >= i.start).sort((a, b) => a.start - b.start);
  let total = 0;
  let current = null;
  for (const interval of sorted) {
    if (!current || interval.start > current.end) {
      if (current) total += current.end - current.start;
      current = { ...interval };
    } else if (interval.end > current.end) {
      current.end = interval.end;
    }
  }
  if (current) total += current.end - current.start;
  return total;
}

function summarizeExplain(result) {
  const out = { executionTimeMillis: null, docsExamined: 0, keysExamined: 0, returned: null, stages: new Set(), indexes: new Set(), collscan: false, lookups: [] };
  const plan = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.stage) out.stages.add(node.stage);
    if (node.stage === 'COLLSCAN') out.collscan = true;
    if (node.indexName) out.indexes.add(node.indexName);
    for (const key of ['inputStage', 'queryPlan', 'winningPlan']) plan(node[key]);
    if (Array.isArray(node.inputStages)) node.inputStages.forEach(plan);
  };
  const stats = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.executionStats) {
      out.executionTimeMillis = Math.max(out.executionTimeMillis || 0, node.executionStats.executionTimeMillis || 0);
      out.docsExamined += node.executionStats.totalDocsExamined || 0;
      out.keysExamined += node.executionStats.totalKeysExamined || 0;
      if (out.returned == null) out.returned = node.executionStats.nReturned;
    }
    if (node.queryPlanner) plan(node.queryPlanner.winningPlan);
  };
  if (result.stages) {
    for (const stage of result.stages) {
      if (stage.$cursor) stats(stage.$cursor);
      const lookup = stage.$lookup;
      if (lookup) {
        out.lookups.push({
          from: lookup.from, docsExamined: stage.totalDocsExamined, keysExamined: stage.totalKeysExamined,
          collectionScans: stage.collectionScans, indexesUsed: stage.indexesUsed,
        });
        out.docsExamined += stage.totalDocsExamined || 0;
        out.keysExamined += stage.totalKeysExamined || 0;
        if ((stage.collectionScans || 0) > 0) out.collscan = true;
      }
    }
    if (!out.stages.size && result.stages[0] && result.stages[0].$cursor) stats(result.stages[0].$cursor);
  }
  stats(result);
  return {
    executionTimeMillis: out.executionTimeMillis,
    docsExamined: out.docsExamined,
    keysExamined: out.keysExamined,
    returned: out.returned,
    stages: [...out.stages],
    indexes: [...out.indexes],
    collscan: out.collscan,
    lookups: out.lookups,
  };
}

async function main() {
  const started = Date.now();
  const mongod = await MongoMemoryServer.create();
  let proxy = null;
  let uri = mongod.getUri();
  if (LATENCY_MS > 0) {
    proxy = await startLatencyProxy(Number(new URL(uri).port), LATENCY_MS);
    uri = `mongodb://127.0.0.1:${proxy.port}/?directConnection=true`;
  }
  await mongoose.connect(uri, { dbName: 'ugc_perf', monitorCommands: true, maxPoolSize: 10 });
  const client = mongoose.connection.getClient();

  const IGNORED = new Set(['hello', 'isMaster', 'ismaster', 'ping', 'saslStart', 'saslContinue', 'endSessions', 'buildInfo', 'getMore']);
  let collector = null;
  const pending = new Map();
  client.on('commandStarted', (event) => {
    if (!collector || IGNORED.has(event.commandName)) return;
    const body = event.command;
    const collection = body[event.commandName];
    pending.set(event.requestId, { name: event.commandName, collection: typeof collection === 'string' ? collection : null, start: performance.now(), body });
  });
  const finish = (event, failed) => {
    const entry = pending.get(event.requestId);
    if (!entry) return;
    pending.delete(event.requestId);
    if (collector) collector.push({ ...entry, end: performance.now(), duration: event.duration, failed });
  };
  client.on('commandSucceeded', (event) => finish(event, false));
  client.on('commandFailed', (event) => finish(event, true));

  process.stdout.write(`Seeding ${scaleName} library${LATENCY_MS ? ` (database latency ${LATENCY_MS * 2} ms round trip)` : ''}... `);
  const seeded = await seedLibrary();
  const modelFiles = fs.readdirSync(path.join(root, 'models')).filter((f) => /^Ugc.*\.js$/.test(f));
  for (const file of modelFiles) await model(file).init();
  if (CANDIDATE_INDEXES) {
    const { planIndexes, applyIndexes } = require(path.join(root, 'scripts', 'ugcPerformanceIndexes'));
    const { created } = await applyIndexes(mongoose.connection.db, await planIndexes(mongoose.connection.db));
    process.stdout.write(`(candidate indexes: ${created.join(', ')}) `);
  }
  console.log(`done in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  console.log('Library:', JSON.stringify(seeded.counts));

  const token = jwt.sign({ adminId: String(seeded.sample.adminId) }, process.env.ADMIN_JWT_SECRET);
  admins.set(String(seeded.sample.adminId), { _id: seeded.sample.adminId, isSuperAdmin: true, sectionAccess: ['ugc'] });
  // Informational finance pages need a recorded grant, which the routes read from the operator-grants collection.
  await model('UgcOperatorGrant').collection.insertOne({
    _id: oid(), adminId: seeded.sample.adminId, permissions: ['view_financials'], issuedBy: seeded.sample.adminId, audit: [], createdAt: new Date(), updatedAt: new Date(),
  });

  const app = express();
  app.use(express.json());
  app.use('/api/admin/ugc', require(path.join(root, 'routes', 'ugcAdminRoutes')));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const agent = new http.Agent({ keepAlive: true, maxSockets: 4 });

  function get(urlPath) {
    return new Promise((resolve, reject) => {
      const begin = performance.now();
      const req = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'GET', agent, headers: { Authorization: `Bearer ${token}` } }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          resolve({ status: res.statusCode, bytes: buffer.length, ms: performance.now() - begin, text: buffer.toString('utf8', 0, 600) });
        });
      });
      req.on('error', reject);
      req.end();
    });
  }

  const scenarios = buildScenarios(seeded.sample)
    .filter(([name]) => !ONLY || ONLY.some((term) => name.toLowerCase().includes(term)));
  const results = [];
  const nameWidth = Math.max(...scenarios.map(([name]) => name.length)) + 2;
  console.log(`\n${'request'.padEnd(nameWidth)}${'status'.padStart(7)}${'cold'.padStart(9)}${'median'.padStart(9)}${'p95'.padStart(9)}${'kB'.padStart(9)}${'cmds'.padStart(6)}${'db ms'.padStart(9)}${'app ms'.padStart(9)}`);

  for (const [name, urlPath] of scenarios) {
    const timings = [];
    let first = null;
    let last = null;
    let cmds = [];
    let status = 0;
    let bytes = 0;
    let sample = '';
    for (let run = 0; run <= RUNS; run += 1) {
      collector = [];
      const response = await get(urlPath);
      const commands = collector;
      collector = null;
      if (run === 0) {
        first = response.ms;
      } else {
        timings.push(response.ms);
        last = { commands, ms: response.ms };
      }
      status = response.status;
      bytes = response.bytes;
      if (status >= 400) sample = response.text;
      cmds = commands;
    }
    const slowCommands = (last.commands || []).slice().sort((a, b) => b.duration - a.duration);
    const dbWall = mergeIntervals(last.commands.map((c) => ({ start: c.start, end: c.end })));
    const sorted = timings.slice().sort((a, b) => a - b);
    const record = {
      name, path: urlPath, status, coldMs: round(first), medianMs: round(percentile(sorted, 50)), p95Ms: round(percentile(sorted, 95)),
      minMs: round(sorted[0]), maxMs: round(sorted[sorted.length - 1]), kB: round(bytes / 1024), commands: cmds.length,
      dbMs: round(dbWall), appMs: round(Math.max(0, last.ms - dbWall)),
      byCollection: Object.entries(cmds.reduce((acc, c) => { const key = `${c.name}:${c.collection || '-'}`; acc[key] = (acc[key] || 0) + 1; return acc; }, {})).sort((a, b) => b[1] - a[1]).slice(0, 8),
      slowest: slowCommands.slice(0, 3).map((c) => ({ name: c.name, collection: c.collection, ms: round(c.duration) })),
      error: status >= 400 ? sample.slice(0, 200) : undefined,
    };
    if (EXPLAIN) {
      record.explain = [];
      for (const command of slowCommands.filter((c) => (c.name === 'find' || c.name === 'aggregate' || c.name === 'count' || c.name === 'distinct') && c.duration >= 20).slice(0, 3)) {
        try {
          const body = { ...command.body };
          for (const key of ['lsid', '$db', '$clusterTime', 'txnNumber', '$readPreference', 'readConcern', 'signature', 'apiVersion']) delete body[key];
          const explained = await mongoose.connection.db.command({ explain: body, verbosity: 'executionStats' });
          record.explain.push({ command: command.name, collection: command.collection, ms: round(command.duration), ...summarizeExplain(explained) });
        } catch (error) {
          record.explain.push({ command: command.name, collection: command.collection, error: String(error.message).slice(0, 160) });
        }
      }
    }
    results.push(record);
    const flag2 = status >= 400 ? ' !' : '';
    console.log(`${name.padEnd(nameWidth)}${String(status).padStart(7)}${String(record.coldMs).padStart(9)}${String(record.medianMs).padStart(9)}${String(record.p95Ms).padStart(9)}${String(record.kB).padStart(9)}${String(record.commands).padStart(6)}${String(record.dbMs).padStart(9)}${String(record.appMs).padStart(9)}${flag2}`);
  }

  const failures = results.filter((r) => r.status >= 400);
  const summary = {
    scale: scaleName, runs: RUNS, roundTripMs: LATENCY_MS * 2, counts: seeded.counts, generatedAt: new Date().toISOString(), node: process.version,
    totalMedianMs: round(results.reduce((sum, r) => sum + (r.medianMs || 0), 0)), outboundAttempts: outbound.length,
    heapUsedMB: round(process.memoryUsage().heapUsed / 1048576), rssMB: round(process.memoryUsage().rss / 1048576),
  };
  console.log(`\nrequests=${results.length} failed(4xx/5xx)=${failures.length} outboundAttempts=${outbound.length} sumOfMedians=${summary.totalMedianMs}ms rss=${summary.rssMB}MB`);
  for (const failure of failures) console.log(`  ! ${failure.name} -> ${failure.status} ${failure.error || ''}`);

  if (COMPARE) {
    const before = JSON.parse(fs.readFileSync(COMPARE, 'utf8'));
    const prior = new Map(before.results.map((r) => [r.name, r]));
    console.log('\nBefore -> after (median ms)');
    for (const r of results) {
      const b = prior.get(r.name);
      if (!b) continue;
      const delta = b.medianMs ? Math.round((1 - r.medianMs / b.medianMs) * 100) : 0;
      console.log(`${r.name.padEnd(nameWidth)}${String(b.medianMs).padStart(9)} -> ${String(r.medianMs).padStart(9)}  ${delta >= 0 ? '-' : '+'}${Math.abs(delta)}%   cmds ${b.commands} -> ${r.commands}   kB ${b.kB} -> ${r.kB}`);
    }
  }

  if (OUT) {
    fs.mkdirSync(path.dirname(path.resolve(OUT)), { recursive: true });
    fs.writeFileSync(OUT, JSON.stringify({ summary, results }, null, 2));
    console.log(`\nWrote ${OUT}`);
  }

  agent.destroy();
  await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  if (proxy) proxy.close();
  await mongod.stop();
  if (outbound.length) {
    console.error('FAIL: outbound network attempts were made:', outbound);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
