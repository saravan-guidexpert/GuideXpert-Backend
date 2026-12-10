'use strict';

/**
 * A small, deliberately irregular UGC library for equivalence tests: an archived creator, a creator without accounts,
 * archived, deleting and restricted accounts, collaborations, undated and future posts, expired YouTube data, missing
 * and zero metrics, tied observation times, superseded and future classifications. Everything is derived from one
 * seed, so a failing comparison can be replayed exactly. Raw inserts keep the fixture independent of schema defaults.
 */

const mongoose = require('mongoose');
const { GENRES, CONTENT_INTENTS, EVIDENCE_MODES } = require('../../services/ugc/classification/taxonomy');

const DAY = 86400000;
const oid = () => new mongoose.Types.ObjectId();

function generator(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

const CREATORS = [
  ['Asha', 'active'], ['Bala', 'active'], ['Chitra', 'archived'], ['Dev', 'active'],
  ['Esha', 'active'], ['Farah', 'active'], ['Gopal', 'active'],
];

// [creator, platform, overrides]
const ACCOUNTS = [
  ['Asha', 'instagram', { platformAccountId: 'ig-asha', policy: { enabled: true, paused: false } }],
  ['Asha', 'youtube', { platformAccountId: 'UC-asha' }],
  ['Asha', 'instagram', { identityStatus: 'pending_verification', platformAccountId: '', policy: { enabled: false, paused: true } }],
  ['Bala', 'instagram', { platformAccountId: 'ig-bala' }],
  ['Bala', 'youtube', { identityStatus: 'pending_verification', platformAccountId: 'UC-bala' }],
  ['Bala', 'instagram', { status: 'archived', platformAccountId: 'ig-bala-old', policy: { enabled: true } }],
  ['Chitra', 'instagram', { platformAccountId: 'ig-chitra', policy: { enabled: true } }],
  ['Chitra', 'youtube', { platformAccountId: 'UC-chitra' }],
  ['Dev', 'instagram', { platformAccountId: 'ig-dev', deletionStatus: 'processing', policy: { enabled: true } }],
  ['Dev', 'youtube', { platformAccountId: 'UC-dev', deletionStatus: 'requested' }],
  ['Farah', 'instagram', { platformAccountId: 'ig-farah', restricted: true, policy: { enabled: true } }],
  ['Farah', 'youtube', { platformAccountId: 'UC-farah' }],
  ['Farah', 'instagram', { platformAccountId: 'ig-farah-2', policy: { enabled: true, paused: true } }],
  ['Gopal', 'youtube', { platformAccountId: 'UC-gopal', stale: true }],
  ['Gopal', 'instagram', { platformAccountId: null }],
];

const TITLES = ['JEE rank strategy', 'Campus tour IIT Madras', 'Coding interview tips', 'NEET biology revision',
  'Hostel life vlog', 'Placement season story', 'AI tools for students', 'Comedy sketch: exam day'];
const TOPICS = ['jee', 'neet', 'placements', 'campus', 'ai', 'comedy', 'coding', 'scholarships'];
const CATEGORIES = ['Education', 'Comedy', 'Science & Technology', 'People & Blogs', ''];

async function seedIrregularLibrary(db, { now = new Date('2026-12-07T09:00:00Z'), seed = 7, posts = 180 } = {}) {
  const random = generator(seed);
  const pick = (list) => list[Math.floor(random() * list.length)];
  const chance = (probability) => random() < probability;
  const ago = (days) => new Date(now.getTime() - days * DAY);
  const metric = (max) => {
    const roll = random();
    if (roll < 0.12) return { value: null, availability: 'missing' };
    if (roll < 0.2) return { value: 0, availability: 'zero' };
    return { value: Math.floor(random() * max), availability: 'present' };
  };
  const genreIds = GENRES.map((genre) => genre.id);

  const creators = CREATORS.map(([displayName, status]) => ({
    _id: oid(), displayName, status, organizationName: '', notes: '', createdAt: ago(90), updatedAt: ago(90),
  }));
  const creatorByName = new Map(creators.map((row) => [row.displayName, row]));

  const accounts = ACCOUNTS.map(([name, platform, options], index) => {
    const _id = oid();
    return {
      _id,
      creatorId: creatorByName.get(name)._id,
      platform,
      status: options.status || 'active',
      deletionStatus: options.deletionStatus || null,
      identityStatus: options.identityStatus || 'verified',
      platformAccountId: options.platformAccountId === undefined ? `${platform}-${index}` : options.platformAccountId,
      handle: platform === 'instagram' || chance(0.5) ? `${name.toLowerCase()}_${index}` : undefined,
      normalizedAccountKey: String(_id),
      canonicalProfileUrl: `https://example.test/${platform}/${index}`,
      verification: { publicAccessibility: options.restricted ? 'restricted' : pick(['public', 'unknown']) },
      createdAt: ago(80),
      updatedAt: ago(10),
      fixture: { stale: Boolean(options.stale), policy: options.policy || null },
    };
  });

  const policies = accounts.filter((row) => row.fixture.policy).map((row) => ({
    _id: oid(), accountId: row._id, platform: 'instagram', enabled: Boolean(row.fixture.policy.enabled),
    paused: Boolean(row.fixture.policy.paused), nextEligibleAt: now, createdAt: ago(30), updatedAt: ago(1),
  }));

  const accountSnapshots = [];
  for (const account of accounts) {
    const count = 2 + Math.floor(random() * 4);
    for (let index = 0; index < count; index += 1) {
      const observedAt = account.platform === 'youtube' && chance(0.35) ? ago(31 + random() * 20) : ago(random() * 25);
      accountSnapshots.push({
        _id: oid(),
        accountId: account._id,
        creatorId: account.creatorId,
        platform: account.platform,
        observedAt,
        sourceExecutionId: oid(),
        followerCount: account.platform === 'instagram' ? metric(90000) : { value: null, availability: 'missing' },
        subscriberCount: account.platform === 'youtube' ? metric(250000) : { value: null, availability: 'missing' },
        followingCount: metric(900),
        contentCount: metric(600),
        totalViews: account.platform === 'youtube' ? metric(9000000) : { value: null, availability: 'missing' },
        displayName: { value: `${account.handle || 'channel'} name`, availability: 'present' },
        handle: account.handle ? { value: account.handle, availability: 'present' } : { value: null, availability: 'missing' },
        biography: { value: 'Bio', availability: chance(0.5) ? 'present' : 'missing' },
        description: { value: null, availability: 'missing' },
        createdAt: observedAt,
      });
    }
  }

  const content = [];
  const associations = [];
  const snapshots = [];
  const classifications = [];
  const attempts = [];
  for (let index = 0; index < posts; index += 1) {
    const account = pick(accounts);
    const youtube = account.platform === 'youtube';
    const roll = random();
    const publishedAt = roll < 0.06 ? null : roll < 0.1 ? new Date(now.getTime() + (2 + random() * 3) * DAY) : ago(random() * 70);
    const stale = account.fixture.stale || (youtube && chance(0.25));
    const _id = oid();
    const hasType = chance(0.9);
    const row = {
      _id,
      platform: account.platform,
      platformContentId: `${account.platform}-${seed}-${index}`,
      ownerPlatformAccountId: account.platformAccountId || null,
      contentType: hasType ? (youtube ? pick(['video', 'video', 'reel']) : pick(['reel', 'image', 'carousel', 'video'])) : null,
      contentTypeAvailability: hasType ? 'present' : 'missing',
      title: youtube && chance(0.9) ? { value: pick(TITLES), availability: 'present' } : { value: null, availability: 'missing' },
      caption: youtube ? { value: null, availability: 'missing' } : { value: `${pick(TITLES)} #${pick(TOPICS)}`, availability: 'present' },
      description: { value: null, availability: 'missing' },
      permalink: { value: `https://example.test/p/${index}`, availability: 'present' },
      durationSeconds: youtube ? { value: 30 + Math.floor(random() * 900), availability: 'present' } : { value: null, availability: 'missing' },
      publishedAt,
      lastObservedAt: stale ? ago(32 + random() * 30) : ago(random() * 20),
      collectionSource: !youtube && chance(0.2) ? 'historical_backfill' : null,
      deletionLockRef: null,
    };
    if (chance(0.97)) row.createdAt = publishedAt && publishedAt < now ? new Date(publishedAt.getTime() + random() * 3 * DAY) : ago(random() * 60);
    if (youtube && chance(0.75)) {
      row.officialCategory = {
        label: pick(CATEGORIES),
        source: chance(0.9) ? 'youtube' : 'manual',
        retrievedAt: chance(0.8) ? ago(random() * 20) : ago(35),
      };
    }
    if (youtube && chance(0.6)) {
      row.nativeMetadata = { tags: [pick(TOPICS), pick(TOPICS)], topics: [pick(TOPICS)], retrievedAt: chance(0.8) ? ago(random() * 20) : ago(40) };
    }
    content.push(row);

    const owned = chance(0.95);
    associations.push(association(account, row, owned ? 'owned' : pick(['collaborator', 'appeared'])));
    if (chance(0.15)) {
      const others = accounts.filter((other) => other.platform === account.platform && other._id !== account._id);
      if (others.length) associations.push(association(pick(others), row, pick(['collaborator', 'appeared'])));
    }

    const observationCount = youtube ? pick([0, 1, 2, 2, 3]) : pick([0, 1, 2, 3, 4, 4]);
    let previous = null;
    for (let step = 0; step < observationCount; step += 1) {
      let observedAt = chance(0.03) ? new Date(now.getTime() + DAY) : ago(random() * 45);
      if (previous && chance(0.1)) observedAt = previous;
      previous = observedAt;
      snapshots.push({
        _id: oid(), contentId: _id, accountId: account._id, creatorId: account.creatorId, observedAt, sourceExecutionId: oid(),
        likeCount: metric(5000), commentCount: metric(400), viewCount: metric(200000), playCount: metric(200000),
        saveCount: metric(300), shareCount: metric(300), repostCount: metric(50), createdAt: observedAt,
      });
    }

    if (chance(youtube ? 0.55 : 0.75)) {
      const status = pick(['classified', 'classified', 'classified', 'insufficient_evidence', 'review_required']);
      classifications.push(classification(row, index, status, true));
      if (chance(0.2)) classifications.push(classification(row, index, 'classified', false));
    }
    if (chance(0.3)) {
      attempts.push({
        _id: oid(), contentId: _id, platform: row.platform, idempotencyKey: `attempt-${seed}-${index}`,
        status: pick(['pending', 'awaiting_evidence', 'processing', 'failed', 'provider_failed', 'succeeded', 'budget_blocked']),
        queueSource: pick(['new_post', 'historical']), reviewRequired: false, createdAt: ago(random() * 30), updatedAt: ago(1),
      });
    }
  }

  function association(account, row, relationship) {
    return {
      _id: oid(),
      accountId: account._id,
      creatorId: account.creatorId,
      contentId: row._id,
      platform: account.platform,
      trackedPlatformAccountId: account.platformAccountId || 'unknown',
      relationship,
      collaboratorOwned: relationship !== 'owned',
      relationshipEvidence: relationship === 'owned' ? null : pick(['tagged', 'coauthor']),
      publishedAt: row.publishedAt,
      firstObservedAt: ago(20),
      lastObservedAt: ago(1),
      firstSourceExecutionId: oid(),
      lastSourceExecutionId: oid(),
      createdAt: ago(20),
      updatedAt: ago(1),
    };
  }

  function classification(row, index, status, active) {
    const primaryGenre = status === 'insufficient_evidence' ? 'unclassified' : pick([...genreIds, 'unclassified']);
    const languages = chance(0.4) ? [pick(['en', 'hi', 'ta']), pick(['en', 'te'])] : undefined;
    const document = {
      _id: oid(),
      contentId: row._id,
      platform: row.platform,
      active,
      status,
      reviewStatus: pick(['unreviewed', 'unreviewed', 'approved', 'corrected', 'rejected']),
      reviewRequired: status === 'review_required',
      primaryGenre,
      secondaryGenres: chance(0.5) ? [pick(genreIds)] : [],
      detailedGenre: pick(['exam_prep', 'campus_life', null]),
      subgenre: pick(['jee', 'neet', null]),
      topics: [pick(TOPICS), pick(TOPICS)],
      contentTitle: pick(TITLES),
      contentIntent: pick(CONTENT_INTENTS),
      evidenceMode: pick(EVIDENCE_MODES),
      classifiedAt: chance(0.05) ? new Date(now.getTime() + DAY) : ago(random() * 40),
      corrections: chance(0.2) ? [{ at: ago(random() * 10) }, { at: new Date(now.getTime() + 2 * DAY) }] : [],
      explanation: 'Fixture explanation '.repeat(20),
      evidenceFingerprint: `fp-${seed}-${index}-${active ? 'active' : 'old'}`,
      taxonomyVersion: 'v1',
      promptVersion: 'p1',
      modelId: 'fixture-model',
      version: active ? 2 : 1,
      createdAt: ago(30),
      updatedAt: ago(1),
    };
    if (chance(0.8)) document.language = pick(['en', 'hi', 'ta']);
    if (languages) document.languages = languages;
    return document;
  }

  const plainAccounts = accounts.map(({ fixture, ...rest }) => (rest.handle === undefined ? (({ handle, ...withoutHandle }) => withoutHandle)(rest) : rest));
  await db.collection('ugc_creators').insertMany(creators);
  await db.collection('ugc_creator_accounts').insertMany(plainAccounts);
  if (policies.length) await db.collection('ugc_sync_policies').insertMany(policies);
  await db.collection('ugc_account_metric_snapshots').insertMany(accountSnapshots);
  await db.collection('ugc_content').insertMany(content);
  await db.collection('ugc_content_associations').insertMany(associations);
  if (snapshots.length) await db.collection('ugc_content_metric_snapshots').insertMany(snapshots);
  if (classifications.length) await db.collection('ugc_content_classifications').insertMany(classifications);
  if (attempts.length) await db.collection('ugc_classification_attempts').insertMany(attempts);
  return { now, creators, accounts: plainAccounts, content, associations, snapshots, classifications, attempts };
}

module.exports = { seedIrregularLibrary, DAY };
