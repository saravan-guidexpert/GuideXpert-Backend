'use strict';

const fs = require('fs');
const path = require('path');

// The recorded live-validation lock. A test (or an operator) may point this at another file.
const LOCK_FILE_DEFAULT = path.join(__dirname, '../../../.ugc-validation/youtube-operational-sync-6b1.json');
const lockPath = () => process.env.UGC_YOUTUBE_LOCK_FILE || LOCK_FILE_DEFAULT;

function present(field) {
  return Boolean(field && (field.availability === 'present' || field.availability === 'zero') && field.value != null);
}

function assessObservation(observation) {
  const missing = [];
  const channel = observation && observation.channel;
  const videos = observation && observation.content && Array.isArray(observation.content.videos)
    ? observation.content.videos
    : [];
  if (!observation || !observation.observedAt) missing.push('observedAt');
  if (!observation || !observation.identity || observation.identity.verified !== true) missing.push('verified_channel_identity');
  if (!channel || !present(channel.title)) missing.push('channel.title');
  if (!channel || channel.subscriberCount == null) missing.push('channel.subscriberCount');
  else if (channel.subscriberCount.exactAudienceMeasurement !== false) missing.push('channel.subscriberCount.rounded_marker');
  if (!present(channel && channel.totalViews)) missing.push('channel.totalViews');
  if (!present(channel && channel.publishedVideoCount)) missing.push('channel.publishedVideoCount');
  if (!present(channel && channel.uploadsPlaylistId)) missing.push('channel.uploadsPlaylistId');
  if (!videos.length) missing.push('videos');
  videos.forEach((video, index) => {
    if (!video.videoId) missing.push(`videos[${index}].videoId`);
    if (!present(video.title)) missing.push(`videos[${index}].title`);
    if (!present(video.publishedAt)) missing.push(`videos[${index}].publishedAt`);
    if (!present(video.durationSeconds)) missing.push(`videos[${index}].durationSeconds`);
    if (!video.views || video.views.value == null) missing.push(`videos[${index}].views`);
    if (!video.likes || video.likes.value == null) missing.push(`videos[${index}].likes`);
    if (!video.comments || video.comments.value == null) missing.push(`videos[${index}].comments`);
  });
  const absentFromRecord = [
    'mongo accountId',
    'succeeded UgcProviderExecution id',
    'profile.followerCount',
    'profile.followingCount',
    'profile.description',
    'profile.badgeVerified',
    'content.permalink',
    'content.caption',
    'content.description',
    'per-video retrievedAt',
  ];
  return {
    ok: false,
    ready: false,
    reason: 'live_observation_is_not_an_ingestion_execution',
    providerRequestRequired: false,
    ingestionPerformed: false,
    synchronizationPerformed: false,
    present: {
      channelId: observation && observation.identity ? observation.identity.returnedChannelId : null,
      uploadsPlaylistId: observation && observation.identity ? observation.identity.returnedUploadsPlaylistId : null,
      observedAt: observation ? observation.observedAt : null,
      videoIds: videos.map((video) => video.videoId),
    },
    missingNormalizedFields: missing,
    absentFromIngestionContract: absentFromRecord,
  };
}

function assessLiveLock() {
  const lock = JSON.parse(fs.readFileSync(lockPath(), 'utf8'));
  const assessment = assessObservation(lock.observation);
  return {
    ...assessment,
    attemptId: lock.attemptId,
    lockStatus: lock.status,
    writesDatabase: false,
  };
}

function replayPlan(observation) {
  const assessment = assessObservation(observation);
  return {
    ...assessment,
    import: 'not_available',
    usesOriginalRetrievedAt: true,
    createsProviderExecution: false,
    createsSynchronization: false,
  };
}

module.exports = {
  assessLiveLock,
  assessObservation,
  replayPlan,
};
