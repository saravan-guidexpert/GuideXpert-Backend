'use strict';

const fs = require('fs');
const { spawnSync } = require('child_process');
const { describeBinaries, resolveFfmpeg, resolveFfprobe } = require('./binaries');
const { createJob, jobFile, removeJob, recoverAbandoned, managedRoot, directoryBytes } = require('./storage');
const { probeMedia, extractFrames, extractAudio } = require('./process');
const { encryptionAvailable } = require('./handoffCrypto');
const { estimateSameInvocationMs } = require('./budgetMs');
const { readMultimediaAuthorizationStatus } = require('./multimediaAuthorization');

/**
 * Protected non-provider synthetic multimedia runtime diagnostic.
 * Uses lavfi-generated media only — no Instagram, OpenAI, Apify, or transcription.
 */
async function runMultimediaRuntimeDiagnostic(options = {}) {
  const started = Date.now();
  const env = options.env || process.env;
  const binaries = describeBinaries(options);
  const ffmpeg = resolveFfmpeg(options);
  const ffprobe = resolveFfprobe(options);
  const recovered = recoverAbandoned({ now: new Date(), staleMs: 1 });
  const estimate = estimateSameInvocationMs({ itemCount: 1, frames: 2, downloadTimeoutMs: 5000 });

  const result = {
    ok: false,
    providerRequests: 0,
    openaiRequests: 0,
    apifyRequests: 0,
    transcriptionSubmitted: false,
    classificationSubmitted: false,
    binaries: {
      ffmpegAvailable: Boolean(ffmpeg),
      ffprobeAvailable: Boolean(ffprobe),
      packaged: binaries.packaged === true,
      ffmpegPathSet: Boolean(env.UGC_FFMPEG_PATH),
      ffprobePathSet: Boolean(env.UGC_FFPROBE_PATH),
    },
    versions: { ffmpeg: null, ffprobe: null },
    architecture: {
      platform: process.platform,
      arch: process.arch,
      vercel: Boolean(env.VERCEL),
      tmpdir: managedRoot(),
    },
    encryption: {
      available: encryptionAvailable(env),
      usesDedicatedSecret: Boolean(String(env.UGC_MEDIA_HANDOFF_SECRET || '').trim()),
    },
    timing: estimate,
    authorization: null,
    steps: {},
    cleanup: { attempted: false, removed: false, staleRecovered: recovered.removed.length },
    elapsedMs: 0,
  };

  try {
    result.authorization = await readMultimediaAuthorizationStatus({ env });
  } catch {
    result.authorization = { ok: false, code: 'authorization_status_unreadable' };
  }

  if (!ffmpeg) {
    result.code = 'binaries_unavailable';
    result.elapsedMs = Date.now() - started;
    return result;
  }

  const ffmpegVersion = spawnSync(ffmpeg, ['-version'], { encoding: 'utf8', timeout: 5000 });
  const ffprobeVersion = ffprobe
    ? spawnSync(ffprobe, ['-version'], { encoding: 'utf8', timeout: 5000 })
    : { status: 1 };
  result.versions.ffmpeg = ffmpegVersion.status === 0
    ? String(ffmpegVersion.stdout || '').split('\n')[0].slice(0, 120)
    : null;
  result.versions.ffprobe = ffprobeVersion.status === 0
    ? String(ffprobeVersion.stdout || '').split('\n')[0].slice(0, 120)
    : null;
  result.steps.versions = {
    ffmpegOk: ffmpegVersion.status === 0,
    ffprobeOk: ffprobeVersion.status === 0,
    ffprobeFallbackToFfmpeg: ffprobeVersion.status !== 0,
  };
  if (!result.steps.versions.ffmpegOk) {
    result.code = 'ffmpeg_version_failed';
    result.elapsedMs = Date.now() - started;
    return result;
  }

  const job = createJob();
  result.steps.tmpdir = { writable: true, jobId: job.id };
  try {
    const source = jobFile(job.directory, 'synthetic.mp4');
    const generated = spawnSync(ffmpeg, [
      '-y',
      '-f', 'lavfi', '-i', 'color=c=black:s=320x240:d=1',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-shortest',
      source,
    ], { encoding: 'utf8', timeout: 20000 });
    result.steps.syntheticVideo = {
      ok: generated.status === 0 && fs.existsSync(source),
      bytes: fs.existsSync(source) ? fs.statSync(source).size : 0,
      exitCode: generated.status,
    };
    if (!result.steps.syntheticVideo.ok) {
      result.code = 'synthetic_video_failed';
      return finalize(result, job, started);
    }

    const probe = await probeMedia(source, { ...options, timeoutMs: 10000 });
    result.steps.probe = {
      ok: probe.valid === true,
      durationSeconds: probe.durationSeconds,
      hasAudio: probe.hasAudio === true,
      width: probe.width,
      height: probe.height,
    };
    if (!probe.valid) {
      result.code = 'probe_failed';
      return finalize(result, job, started);
    }

    const frames = await extractFrames(source, job.directory, probe, {
      ...options,
      timeoutMs: 15000,
      framePolicy: [{ maxSeconds: 30, frames: 2 }],
    });
    result.steps.frames = {
      ok: frames.ok === true,
      count: frames.frames ? frames.frames.length : 0,
      code: frames.code || null,
    };

    const audio = await extractAudio(source, job.directory, probe, { ...options, timeoutMs: 15000 });
    result.steps.audio = {
      ok: audio.ok === true,
      bytes: audio.bytes || 0,
      nearSilence: audio.nearSilence === true,
      code: audio.code || null,
    };

    result.steps.bytesUsed = directoryBytes(job.directory);
    result.ok = result.steps.frames.ok === true && result.steps.audio.ok === true
      && result.steps.versions.ffmpegOk === true
      && (result.steps.versions.ffprobeOk === true || result.steps.probe.ok === true);
    result.code = result.ok ? 'multimedia_runtime_ok' : 'multimedia_runtime_partial';
    return finalize(result, job, started);
  } catch (error) {
    result.code = error.code || 'multimedia_runtime_failed';
    result.message = error.message;
    return finalize(result, job, started);
  }
}

function finalize(result, job, started) {
  result.cleanup.attempted = true;
  try {
    const removed = removeJob(job.directory);
    result.cleanup.removed = removed.removed === true;
    result.cleanup.directoryGone = !require('fs').existsSync(job.directory);
  } catch (error) {
    result.cleanup.removed = false;
    result.cleanup.error = error.code || 'cleanup_failed';
  }
  result.elapsedMs = Date.now() - started;
  return result;
}

module.exports = {
  runMultimediaRuntimeDiagnostic,
};
