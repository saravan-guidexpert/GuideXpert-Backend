'use strict';

const { normalizeItem } = require('../../../feasibility/instagram/normalize');
const { publicField, stringId } = require('./contract');
const { captureMediaHandoffFromRaw } = require('../media/handoff');

function stripInstagramPayload(raw) {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const copy = { ...raw };
  delete copy.latestComments;
  delete copy.commentsBody;
  delete copy.videoUrl;
  delete copy.raw;
  delete copy.childPosts;
  if (Array.isArray(copy.comments)) delete copy.comments;
  return copy;
}

function toProfile(record, source) {
  const privateState = publicField(record.isPrivate);
  let visibility = { value: null, availability: 'missing' };
  if (privateState.availability === 'present') {
    visibility = { value: privateState.value === true ? 'private' : 'public', availability: 'present' };
  }
  return {
    platform: 'instagram',
    provider: record.provider,
    platformAccountId: stringId(record.sourceId),
    displayName: publicField(record.displayName),
    handle: publicField(record.username),
    profileUrl: publicField(record.profileUrl),
    avatarUrl: publicField(record.profileImageUrl),
    biography: publicField(record.biography),
    followerCount: publicField(record.followersCount),
    subscriberCount: { value: null, availability: 'unsupported' },
    followingCount: publicField(record.followingCount),
    contentCount: publicField(record.postsCount),
    totalViews: { value: null, availability: 'unsupported' },
    badgeVerified: publicField(record.verified),
    accountVisibility: visibility,
    retrievedAt: record.collectedAt,
    source,
    fieldAvailability: {
      platformAccountId: stringId(record.sourceId).availability,
      followerCount: publicField(record.followersCount).availability,
      followingCount: publicField(record.followingCount).availability,
      contentCount: publicField(record.postsCount).availability,
    },
  };
}

function toContent(record, source) {
  const ownerId = stringId(record.creatorId);
  return {
    platform: 'instagram',
    provider: record.provider,
    platformContentId: stringId(record.sourceId),
    platformAccountId: ownerId,
    ownerHandle: publicField(record.creatorUsername),
    contentUrl: publicField(record.sourceUrl),
    // The public shortcode is only used to verify or rebuild the permanent
    // link. It is not a media reference and never grants media access.
    shortCode: publicField(record.shortCode),
    contentType: publicField(record.contentType),
    title: { value: null, availability: 'unsupported' },
    caption: publicField(record.caption),
    publishedAt: publicField(record.publishedAt),
    durationSeconds: publicField(record.videoDuration),
    viewCount: publicField(record.views),
    playCount: publicField(record.plays),
    likeCount: publicField(record.likesCount),
    commentCount: publicField(record.commentsCount),
    thumbnailUrl: publicField(record.thumbnailUrl),
    collaboratorOwned: ownerId.value != null,
    retrievedAt: record.collectedAt,
    source,
    fieldAvailability: {
      viewCount: publicField(record.views).availability,
      playCount: publicField(record.plays).availability,
      likeCount: publicField(record.likesCount).availability,
      commentCount: publicField(record.commentsCount).availability,
    },
    viewsAreNotPlays: true,
  };
}

async function presentInstagramItem(raw, provider, retrievedAt, source, options = {}) {
  const provisionalId = raw && (raw.id || raw.shortCode);
  const stripped = stripInstagramPayload(raw);
  const record = normalizeItem(provider, stripped, retrievedAt);
  if (record.recordType === 'error') {
    return { ok: false, code: 'invalid_provider_response' };
  }
  if (record.recordType === 'profile') return { ok: true, profile: toProfile(record, source) };
  const content = toContent(record, source);
  // Signed media URLs must never land on persisted content metadata.
  delete content.videoUrl;
  const platformContentId = content.platformContentId && content.platformContentId.value
    ? content.platformContentId.value
    : provisionalId;
  if (options && options.skipMediaHandoff === true) {
    content.mediaHandoff = { skipped: true, reason: 'historical_collection' };
    content.mediaHandoffStatus = 'not_captured';
    return { ok: true, content };
  }
  const captured = await captureMediaHandoffFromRaw(raw, {
    platform: 'instagram',
    platformContentId,
    contentType: content.contentType && content.contentType.value,
  }, options);
  // Redacted receipt only — never attach ephemeralUrls onto the persisted content object.
  content.mediaHandoff = captured.receipt;
  content.mediaHandoffStatus = captured.ok ? 'ephemeral_ready' : 'unavailable';
  return { ok: true, content };
}

module.exports = {
  stripInstagramPayload,
  presentInstagramItem,
};
