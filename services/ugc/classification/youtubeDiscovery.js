'use strict';

const Account = require('../../../models/UgcCreatorAccount');
const mongoose = require('mongoose');
const { readContentStudio, readOfficialCategories } = require('../analytics/contentStudio');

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

// Stored videos only: no provider request, no AI genre and no derived metric.
async function readYouTubeDiscovery(filters = {}, { accountId, limit = 5 } = {}) {
  const none = { total: 0, items: [], reasons: [] };
  if (filters.platform === 'instagram' || UNSUPPORTED_FILTERS.some((key) => filters[key])) return none;
  const reasons = ['officialCategory', ...TEXT_FILTERS, 'contentFormat']
    .filter((key) => String(filters[key] || '').trim())
    .map((kind) => ({ kind, value: filters[kind] }));
  const result = await readContentStudio({
    platform: 'youtube',
    ...(accountId ? { accountId: String(accountId) } : {}),
    ...(filters.creatorId ? { creatorId: filters.creatorId } : {}),
    publishedFrom: filters.publishedFrom,
    publishedTo: filters.publishedTo,
    officialCategory: filters.officialCategory,
    format: String(filters.contentFormat || '').trim().toLowerCase() || undefined,
    pageSize: limit,
  }, { terms: TEXT_FILTERS.map((key) => String(filters[key] || '').trim()).filter(Boolean) });
  // An unknown format or an unusable date range matches nothing rather than everything.
  if (!result.ok) return none;
  // The handle saved at registration. No provider request.
  const accounts = await Account.find({ _id: { $in: result.content.items.map((card) => card.account.id) } }).select('handle').lean();
  const handles = new Map(accounts.map((row) => [String(row._id), row.handle]));
  return {
    total: result.content.total,
    items: result.content.items.map((card) => toDiscoveryItem(card, reasons, handles)),
    reasons,
  };
}

// Category names that stored, unexpired videos actually carry, for the genre dropdown. Read directly: the list does not
// depend on any card, so it must not cost a full library query.
async function readYouTubeCategories({ creatorId } = {}) {
  if (creatorId && !mongoose.isObjectIdOrHexString(creatorId)) return [];
  return readOfficialCategories({ ...(creatorId ? { creatorId } : {}) });
}

module.exports = { readYouTubeDiscovery, readYouTubeCategories };
