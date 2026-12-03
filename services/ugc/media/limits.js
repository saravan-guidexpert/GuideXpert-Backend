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

function frameCountForDuration(durationSeconds, policy = FRAME_POLICY) {
  const duration = Number(durationSeconds);
  if (!Number.isFinite(duration) || duration <= 0) return { ok: false, code: 'duration_unknown' };
  if (duration > LIMITS.maxDurationSeconds) return { ok: false, code: 'duration_exceeds_limit', durationSeconds: duration };
  const band = policy.find((row) => duration <= row.maxSeconds);
  return { ok: true, frames: band ? band.frames : LIMITS.maxFrames, durationSeconds: duration, complete: false };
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
  frameCountForDuration,
  sampleTimestamps,
};
