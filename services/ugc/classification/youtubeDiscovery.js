'use strict';

const Account = require('../../../models/UgcCreatorAccount');
const mongoose = require('mongoose');
const { readContentStudio, readStudioPages, readOfficialCategories, studioEngine } = require('../analytics/contentStudio');

// These compare creators or read AI classifications. Stored YouTube metadata cannot answer them.
const UNSUPPORTED_FILTERS = [
  'genre', 'status', 'evidenceLevel', 'language', 'contentIntent', 'detailedGenre',
  'dominantGenre', 'secondaryGenre', 'followerMin', 'followerMax', 'engagementMin', 'coverageMin',
  'freshnessHours', 'avgViewsMin', 'avgViewsMax', 'postsPerDayMin',
];
const TEXT_FILTERS = ['keyword', 'topic'];

const present = (field) => (field && field.availability === 'present' ? field.value : null);

function toDiscoveryItem(card, reasons, handles) {
  return {
    contentId: card.contentId,
    platform: 'youtube',
    format: card.format,
    permalink: card.permalink,
    reasons,
    youtube: {
      title: present(card.title),
      category: card.officialCategory?.source === 'youtube' ? card.officialCategory.label || null : null,
      tags: card.nativeMetadata?.tags || [],
      topics: card.nativeMetadata?.topics || [],
      thumbnail: card.thumbnail,
      likes: card.likes,
      comments: card.comments,
      views: card.views,
      durationSeconds: present(card.durationSeconds),
      publishedAt: card.publishedAt,
      observedAt: card.observedAt,
      creatorId: card.creator.id,
      creatorName: card.creator.displayName,
      handle: handles.get(card.account.id) || null,
    },
  };
}

const discoveryReasons = (filters) => ['officialCategory', ...TEXT_FILTERS, 'contentFormat']
  .filter((key) => String(filters[key] || '').trim())
  .map((kind) => ({ kind, value: filters[kind] }));
const discoveryTerms = (filters) => TEXT_FILTERS.map((key) => String(filters[key] || '').trim()).filter(Boolean);
const studioRequest = (filters, limit) => ({
  platform: 'youtube',
  ...(filters.creatorId ? { creatorId: filters.creatorId } : {}),
  publishedFrom: filters.publishedFrom,
  publishedTo: filters.publishedTo,
  officialCategory: filters.officialCategory,
  format: String(filters.contentFormat || '').trim().toLowerCase() || undefined,
  pageSize: limit,
});

// The handle saved at registration. No provider request.
async function readHandles(cards) {
  const accounts = cards.length ? await Account.find({ _id: { $in: cards.map((card) => card.account.id) } }).select('handle').lean() : [];
  return new Map(accounts.map((row) => [String(row._id), row.handle]));
}

// Stored videos only: no provider request, no AI genre and no derived metric.
async function readYouTubeDiscovery(filters = {}, { accountId, limit = 5 } = {}) {
  const none = { total: 0, items: [], reasons: [] };
  if (filters.platform === 'instagram' || UNSUPPORTED_FILTERS.some((key) => filters[key])) return none;
  const reasons = discoveryReasons(filters);
  const result = await readContentStudio({
    ...studioRequest(filters, limit),
    ...(accountId ? { accountId: String(accountId) } : {}),
  }, { terms: discoveryTerms(filters) });
  // An unknown format or an unusable date range matches nothing rather than everything.
  if (!result.ok) return none;
  const handles = await readHandles(result.content.items);
  return {
    total: result.content.total,
    items: result.content.items.map((card) => toDiscoveryItem(card, reasons, handles)),
    reasons,
  };
}

// readYouTubeDiscovery for each of several channels, from one batched studio read instead of one per channel.
// Returns Map<accountId, result>, every requested account included.
async function readYouTubeDiscoveryForAccounts(filters = {}, accountIds = [], { limit = 5 } = {}) {
  const none = { total: 0, items: [], reasons: [] };
  const answers = new Map(accountIds.map((id) => [String(id), none]));
  if (!accountIds.length || filters.platform === 'instagram' || UNSUPPORTED_FILTERS.some((key) => filters[key])) return answers;
  if (studioEngine(true) === 'aggregate') {
    for (const accountId of accountIds) answers.set(String(accountId), await readYouTubeDiscovery(filters, { accountId, limit }));
    return answers;
  }
  const result = await readStudioPages(studioRequest(filters, limit), { terms: discoveryTerms(filters), accountIds });
  if (!result.ok) return answers;
  const reasons = discoveryReasons(filters);
  const handles = await readHandles([...result.pages.values()].flatMap((page) => page.items));
  for (const accountId of answers.keys()) {
    const page = result.pages.get(accountId);
    answers.set(accountId, {
      total: page ? page.total : 0,
      items: page ? page.items.map((card) => toDiscoveryItem(card, reasons, handles)) : [],
      reasons,
    });
  }
  return answers;
}

// Category names that stored, unexpired videos actually carry, for the genre dropdown. Read directly: the list does not
// depend on any card, so it must not cost a full library query.
async function readYouTubeCategories({ creatorId } = {}) {
  if (creatorId && !mongoose.isObjectIdOrHexString(creatorId)) return [];
  return readOfficialCategories({ ...(creatorId ? { creatorId } : {}) });
}

module.exports = { readYouTubeDiscovery, readYouTubeDiscoveryForAccounts, readYouTubeCategories };
