'use strict';

const MB = 1024 * 1024;

const LIMITS = Object.freeze({
  maxConcurrentJobs: 1,
  maxVideoBytes: 50 * MB,
  maxDurationSeconds: 180,
  maxFrames: 12,
  maxImageEdge: 768,
  maxJobBytes: 100 * MB,
  maxCarouselSlides: 4,
  staleDirectoryMs: 60 * 60 * 1000,
  downloadTimeoutMs: 20000,
  processTimeoutMs: 60000,
  maxRedirects: 3,
});

const FRAME_POLICY = Object.freeze([
  { maxSeconds: 30, frames: 4 },
  { maxSeconds: 60, frames: 6 },
  { maxSeconds: 120, frames: 8 },
  { maxSeconds: 180, frames: 12 },
]);

// A still whose size is not probed is costed as the tallest portrait Instagram serves (9:16), not a square.
const WORST_CASE_STILL = Object.freeze({ width: LIMITS.maxImageEdge, height: 1366 });

function frameCountForDuration(durationSeconds, policy = FRAME_POLICY) {
  const duration = Number(durationSeconds);
  if (!Number.isFinite(duration) || duration <= 0) return { ok: false, code: 'duration_unknown' };
  if (duration > LIMITS.maxDurationSeconds) return { ok: false, code: 'duration_exceeds_limit', durationSeconds: duration };
  const band = policy.find((row) => duration <= row.maxSeconds);
  return { ok: true, frames: band ? band.frames : LIMITS.maxFrames, durationSeconds: duration, complete: false };
}

/**
 * Dimensions of an image after the worker's own downscale (width capped at maxImageEdge, aspect kept).
 * The classification request carries these scaled images, so exposure is computed from them and not from the source.
 */
function scaledImageDimensions(width, height) {
  const w = Number(width);
  const h = Number(height);
  if (!(w > 0) || !(h > 0)) return WORST_CASE_STILL;
  const scaledWidth = Math.min(LIMITS.maxImageEdge, Math.floor(w));
  const scaledHeight = Math.max(2, 2 * Math.round((h * scaledWidth) / w / 2));
  return { width: scaledWidth, height: scaledHeight };
}

function sampleTimestamps(durationSeconds, count) {
  const times = [];
  for (let index = 1; index <= count; index += 1) {
    times.push(Number(((durationSeconds * index) / (count + 1)).toFixed(3)));
  }
  return times;
}

module.exports = {
  LIMITS,
  FRAME_POLICY,
  WORST_CASE_STILL,
  scaledImageDimensions,
  frameCountForDuration,
  sampleTimestamps,
};
