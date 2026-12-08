'use strict';

const UgcContent = require('../../../models/UgcContent');
const UgcContentAssociation = require('../../../models/UgcContentAssociation');
const UgcContentClassification = require('../../../models/UgcContentClassification');
const { readGenreAnalytics } = require('../classification/analytics');
const { genreById } = require('../classification/taxonomy');
const { isExpired } = require('../policy/retention');
const { readYouTubeGenreCapabilities } = require('../policy/capabilities');
const { summarize } = require('./metrics');
const { associationFilter, inContentScope, latestSnapshots, outsideYouTubeRetention } = require('./load');

const UNCATEGORIZED = 'Category unavailable';

function officialLabel(category, now) {
  return category?.source === 'youtube' && category.label && !isExpired(category.retrievedAt, now, 'metadata')
    ? category.label : UNCATEGORIZED;
}

// GuideXpert AI genres for YouTube, kept apart from the official categories and from Instagram.
// Shares are ratios, so they need the same recorded approval as other custom YouTube ratios.
function youtubeAiGenres(items, query, shares) {
  const report = readGenreAnalytics({ items, timeZone: query.timezone });
  const subgenres = new Map();
  for (const { classification } of items) {
    if (!classification?.subgenre || classification.reviewStatus === 'rejected' || classification.primaryGenre === 'unclassified') continue;
    const key = JSON.stringify([classification.primaryGenre, classification.subgenre]);
    subgenres.set(key, (subgenres.get(key) || 0) + 1);
  }
  const name = (genre) => genreById(genre)?.name || genre;
  return {
    classified: report.coverage.classified,
    distribution: report.primaryDistribution.map(({ genre, count, percentage }) => ({
      genre, name: name(genre), count, ...(shares ? { percentage } : {}),
    })),
    subgenres: [...subgenres].map(([key, count]) => {
      const [genre, subgenre] = JSON.parse(key);
      return { genre, genreName: name(genre), subgenre, count };
    }).sort((left, right) => right.count - left.count || left.subgenre.localeCompare(right.subgenre)),
  };
}

async function buildGenrePortfolio(accounts, query) {
  const items = [];
  const seen = new Set();
  const youtubeAccounts = new Set(accounts.filter((account) => account.platform === 'youtube').map((account) => String(account._id)));
  // Official video categories and approved AI genres are tallied apart from the
  // Instagram portfolio and never combined with performance metrics.
  const capabilities = youtubeAccounts.size ? await readYouTubeGenreCapabilities() : {};
  const youtubeItems = [];
  const categories = new Map();
  let youtubeCollected = 0;
  const associations = UgcContentAssociation.find(associationFilter(accounts, query))
    .select('accountId contentId publishedAt').lean().cursor();

  // The portfolio spans the complete filtered population. Only the lookup batches are bounded.
  await associations.eachAsync(async (batch) => {
    const byId = new Map(batch.filter((row) => !seen.has(String(row.contentId)))
      .map((row) => [String(row.contentId), row]));
    const ids = [...byId.values()].map((row) => row.contentId);
    if (!ids.length) return;
    const [contents, snapshots, classifications] = await Promise.all([
      UgcContent.find({ _id: { $in: ids } }).select('contentType contentTypeAvailability publishedAt lastObservedAt officialCategory').lean(),
      latestSnapshots(ids, query.observedAt),
      UgcContentClassification.find({ contentId: { $in: ids }, active: true })
        .select('contentId active primaryGenre subgenre status reviewStatus').lean(),
    ]);
    const byContent = new Map(classifications.map((row) => [String(row.contentId), row]));
    for (const content of contents) {
      if (!inContentScope(content, query)) continue;
      const contentId = String(content._id);
      const association = byId.get(contentId);
      const snapshot = snapshots.get(contentId) || null;
      const youtube = youtubeAccounts.has(String(association.accountId));
      if (youtube && outsideYouTubeRetention(content, snapshot, query)) continue;
      // The content library lists a YouTube video only while it has a retained observation.
      if (youtube && !snapshot) continue;
      seen.add(contentId);
      if (youtube) {
        const label = officialLabel(content.officialCategory, query.now);
        categories.set(label, (categories.get(label) || 0) + 1);
        youtubeCollected += 1;
        youtubeItems.push({ contentId, publishedAt: association.publishedAt, classification: byContent.get(contentId) });
        continue;
      }
      items.push({ contentId, publishedAt: association.publishedAt, snapshot, classification: byContent.get(contentId) });
    }
  }, { batchSize: 250 });

  const report = readGenreAnalytics({ items, timeZone: query.timezone });
  return {
    collected: report.coverage.content,
    classified: report.coverage.classified,
    minimumNicheSample: report.dominant.minimumSample,
    views: summarize(items.map(({ snapshot }) => snapshot?.viewCount)),
    aiScope: accounts.some((account) => account.platform !== 'youtube'),
    youtube: youtubeAccounts.size ? {
      source: 'youtube',
      collected: youtubeCollected,
      categories: [...categories].map(([label, count]) => ({ label, count }))
        .sort((left, right) => (left.label === UNCATEGORIZED) - (right.label === UNCATEGORIZED) || left.label.localeCompare(right.label)),
      ...(capabilities.classification ? { ai: youtubeAiGenres(youtubeItems, query, capabilities.performance) } : {}),
    } : null,
    distribution: report.primaryDistribution.map((row) => ({
      ...row,
      name: genreById(row.genre)?.name || row.genre,
    })),
    performance: report.genres.map(({ genre, performance }) => ({
      genre,
      views: performance.views,
      likes: performance.likes,
      comments: performance.comments,
    })),
  };
}

module.exports = { buildGenrePortfolio };
