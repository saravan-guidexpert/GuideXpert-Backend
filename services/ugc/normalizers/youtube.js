'use strict';

const {
  normalizeChannel,
  normalizeVideo,
  dedupeVideos,
} = require('../../../feasibility/youtube/normalize');
const { publicField, stringId } = require('./contract');

// YouTube returns "" for a channel or video with no description. That is an absent value, not a present one.
function text(metric) {
  return publicField(typeof metric?.value === 'string' && !metric.value.trim() ? null : metric);
}

function toChannel(record, source) {
  return {
    platform: 'youtube',
    provider: record.provider,
    platformAccountId: stringId(record.sourceId),
    displayName: text(record.title),
    handle: text(record.handle),
    profileUrl: publicField(record.sourceUrl),
    avatarUrl: publicField(record.thumbnailUrl),
    description: text(record.description),
    followerCount: { value: null, availability: 'unsupported' },
    subscriberCount: publicField(record.subscriberCount),
    followingCount: { value: null, availability: 'unsupported' },
    contentCount: publicField(record.videoCount),
    totalViews: publicField(record.viewCount),
    uploadsPlaylistId: publicField(record.uploadsPlaylistId),
    subscriberCountHidden: publicField(record.hiddenSubscriberCount),
    retrievedAt: record.collectedAt,
    source,
    fieldAvailability: {
      platformAccountId: stringId(record.sourceId).availability,
      subscriberCount: publicField(record.subscriberCount).availability,
      contentCount: publicField(record.videoCount).availability,
      totalViews: publicField(record.viewCount).availability,
    },
  };
}

function toVideo(record, source) {
  return {
    platform: 'youtube',
    provider: record.provider,
    platformContentId: stringId(record.sourceId),
    platformAccountId: stringId(record.channelId),
    contentUrl: publicField(record.sourceUrl),
    contentType: publicField(record.shorts),
    title: text(record.title),
    caption: text(record.description),
    publishedAt: publicField(record.publishedAt),
    durationSeconds: publicField(record.durationSeconds),
    viewCount: publicField(record.viewCount),
    playCount: { value: null, availability: 'unsupported' },
    likeCount: publicField(record.likeCount),
    commentCount: publicField(record.commentCount),
    thumbnailUrl: publicField(record.thumbnailUrl),
    categoryId: publicField(record.categoryId),
    privacyStatus: publicField(record.privacyStatus),
    liveBroadcastContent: publicField(record.liveBroadcastContent),
    retrievedAt: record.collectedAt,
    source,
    fieldAvailability: {
      viewCount: publicField(record.viewCount).availability,
      likeCount: publicField(record.likeCount).availability,
      commentCount: publicField(record.commentCount).availability,
      contentType: publicField(record.shorts).availability,
    },
  };
}

function presentChannel(raw, retrievedAt, source) {
  return toChannel(normalizeChannel(raw, retrievedAt), source);
}

function presentVideos(raws, retrievedAt, source) {
  const normalized = raws.map((raw) => toVideo(normalizeVideo(raw, retrievedAt), source));
  const deduped = dedupeVideos(normalized.map((video, index) => ({
    sourceId: { value: video.platformContentId.value },
    video,
    index,
  })));
  return {
    videos: deduped.unique.map((item) => item.video),
    duplicateCount: deduped.duplicates.length,
  };
}

module.exports = {
  presentChannel,
  presentVideos,
};
