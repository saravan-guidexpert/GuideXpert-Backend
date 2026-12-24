'use strict';

const mongoose = require('mongoose');
const UgcContentAssociation = require('../../../models/UgcContentAssociation');
const UgcCreator = require('../../../models/UgcCreator');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcContentMetricSnapshot = require('../../../models/UgcContentMetricSnapshot');
const UgcProviderExecution = require('../../../models/UgcProviderExecution');
const { validatePermalink } = require('../permalink');
const { signedThumbnailPath, storedThumbnailIds } = require('../media/thumbnailStore');

const THUMB_HOSTS = new Set([
  'i.ytimg.com',
  'i9.ytimg.com',
  'img.youtube.com',
  'yt3.ggpht.com',
  'yt3.googleusercontent.com',
]);

const THUMB_SUFFIXES = ['cdninstagram.com', 'fbcdn.net'];
const VIDEO_EXTENSION = /\.(mp4|m3u8|mov|webm|m4v)(?:$|[?#])/i;

function emptyCount(availability = 'missing') {
  return { value: null, availability };
}

function presentText(field) {
  if (!field || field.availability !== 'present' || typeof field.value !== 'string') return null;
  const value = field.value.trim();
  return value || null;
}

function countMetric(field) {
  if (!field || typeof field !== 'object') return emptyCount();
  const availability = field.availability;
  if (!['present', 'zero', 'missing', 'hidden', 'unsupported'].includes(availability)) return emptyCount();
  if (availability === 'present' || availability === 'zero') {
    if (typeof field.value !== 'number' || !Number.isFinite(field.value)) return emptyCount();
    if (availability === 'zero' && field.value !== 0) return emptyCount();
    if (availability === 'present' && !(field.value > 0)) return emptyCount();
    return { value: field.value, availability };
  }
  return emptyCount(availability);
}

function durationMetric(field) {
  if (!field || typeof field !== 'object') return emptyCount();
  if (field.availability === 'present') {
    if (typeof field.value !== 'number' || !Number.isFinite(field.value) || !(field.value > 0)) return emptyCount();
    return { value: field.value, availability: 'present' };
  }
  if (field.availability === 'zero' && field.value === 0) return { value: 0, availability: 'zero' };
  if (['missing', 'hidden', 'unsupported'].includes(field.availability)) return emptyCount(field.availability);
  return emptyCount();
}

function hostAllowed(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  if (THUMB_HOSTS.has(host)) return true;
  return THUMB_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

function signedExpiry(url) {
  const oe = url.searchParams.get('oe');
  if (!oe || !/^[0-9a-fA-F]+$/.test(oe)) return null;
  const seconds = Number.parseInt(oe, 16);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return new Date(seconds * 1000);
}

/**
 * The stored canonical permalink, re-validated before it leaves the server.
 * Returns null for anything that is not the official public page of one
 * Instagram or YouTube item.
 */
function permittedPermalink(value, context = {}) {
  const checked = validatePermalink(value, context);
  return checked.ok ? checked.url : null;
}

function permittedThumbnail(value, now = new Date()) {
  if (typeof value !== 'string' || !value) return { url: null, availability: 'missing' };
  if (value.length > 4000) return { url: null, availability: 'unavailable' };
  let url;
  try {
    url = new URL(value);
  } catch {
    return { url: null, availability: 'unavailable' };
  }
  if (url.protocol !== 'https:' || url.username || url.password) return { url: null, availability: 'unavailable' };
  if (!hostAllowed(url.hostname)) return { url: null, availability: 'unavailable' };
  if (VIDEO_EXTENSION.test(url.pathname) || VIDEO_EXTENSION.test(`${url.pathname}${url.search}`)) {
    return { url: null, availability: 'unavailable' };
  }
  const expiry = signedExpiry(url);
  const clock = now instanceof Date ? now : new Date(now);
  if (expiry && expiry.getTime() <= clock.getTime()) return { url: null, availability: 'expired' };
  url.hash = '';
  return { url: url.href, availability: 'present' };
}

function hashtagsFromCaption(caption) {
  if (typeof caption !== 'string' || !caption) return [];
  const found = caption.match(/#[\p{L}\p{N}_]+/gu) || [];
  const seen = new Set();
  const tags = [];
  for (const tag of found) {
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
  }
  return tags;
}

function fieldValue(field) {
  if (typeof field === 'string' && field.trim()) return field.trim();
  if (field && typeof field === 'object' && field.availability === 'present' && field.value != null && field.value !== '') {
    return String(field.value);
  }
  return null;
}

function usernameFrom(account, executionItem) {
  const handle = account && typeof account.handle === 'string' ? account.handle.trim() : '';
  if (handle) return handle.replace(/^@+/, '');
  const reported = account && account.verification && typeof account.verification.reportedUsername === 'string'
    ? account.verification.reportedUsername.trim()
    : '';
  if (reported) return reported.replace(/^@+/, '');
  const owner = fieldValue(executionItem && executionItem.ownerHandle);
  if (!owner || /^https?:/i.test(owner) || owner.length > 80) return null;
  return owner.replace(/^@+/, '');
}

function slideUrl(slide) {
  if (typeof slide === 'string') return slide;
  if (!slide || typeof slide !== 'object') return null;
  return fieldValue(slide.thumbnailUrl)
    || fieldValue(slide.displayUrl)
    || fieldValue(slide.imageUrl)
    || (typeof slide.url === 'string' || (slide.url && typeof slide.url === 'object') ? fieldValue(slide.url) : null);
}

function thumbnailFromExecution(item, now) {
  if (!item || typeof item !== 'object') return { url: null, availability: 'missing' };
  const raw = fieldValue(item.thumbnailUrl);
  if (!raw) return { url: null, availability: 'missing' };
  return permittedThumbnail(raw, now);
}

// The saved copy stands in when the provider's link is gone or has expired.
function withStoredCopy(thumbnail, contentId, stored, now) {
  if (thumbnail.availability === 'present' || !stored) return thumbnail;
  const url = signedThumbnailPath(contentId, now);
  return url ? { url, availability: 'present' } : thumbnail;
}

function slidesFromExecution(item, now) {
  const slides = Array.isArray(item && item.carouselSlides) ? item.carouselSlides : [];
  const urls = [];
  for (const slide of slides) {
    const checked = permittedThumbnail(slideUrl(slide), now);
    if (checked.availability === 'present' && checked.url && !urls.includes(checked.url)) urls.push(checked.url);
  }
  return urls;
}

function publishedAtValue(content) {
  if (!content || content.publishedAtAvailability !== 'present' || !content.publishedAt) return null;
  const date = new Date(content.publishedAt);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

function emptyPreview() {
  return {
    permalink: null,
    publishedAt: null,
    durationSeconds: null,
    durationAvailability: 'missing',
    likes: emptyCount(),
    comments: emptyCount(),
    views: emptyCount(),
    hashtags: [],
    thumbnail: { url: null, availability: 'missing' },
    carouselThumbnails: [],
    creators: [],
    influencers: [],
  };
}

function storedReviewPreview(content, context = {}, now = new Date()) {
  if (!content) {
    const creators = Array.isArray(context.creators) ? context.creators : [];
    return {
      ...emptyPreview(),
      creators,
      influencers: creators.map((row) => row.displayName).filter(Boolean),
    };
  }
  const caption = presentText(content.caption);
  const duration = durationMetric(content.durationSeconds);
  const snapshot = context.snapshot || null;
  const creators = Array.isArray(context.creators) ? context.creators : [];
  const storedPermalink = content.permalink && content.permalink.availability === 'present' ? content.permalink.value : null;
  return {
    permalink: permittedPermalink(storedPermalink, content),
    publishedAt: publishedAtValue(content),
    durationSeconds: duration.availability === 'present' || duration.availability === 'zero' ? duration.value : null,
    durationAvailability: duration.availability,
    likes: countMetric(snapshot && snapshot.likeCount),
    comments: countMetric(snapshot && snapshot.commentCount),
    views: countMetric(snapshot && snapshot.viewCount),
    hashtags: hashtagsFromCaption(caption),
    thumbnail: withStoredCopy(thumbnailFromExecution(context.executionItem, now), content._id, context.storedThumbnail, now),
    carouselThumbnails: slidesFromExecution(context.executionItem, now),
    creators,
    influencers: creators.map((row) => row.displayName).filter(Boolean),
  };
}

function matchExecutionItem(items, platformContentId) {
  if (!platformContentId || !Array.isArray(items)) return null;
  return items.find((item) => fieldValue(item && item.platformContentId) === String(platformContentId)) || null;
}

async function loadExecutionPreviews(executionIds) {
  const ids = [...new Set((executionIds || []).map((id) => String(id)).filter((id) => mongoose.Types.ObjectId.isValid(id)))];
  const map = new Map();
  if (!ids.length) return map;
  const rows = await UgcProviderExecution.aggregate([
    { $match: { _id: { $in: ids.map((id) => new mongoose.Types.ObjectId(id)) } } },
    {
      $project: {
        items: {
          $map: {
            input: {
              $cond: [{ $isArray: '$result.content' }, '$result.content', []],
            },
            as: 'item',
            in: {
              platformContentId: '$$item.platformContentId',
              thumbnailUrl: '$$item.thumbnailUrl',
              ownerHandle: '$$item.ownerHandle',
              carouselSlides: '$$item.carouselSlides',
            },
          },
        },
      },
    },
  ]);
  for (const row of rows) map.set(String(row._id), Array.isArray(row.items) ? row.items : []);
  return map;
}

async function loadReviewContext(contents) {
  const docs = Array.isArray(contents) ? contents : [];
  const ids = docs.map((row) => row._id).filter(Boolean);
  const context = new Map();
  if (!ids.length) return context;
  const [associations, snapshots, executions, storedThumbnails] = await Promise.all([
    UgcContentAssociation.find({ contentId: { $in: ids } }).select('contentId creatorId accountId').lean(),
    UgcContentMetricSnapshot.aggregate([
      { $match: { contentId: { $in: ids } } },
      { $sort: { observedAt: -1, _id: -1 } },
      {
        $group: {
          _id: '$contentId',
          likeCount: { $first: '$likeCount' },
          commentCount: { $first: '$commentCount' },
          viewCount: { $first: '$viewCount' },
        },
      },
    ]),
    loadExecutionPreviews(docs.map((row) => row.lastSourceExecutionId).filter(Boolean)),
    storedThumbnailIds(ids),
  ]);
  const creatorIds = [...new Set(associations.map((row) => String(row.creatorId)))];
  const accountIds = [...new Set(associations.map((row) => String(row.accountId)).filter((id) => mongoose.Types.ObjectId.isValid(id)))];
  const [creators, accounts] = await Promise.all([
    creatorIds.length ? UgcCreator.find({ _id: { $in: creatorIds } }).select('displayName').lean() : [],
    accountIds.length ? UgcCreatorAccount.find({ _id: { $in: accountIds } }).select('handle verification.reportedUsername').lean() : [],
  ]);
  const creatorName = new Map(creators.map((row) => [String(row._id), row.displayName]));
  const accountById = new Map(accounts.map((row) => [String(row._id), row]));
  const associationsByContent = new Map();
  for (const row of associations) {
    const key = String(row.contentId);
    const list = associationsByContent.get(key) || [];
    list.push(row);
    associationsByContent.set(key, list);
  }
  const snapshotByContent = new Map(snapshots.map((row) => [String(row._id), row]));
  for (const content of docs) {
    const key = String(content._id);
    const executionItems = content.lastSourceExecutionId ? executions.get(String(content.lastSourceExecutionId)) : null;
    const executionItem = matchExecutionItem(executionItems, content.platformContentId);
    const seen = new Set();
    const creatorRows = [];
    for (const association of associationsByContent.get(key) || []) {
      const displayName = creatorName.get(String(association.creatorId)) || null;
      const username = usernameFrom(accountById.get(String(association.accountId)), executionItem);
      const stamp = `${displayName || ''}|${username || ''}`;
      if (seen.has(stamp)) continue;
      seen.add(stamp);
      if (!displayName && !username) continue;
      creatorRows.push({ displayName, username });
    }
    context.set(key, {
      creators: creatorRows,
      snapshot: snapshotByContent.get(key) || null,
      executionItem,
      storedThumbnail: storedThumbnails.has(key),
    });
  }
  return context;
}

/**
 * Stored thumbnails for many content records, read from the already persisted
 * provider execution. Read only: no provider call, no download, no storage.
 */
async function loadThumbnails(contents, now = new Date()) {
  const docs = Array.isArray(contents) ? contents : [];
  const result = new Map();
  if (!docs.length) return result;
  const [executions, stored] = await Promise.all([
    loadExecutionPreviews(docs.map((row) => row.lastSourceExecutionId).filter(Boolean)),
    storedThumbnailIds(docs.map((row) => row._id).filter(Boolean)),
  ]);
  for (const content of docs) {
    const items = content.lastSourceExecutionId ? executions.get(String(content.lastSourceExecutionId)) : null;
    const item = matchExecutionItem(items, content.platformContentId);
    result.set(String(content._id), withStoredCopy(thumbnailFromExecution(item, now), content._id, stored.has(String(content._id)), now));
  }
  return result;
}

module.exports = {
  loadThumbnails,
  permittedPermalink,
  permittedThumbnail,
  hashtagsFromCaption,
  storedReviewPreview,
  loadReviewContext,
};
