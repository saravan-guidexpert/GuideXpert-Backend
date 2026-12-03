'use strict';

function presentValue(field) {
  return field && field.availability === 'present' ? field.value : null;
}

function inventoryProviderContent(item = {}) {
  const permalink = presentValue(item.contentUrl);
  const thumbnail = presentValue(item.thumbnailUrl);
  return {
    platformContentId: presentValue(item.platformContentId),
    contentType: presentValue(item.contentType),
    caption: presentValue(item.caption) != null,
    durationSeconds: presentValue(item.durationSeconds),
    permalink,
    permalinkIsMedia: false,
    thumbnailUrlPresent: Boolean(thumbnail),
    videoUrlPresent: Object.prototype.hasOwnProperty.call(item, 'videoUrl') && presentValue(item.videoUrl) != null,
    displayUrlPresent: Object.prototype.hasOwnProperty.call(item, 'displayUrl') && presentValue(item.displayUrl) != null,
    carouselChildrenPresent: Array.isArray(item.childPosts) && item.childPosts.length > 0,
    storedOnCanonicalContent: {
      caption: true,
      permalink: true,
      durationSeconds: true,
      contentType: true,
      thumbnailUrl: false,
      videoUrl: false,
      carouselChildren: false,
    },
    notes: [
      'The approved Actor returns videoUrl on content items; stripInstagramPayload removes videoUrl and childPosts before normalize/persist.',
      'captureMediaHandoffFromRaw stores permitted references ephemerally before that strip; signed URLs are not written to ugc_content.',
      'thumbnailUrl may remain on the provider execution payload and is not copied onto ugc_content.',
      'An Instagram permalink is not a direct downloadable media URL.',
      'Carousel child media references are not stored on these results.',
    ],
  };
}

function inventoryExecutionResult(result) {
  const items = Array.isArray(result && result.content) ? result.content : [];
  return {
    contentCount: items.length,
    items: items.map(inventoryProviderContent),
  };
}

module.exports = {
  inventoryProviderContent,
  inventoryExecutionResult,
};
