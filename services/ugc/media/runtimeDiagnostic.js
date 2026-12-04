'use strict';

const fs = require('fs');
const { spawnSync } = require('child_process');
const { describeBinaries, resolveFfmpeg, resolveFfprobe } = require('./binaries');
const {
  createDiagnosticJob,
  jobFile,
  removeJob,
  managedRoot,
  directoryBytes,
} = require('./storage');
const { probeMedia, extractFrames, extractAudio } = require('./process');
const { encryptionAvailable } = require('./handoffCrypto');
const { estimateSameInvocationMs } = require('./budgetMs');
const { readMultimediaAuthorizationStatus } = require('./multimediaAuthorization');

function fail(result, started, stage, code, message, httpStatus = 500) {
  result.ok = false;
  result.failedStage = stage;
  result.code = code;
  result.message = message;
  result.httpStatus = httpStatus;
  result.elapsedMs = Date.now() - started;
  return result;
}

/**
 * Protected non-provider synthetic multimedia runtime diagnostic.
 * Uses lavfi-generated media only — no Instagram, OpenAI, Apify, transcription,
 * authorization preparation, retirement, or activation.
 */
async function runMultimediaRuntimeDiagnostic(options = {}) {
  const started = Date.now();
  const env = options.env || process.env;
  const binaries = describeBinaries(options);
  const ffmpeg = resolveFfmpeg(options);
  const ffprobe = resolveFfprobe(options);
  const estimate = estimateSameInvocationMs({ itemCount: 1, frames: 2, downloadTimeoutMs: 5000 });

  const result = {
    ok: false,
    providerRequests: 0,
    openaiRequests: 0,
    apifyRequests: 0,
    transcriptionSubmitted: false,
    classificationSubmitted: false,
    authorizationMutations: false,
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
      vercel: Boolean(env.VERCEL || env.VERCEL_ENV),
      tmpdir: managedRoot(),
    },
    encryption: {
      available: encryptionAvailable(env),
      usesDedicatedSecret: Boolean(String(env.UGC_MEDIA_HANDOFF_SECRET || '').trim()),
    },
    timing: estimate,
    authorization: null,
    steps: {},
    cleanup: { attempted: false, removed: false, directoryGone: false },
    failedStage: null,
    httpStatus: 200,
    elapsedMs: 0,
  };

  try {
    result.authorization = await readMultimediaAuthorizationStatus({ env });
  } catch {
    result.authorization = { ok: false, code: 'authorization_status_unreadable' };
  }

  if (!ffmpeg) {
    return fail(result, started, 'binaries', 'binaries_unavailable', 'FFmpeg is not available in this runtime.');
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
    return fail(result, started, 'ffmpeg_version', 'ffmpeg_version_failed', 'FFmpeg -version did not succeed.');
  }

  let job = null;
  try {
    job = createDiagnosticJob();
  } catch (error) {
    return fail(
      result,
      started,
      'tmpdir',
      error.code || 'tmpdir_unavailable',
      'Temporary diagnostic storage could not be created.'
    );
  }
  result.steps.tmpdir = { writable: true, jobId: job.id, kind: 'diag' };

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
      fail(result, started, 'synthetic_video', 'synthetic_video_failed', 'Synthetic video generation failed.');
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
      fail(result, started, 'probe', 'probe_failed', 'Media probe failed.');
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
    if (!result.steps.frames.ok) {
      fail(result, started, 'frames', frames.code || 'frames_unavailable', 'Frame extraction failed.');
      return finalize(result, job, started);
    }

    const audio = await extractAudio(source, job.directory, probe, { ...options, timeoutMs: 15000 });
    result.steps.audio = {
      ok: audio.ok === true,
      bytes: audio.bytes || 0,
      nearSilence: audio.nearSilence === true,
      code: audio.code || null,
    };
    if (!result.steps.audio.ok) {
      fail(result, started, 'audio', audio.code || 'audio_extraction_failed', 'Audio extraction failed.');
      return finalize(result, job, started);
    }

    result.steps.bytesUsed = directoryBytes(job.directory);
    const probeOk = result.steps.versions.ffprobeOk === true || result.steps.probe.ok === true;
    if (!probeOk) {
      fail(result, started, 'ffprobe', 'ffprobe_unavailable', 'FFprobe did not succeed and FFmpeg probe fallback failed.');
      return finalize(result, job, started);
    }

    result.code = 'multimedia_runtime_pending_cleanup';
    return finalize(result, job, started, { expectSuccess: true });
  } catch (error) {
    fail(
      result,
      started,
      result.failedStage || 'runtime',
      error.code || 'multimedia_runtime_failed',
      error.message || 'Multimedia runtime diagnostic failed.'
    );
    return finalize(result, job, started);
  }
}

function finalize(result, job, started, options = {}) {
  result.cleanup.attempted = true;
  if (!job || !job.directory) {
    result.cleanup.removed = false;
    result.cleanup.error = 'diagnostic_directory_missing';
    result.ok = false;
    if (!result.code || result.code === 'multimedia_runtime_pending_cleanup') {
      result.code = 'cleanup_failed';
      result.failedStage = 'cleanup';
      result.message = 'Diagnostic cleanup could not run because no directory was created.';
      result.httpStatus = 500;
    }
    result.elapsedMs = Date.now() - started;
    return result;
  }

  try {
    const removed = removeJob(job.directory);
    result.cleanup.removed = removed.removed === true;
    result.cleanup.directoryGone = !fs.existsSync(job.directory);
  } catch (error) {
    result.cleanup.removed = false;
    result.cleanup.directoryGone = false;
    result.cleanup.error = error.code || 'cleanup_failed';
  }

  const cleanupOk = result.cleanup.removed === true && result.cleanup.directoryGone === true;
  if (options.expectSuccess) {
    if (!cleanupOk) {
      result.ok = false;
      result.failedStage = 'cleanup';
      result.code = 'cleanup_failed';
      result.message = 'Diagnostic media processing succeeded but temporary cleanup failed.';
      result.httpStatus = 500;
    } else {
      result.ok = true;
      result.failedStage = null;
      result.code = 'multimedia_runtime_ok';
      result.message = 'Multimedia runtime diagnostic passed.';
      result.httpStatus = 200;
    }
  } else if (!cleanupOk && !result.cleanup.error) {
    result.cleanup.error = 'cleanup_incomplete';
  }

  result.elapsedMs = Date.now() - started;
  return result;
}

module.exports = {
  runMultimediaRuntimeDiagnostic,
};
