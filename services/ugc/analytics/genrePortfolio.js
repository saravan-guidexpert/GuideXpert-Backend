'use strict';

const UgcContent = require('../../../models/UgcContent');
const UgcContentAssociation = require('../../../models/UgcContentAssociation');
const UgcContentClassification = require('../../../models/UgcContentClassification');
const { readGenreAnalytics } = require('../classification/analytics');
const { genreById } = require('../classification/taxonomy');
const { readYouTubeGenreCapabilities } = require('../policy/capabilities');
const { summarize } = require('./metrics');
const { associationFilter, inContentScope, latestSnapshots, outsideYouTubeRetention } = require('./load');

async function buildGenrePortfolio(accounts, query) {
  const items = [];
  const seen = new Set();
  const youtubeAccounts = new Set(accounts.filter((account) => account.platform === 'youtube').map((account) => String(account._id)));
  const capabilities = youtubeAccounts.size ? await readYouTubeGenreCapabilities() : {};
  const restricted = !capabilities.performance && youtubeAccounts.size > 0;
  const associations = UgcContentAssociation.find(associationFilter(accounts, query))
    .select('accountId contentId publishedAt').lean().cursor();

  // The portfolio spans the complete filtered population. Only the lookup batches are bounded.
  await associations.eachAsync(async (batch) => {
    const byId = new Map(batch.filter((row) => !seen.has(String(row.contentId)))
      .map((row) => [String(row.contentId), row]));
    const ids = [...byId.values()].map((row) => row.contentId);
    if (!ids.length) return;
    const [contents, snapshots, classifications] = await Promise.all([
      UgcContent.find({ _id: { $in: ids } }).select('contentType contentTypeAvailability publishedAt lastObservedAt').lean(),
      latestSnapshots(ids, query.observedAt),
      UgcContentClassification.find({ contentId: { $in: ids }, active: true })
        .select('contentId active primaryGenre status reviewStatus').lean(),
    ]);
    const byContent = new Map(classifications.map((row) => [String(row.contentId), row]));
    for (const content of contents) {
      if (!inContentScope(content, query)) continue;
      const contentId = String(content._id);
      const association = byId.get(contentId);
      const snapshot = snapshots.get(contentId) || null;
      const youtube = youtubeAccounts.has(String(association.accountId));
      if (youtube && outsideYouTubeRetention(content, snapshot, query)) continue;
      seen.add(contentId);
      items.push({
        contentId,
        publishedAt: association.publishedAt,
        snapshot: youtube && restricted ? null : snapshot,
        classification: youtube && !capabilities.classification ? null : byContent.get(contentId),
      });
    }
  }, { batchSize: 250 });

  const report = readGenreAnalytics({ items, timeZone: query.timezone });
  return {
    collected: report.coverage.content,
    classified: report.coverage.classified,
    minimumNicheSample: report.dominant.minimumSample,
    views: summarize(items.map(({ snapshot }) => snapshot?.viewCount)),
    youtubePerformanceRestricted: restricted,
    youtubeCategorizationRestricted: youtubeAccounts.size > 0 && !capabilities.classification,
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
