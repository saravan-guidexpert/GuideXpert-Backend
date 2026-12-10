'use strict';

const { isExpired } = require('../policy/retention');

const { summarize, engagement, viewEngagement, growth, metricPoints, usable } = require('./metrics');
const { zonedParts, daysBetween, emptyActivity } = require('./time');
const { publicPermalink } = require('../permalink');

const INSTAGRAM_FORMATS = ['image', 'carousel', 'video', 'reel'];
const YOUTUBE_FORMATS = ['video'];

function iso(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function field(metric) {
  if (!metric) return { value: null, availability: 'missing' };
  return { value: metric.value == null ? null : metric.value, availability: metric.availability || 'missing' };
}

function latestSnapshot(snapshots, cutoff) {
  const eligible = (snapshots || []).filter((snapshot) => new Date(snapshot.observedAt) <= new Date(cutoff));
  return eligible.length ? eligible[eligible.length - 1] : null;
}

function formatName(content) {
  if (!content || content.contentTypeAvailability !== 'present' || !content.contentType) return 'unknown';
  return content.contentType;
}

function rank(items, sort, direction) {
  const ranked = [];
  let excluded = 0;
  for (const item of items) {
    if (sort === 'publishedAt') {
      if (!item.content.publishedAt) {
        excluded += 1;
        continue;
      }
      ranked.push({ item, value: new Date(item.content.publishedAt).getTime() });
      continue;
    }
    const metric = item.snapshot && item.snapshot[sort === 'likes' ? 'likeCount' : sort === 'comments' ? 'commentCount' : 'viewCount'];
    const number = usable(metric);
    if (!number) {
      excluded += 1;
      continue;
    }
    ranked.push({ item, value: number.value });
  }
  ranked.sort((left, right) => direction * (left.value - right.value) || String(left.item.content.platformContentId).localeCompare(String(right.item.content.platformContentId)));
  return { ranked, excluded };
}

function pageOf(ranked, page, pageSize) {
  const start = (page - 1) * pageSize;
  return ranked.slice(start, start + pageSize);
}

/**
 * The stored canonical permalink, re-validated for this exact item before it
 * is exposed. Anything that is not the official public page of the same
 * Instagram or YouTube item is reported as unavailable, never repaired here.
 */
function publicLink(metric, content) {
  return publicPermalink(field(metric), content);
}

function publicThumbnail(thumbnail) {
  if (!thumbnail || typeof thumbnail !== 'object') return { url: null, availability: 'missing' };
  if (thumbnail.availability === 'present' && typeof thumbnail.url === 'string' && thumbnail.url) {
    return { url: thumbnail.url, availability: 'present' };
  }
  return { url: null, availability: thumbnail.availability || 'missing' };
}

function contentCard(item) {
  return {
    contentId: String(item.content._id),
    platformContentId: item.content.platformContentId,
    platform: item.content.platform,
    title: field(item.content.title),
    ...(item.content.officialCategory && !isExpired(item.content.officialCategory.retrievedAt, new Date(), 'metadata')
      ? { officialCategory: item.content.officialCategory } : {}),
    ...(item.content.nativeMetadata && !isExpired(item.content.nativeMetadata.retrievedAt, new Date(), 'metadata')
      ? { nativeMetadata: { tags: item.content.nativeMetadata.tags || [], topics: item.content.nativeMetadata.topics || [] } } : {}),
    caption: field(item.content.caption),
    description: field(item.content.description),
    permalink: publicLink(item.content.permalink, item.content),
    thumbnail: publicThumbnail(item.thumbnail),
    format: formatName(item.content),
    formatAvailability: item.content.contentTypeAvailability || 'missing',
    shortsClassification: field(item.content.shortsClassification),
    relationship: item.association ? item.association.relationship : null,
    relationshipEvidence: item.association ? item.association.relationshipEvidence || null : null,
    publishedAt: iso(item.content.publishedAt),
    observedAt: item.snapshot ? iso(item.snapshot.observedAt) : null,
    likes: field(item.snapshot && item.snapshot.likeCount),
    comments: field(item.snapshot && item.snapshot.commentCount),
    views: field(item.snapshot && item.snapshot.viewCount),
    plays: field(item.snapshot && item.snapshot.playCount),
    durationSeconds: field(item.content.durationSeconds),
  };
}

function sortValue(item, sort) {
  if (sort === 'publishedAt') {
    return item.content.publishedAt ? new Date(item.content.publishedAt).getTime() : null;
  }
  const metric = item.snapshot && item.snapshot[sort === 'likes' ? 'likeCount' : sort === 'comments' ? 'commentCount' : 'viewCount'];
  const number = usable(metric);
  return number ? number.value : null;
}

function contentListing(items, query) {
  const ranked = items.map((item) => ({ item, value: sortValue(item, query.sort) }));
  ranked.sort((left, right) => {
    if (left.value == null && right.value == null) return String(left.item.content.platformContentId).localeCompare(String(right.item.content.platformContentId));
    if (left.value == null) return 1;
    if (right.value == null) return -1;
    return (right.value - left.value) || String(left.item.content.platformContentId).localeCompare(String(right.item.content.platformContentId));
  });
  return {
    sort: query.sort,
    page: query.page,
    pageSize: query.pageSize,
    total: ranked.length,
    items: pageOf(ranked, query.page, query.pageSize).map((entry) => contentCard(entry.item)),
  };
}

function performance(items, query) {
  const likes = summarize(items.map((item) => item.snapshot && item.snapshot.likeCount));
  const comments = summarize(items.map((item) => item.snapshot && item.snapshot.commentCount));
  const views = summarize(items.map((item) => item.snapshot && item.snapshot.viewCount));
  const duration = summarize(items.map((item) => item.content.durationSeconds));
  const top = rank(items, query.sort, -1);
  const low = rank(items, query.sort, 1);
  return {
    scope: query.ownership,
    sampleCount: items.length,
    method: 'latest_observation_per_content',
    likes,
    comments,
    views,
    durationSeconds: duration,
    topPerforming: {
      sort: query.sort,
      page: query.page,
      pageSize: query.pageSize,
      rankedCount: top.ranked.length,
      excludedCount: top.excluded,
      items: pageOf(top.ranked, query.page, query.pageSize).map((entry) => contentCard(entry.item)),
    },
    lowestPerforming: {
      sort: query.sort,
      page: query.page,
      pageSize: query.pageSize,
      rankedCount: low.ranked.length,
      excludedCount: low.excluded,
      items: pageOf(low.ranked, query.page, query.pageSize).map((entry) => contentCard(entry.item)),
    },
  };
}

function engagementReport(items, accountSnapshot, platform) {
  const followers = accountSnapshot ? accountSnapshot.followerCount : { value: null, availability: 'missing' };
  const subscribers = accountSnapshot ? accountSnapshot.subscriberCount : { value: null, availability: 'missing' };
  const followerBased = platform === 'instagram'
    ? engagement(items, followers, 'follower_based')
    : { status: 'unsupported', kind: 'follower_based', aggregateRatio: null, meanOfIndividualRates: null, contributingCount: 0 };
  const subscriberBased = platform === 'youtube'
    ? engagement(items, subscribers, 'subscriber_based')
    : { status: 'unsupported', kind: 'subscriber_based', aggregateRatio: null, meanOfIndividualRates: null, contributingCount: 0 };
  const contentTimes = items.map((item) => item.snapshot && item.snapshot.observedAt).filter(Boolean).map((value) => new Date(value).getTime());
  const accountTime = accountSnapshot ? new Date(accountSnapshot.observedAt).getTime() : null;
  const latestContent = contentTimes.length ? Math.max(...contentTimes) : null;
  return {
    followerBased,
    viewBased: viewEngagement(items),
    subscriberBased,
    denominatorAlignment: {
      aligned: accountTime != null && latestContent != null && accountTime === latestContent && new Set(contentTimes).size <= 1,
      accountObservedAt: iso(accountSnapshot && accountSnapshot.observedAt),
      latestContentObservedAt: latestContent == null ? null : new Date(latestContent).toISOString(),
      contentObservationsShareOneTimestamp: new Set(contentTimes).size <= 1,
    },
    formulas: {
      followerBased: '(likes + comments) / followers × 100',
      viewBased: '(likes + comments) / views × 100',
      subscriberBased: '(likes + comments) / subscribers × 100',
      missingValues: 'Missing likes, comments, or views are excluded. They are not treated as zero.',
      rates: 'aggregate_ratio divides one summed numerator by one denominator. mean_of_individual_rates averages each item rate and gives every item equal weight.',
    },
  };
}

function accountGrowth(snapshots) {
  return {
    followers: growth(metricPoints(snapshots, 'followerCount')),
    subscribers: growth(metricPoints(snapshots, 'subscriberCount')),
    contentCount: growth(metricPoints(snapshots, 'contentCount')),
    totalViews: growth(metricPoints(snapshots, 'totalViews')),
  };
}

function contentGrowth(items, page, pageSize) {
  const rows = items.map((item) => ({
    contentId: String(item.content._id),
    platformContentId: item.content.platformContentId,
    publishedAt: iso(item.content.publishedAt),
    likes: growth(metricPoints(item.snapshots, 'likeCount')),
    comments: growth(metricPoints(item.snapshots, 'commentCount')),
    views: growth(metricPoints(item.snapshots, 'viewCount')),
  }));
  const sufficient = rows.filter((row) => row.likes.status === 'present' || row.comments.status === 'present' || row.views.status === 'present');
  return {
    items: rows.slice((page - 1) * pageSize, page * pageSize),
    total: rows.length,
    sufficientCount: sufficient.length,
  };
}

function posting(items, query, providerCount) {
  const dated = items.filter((item) => item.content.publishedAt);
  const times = dated.map((item) => new Date(item.content.publishedAt)).sort((left, right) => left - right);
  const activity = emptyActivity();
  for (const time of times) {
    const parts = zonedParts(time, query.timezone);
    const weekday = activity.weekdays.find((entry) => entry.weekday === parts.weekday);
    if (weekday) weekday.count += 1;
    if (parts.hour >= 0 && parts.hour <= 23) activity.hours[parts.hour].count += 1;
  }
  const latest = times.length ? times[times.length - 1] : null;
  const earliest = times.length ? times[0] : null;
  const span = latest && earliest ? latest.getTime() - earliest.getTime() : 0;
  const intervals = [];
  for (let index = 1; index < times.length; index += 1) intervals.push(times[index] - times[index - 1]);
  const provider = usable(providerCount);
  const complete = Boolean(provider) && provider.value === items.length && !query.truncated && !query.format;
  let frequency = { status: 'insufficient_data', postsPerDay: null, averageIntervalMs: null };
  if (times.length >= 2 && span > 0) {
    frequency = {
      status: 'present',
      postsPerDay: times.length / (span / 86400000),
      averageIntervalMs: intervals.reduce((sum, value) => sum + value, 0) / intervals.length,
    };
  }
  return {
    basis: 'publication_timestamp',
    timezone: query.timezone,
    storage: 'utc',
    label: complete ? 'matches_provider_reported_count' : 'observed_sample',
    historyComplete: complete,
    earliestPublishedAt: iso(earliest),
    latestPublishedAt: iso(latest),
    countInRange: dated.length,
    undatedCount: items.length - dated.length,
    frequency,
    weekdayDistribution: activity.weekdays,
    hourDistribution: activity.hours,
    mostRecent: latest ? contentCard(dated.sort((left, right) => new Date(right.content.publishedAt) - new Date(left.content.publishedAt))[0]) : null,
    daysSinceLatestPublication: latest ? daysBetween(query.now, latest, query.timezone) : null,
  };
}

function formats(items, platform, accountSnapshot) {
  const names = platform === 'youtube' ? YOUTUBE_FORMATS : INSTAGRAM_FORMATS;
  const groups = new Map(names.map((name) => [name, []]));
  const unknown = [];
  for (const item of items) {
    const name = formatName(item.content);
    if (groups.has(name)) groups.get(name).push(item);
    else unknown.push(item);
  }
  if (unknown.length) groups.set('unknown', unknown);
  const rows = [];
  for (const [name, group] of groups) {
    rows.push({
      format: name,
      count: group.length,
      percentage: items.length === 0 ? null : (group.length / items.length) * 100,
      likes: summarize(group.map((item) => item.snapshot && item.snapshot.likeCount)),
      comments: summarize(group.map((item) => item.snapshot && item.snapshot.commentCount)),
      views: summarize(group.map((item) => item.snapshot && item.snapshot.viewCount)),
      engagement: {
        followerBased: platform === 'instagram' ? engagement(group, accountSnapshot && accountSnapshot.followerCount, 'follower_based') : { status: 'unsupported', kind: 'follower_based' },
        viewBased: viewEngagement(group),
        subscriberBased: platform === 'youtube' ? engagement(group, accountSnapshot && accountSnapshot.subscriberCount, 'subscriber_based') : { status: 'unsupported', kind: 'subscriber_based' },
      },
    });
  }
  return {
    items: rows,
    shortsClassification: {
      availability: 'unsupported',
      classifiedAsShort: 0,
      sampleCount: items.length,
      note: 'Duration is not used to classify a YouTube Short.',
    },
    genre: null,
  };
}

function counts(items) {
  return {
    tracked: items.length,
    owned: items.filter((item) => item.association.relationship === 'owned').length,
    collaboratorAssociated: items.filter((item) => item.association.relationship === 'collaborator' || item.association.relationship === 'appeared').length,
  };
}

function dataQuality(items, accountSnapshots, providerContentCount, query) {
  const provider = providerContentCount || { value: null, availability: 'missing' };
  const providerNumber = usable(provider);
  const historical = items.reduce((sum, item) => sum + (item.snapshots ? item.snapshots.length : 0), 0);
  const coverageRatio = providerNumber && providerNumber.value > 0 ? items.length / providerNumber.value : null;
  return {
    collectedContentCount: query.matchedCount,
    filteredContentCount: items.length,
    providerReportedContentCount: field(provider),
    sampleCoverage: {
      status: providerNumber && providerNumber.value > 0 ? 'present' : 'insufficient_data',
      collected: items.length,
      providerReported: providerNumber ? providerNumber.value : null,
      ratio: coverageRatio,
      complete: Boolean(providerNumber) && providerNumber.value === items.length && !query.truncated && !query.format,
    },
    observations: {
      account: accountSnapshots.length,
      contentLatest: items.filter((item) => item.snapshot).length,
      contentHistorical: historical,
    },
    metrics: {
      likes: summarize(items.map((item) => item.snapshot && item.snapshot.likeCount)).coverage,
      comments: summarize(items.map((item) => item.snapshot && item.snapshot.commentCount)).coverage,
      views: summarize(items.map((item) => item.snapshot && item.snapshot.viewCount)).coverage,
    },
    partialCollection: Boolean(providerNumber) && providerNumber.value > items.length,
    truncated: Boolean(query.truncated),
    excludedWithoutObservation: query.excludedWithoutObservation || 0,
    ownershipLimitation: 'A different owner id is evidence of an ownership difference. It is not proof of an official collaboration.',
    historicalSufficiency: {
      followers: growth(metricPoints(accountSnapshots, 'followerCount')).status,
      subscribers: growth(metricPoints(accountSnapshots, 'subscriberCount')).status,
    },
  };
}

function accountOverview(bundle, items, query) {
  const latest = latestSnapshot(bundle.accountSnapshots, query.observedAt) || null;
  const contentTimes = items.map((item) => item.snapshot && item.snapshot.observedAt).filter(Boolean);
  const observationTimes = [
    ...bundle.accountSnapshots.map((snapshot) => snapshot.observedAt),
    ...contentTimes,
  ].map((value) => new Date(value)).filter((date) => !Number.isNaN(date.getTime()));
  const latestObservation = observationTimes.length ? new Date(Math.max(...observationTimes.map((date) => date.getTime()))) : null;
  return {
    creator: { id: String(bundle.creator._id), displayName: bundle.creator.displayName, status: bundle.creator.status },
    account: {
      id: String(bundle.account._id),
      platform: bundle.account.platform,
      platformAccountId: bundle.account.platformAccountId,
      profileUrl: bundle.account.canonicalProfileUrl,
      status: bundle.account.status,
      identityStatus: bundle.account.identityStatus,
      ...(bundle.account.platform === 'youtube' && bundle.account.youtubeCollection ? {
        youtubeCollection: {
          status: bundle.account.youtubeCollection.status || null,
          code: bundle.account.youtubeCollection.code || null,
          unavailableVideos: bundle.account.youtubeCollection.unavailableVideos || 0,
          completedAt: bundle.account.youtubeCollection.completedAt || null,
          nextAt: bundle.account.youtubeCollection.nextAt || null,
        },
      } : {}),
    },
    profile: {
      displayName: field(latest && latest.displayName),
      handle: field(latest && latest.handle),
      biography: field(latest && latest.biography),
      description: field(latest && latest.description),
    },
    providerReported: {
      source: 'provider_reported_lifetime',
      followers: field(latest && latest.followerCount),
      following: field(latest && latest.followingCount),
      subscribers: field(latest && latest.subscriberCount),
      contentCount: field(latest && latest.contentCount),
      totalViews: field(latest && latest.totalViews),
      observedAt: iso(latest && latest.observedAt),
    },
    collected: { source: 'collected_sample', ...counts(items) },
    observation: {
      firstObservedAt: observationTimes.length ? new Date(Math.min(...observationTimes.map((date) => date.getTime()))).toISOString() : null,
      latestObservedAt: iso(latestObservation),
      lastCollectionAt: iso(latestObservation),
      accountObservedAt: iso(latest && latest.observedAt),
    },
    freshness: {
      latestObservedAt: iso(latestObservation),
      ageMs: latestObservation ? new Date(query.now).getTime() - latestObservation.getTime() : null,
    },
  };
}

function buildReport(bundle, items, query) {
  const latest = latestSnapshot(bundle.accountSnapshots, query.observedAt);
  const scoped = {
    ...query,
    truncated: bundle.truncated,
    matchedCount: bundle.matchedCount,
    excludedWithoutObservation: bundle.excludedWithoutObservation || 0,
  };
  return {
    contractVersion: 1,
    accountOverview: accountOverview(bundle, items, query),
    performance: performance(items, query),
    content: contentListing(items, query),
    engagement: engagementReport(items, latest, bundle.account.platform),
    growth: {
      account: accountGrowth(bundle.accountSnapshots.filter((snapshot) => new Date(snapshot.observedAt) <= new Date(query.observedAt))),
      content: contentGrowth(items, query.page, query.pageSize),
    },
    posting: posting(items, scoped, latest && latest.contentCount),
    formats: formats(items, bundle.account.platform, latest),
    dataQuality: dataQuality(items, bundle.accountSnapshots, latest && latest.contentCount, scoped),
  };
}

// What one directory row shows: account overview, engagement and data quality. The other report sections
// (content listing, growth series, posting and format breakdowns) need history that a directory does not load.
function buildDirectoryReport(bundle, items, query) {
  const latest = latestSnapshot(bundle.accountSnapshots, query.observedAt);
  const scoped = {
    ...query,
    truncated: bundle.truncated,
    matchedCount: bundle.matchedCount,
    excludedWithoutObservation: bundle.excludedWithoutObservation || 0,
  };
  return {
    contractVersion: 1,
    accountOverview: accountOverview(bundle, items, query),
    engagement: engagementReport(items, latest, bundle.account.platform),
    dataQuality: dataQuality(items, bundle.accountSnapshots, latest && latest.contentCount, scoped),
  };
}

module.exports = {
  buildReport,
  buildDirectoryReport,
  formatName,
  latestSnapshot,
  contentCard,
  contentListing,
  engagementReport,
  publicLink,
};
