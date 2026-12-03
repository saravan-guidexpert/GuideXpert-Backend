'use strict';

const fs = require('fs');
const { LIMITS } = require('./limits');
const { buildEvidence } = require('../classification/evidence');
const { directoryBytes } = require('./storage');

function textOf(field) {
  return field && field.availability === 'present' && typeof field.value === 'string' ? field.value : null;
}

function hashtags(caption) {
  if (!caption) return [];
  return caption.match(/#[\p{L}\p{N}_]+/gu) || [];
}

function buildEvidencePackage(input) {
  const caption = textOf(input.caption) || input.captionText || null;
  const frames = (input.frames || []).map((item) => (
    item.timestampSeconds != null ? `t=${item.timestampSeconds}s sampled across the duration` : 'sampled frame'
  ));
  const slides = (input.slides || []).map((item, index) => `slide ${index + 1} of ${input.slidesKnown || input.slides.length}`);
  const built = buildEvidence({
    platform: input.platform || 'instagram',
    platformContentId: input.platformContentId,
    caption,
    hashtags: hashtags(caption).join(' '),
    transcript: input.transcript || null,
    frames,
    images: slides,
    contentFormat: input.contentType || 'unknown',
    source: 'multimedia_preparation',
  });
  if (!built.ok) return built;
  built.evidence.coverage = {
    contentType: input.contentType || null,
    frames: frames.length,
    frameTimestamps: (input.frames || []).map((frame) => frame.timestampSeconds),
    slidesKnown: input.slidesKnown || slides.length,
    slidesProcessed: slides.length,
    slidesComplete: slides.length > 0 && slides.length === (input.slidesKnown || slides.length),
    transcript: input.transcript ? 'present' : 'missing',
    audio: input.audio || { present: false },
    sampledFramesRepresentEveryEvent: false,
  };
  built.evidence.missingEvidence = [];
  if (!caption) built.evidence.missingEvidence.push('caption');
  if (['reel', 'image', 'carousel', 'video'].includes(input.contentType) && frames.length + slides.length === 0) {
    built.evidence.missingEvidence.push('image');
  }
  if (input.audio && input.audio.speechLikely && !input.transcript) built.evidence.missingEvidence.push('transcript');
  if (input.contentType === 'carousel' && (input.slidesKnown || 0) > slides.length) built.evidence.missingEvidence.push('carousel_slides');
  return built;
}

function withinStorageLimit(directory) {
  const bytes = directoryBytes(directory);
  return { ok: bytes <= LIMITS.maxJobBytes, bytes, limit: LIMITS.maxJobBytes };
}

function readImagesForRequest(items, limit = LIMITS.maxFrames) {
  return items.slice(0, limit).filter((item) => item.file && fs.existsSync(item.file)).map((item) => ({
    id: item.id,
    timestampSeconds: item.timestampSeconds || null,
    bytes: fs.readFileSync(item.file),
    contentType: 'image/jpeg',
  }));
}

module.exports = {
  buildEvidencePackage,
  withinStorageLimit,
  readImagesForRequest,
};
