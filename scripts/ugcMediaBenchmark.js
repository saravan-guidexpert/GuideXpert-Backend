'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { prepareMultimedia, recoverAbandoned, managedRoot, LIMITS } = require('../services/ugc/media');

function which(binary) {
  const result = spawnSync(process.platform === 'win32' ? 'where' : 'which', [binary], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim().split(/\n/)[0] : null;
}

function makeVideo(file, seconds) {
  const result = spawnSync('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', `color=c=blue:s=640x360:d=${seconds}`,
    '-f', 'lavfi', '-i', `sine=frequency=880:duration=${seconds}`,
    '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', file,
  ], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr || 'ffmpeg failed');
}

function makeImage(file) {
  const result = spawnSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=red:s=640x360', '-frames:v', '1', file], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr || 'ffmpeg image failed');
}

async function main() {
  const ffmpeg = which('ffmpeg');
  const ffprobe = which('ffprobe');
  const report = {
    ffmpegPath: ffmpeg,
    ffprobePath: ffprobe,
    available: Boolean(ffmpeg && ffprobe),
    managedRoot: managedRoot(),
    limits: LIMITS,
    runs: [],
  };
  if (!report.available) {
    report.note = 'FFmpeg and FFprobe are not installed on this Mac PATH. Mocked multimedia tests still pass. Install FFmpeg locally before approving live media preparation.';
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ugc-media-bench-'));
  try {
    const image = path.join(work, 'sample.jpg');
    makeImage(image);
    for (const seconds of [15, 30, 60, 120, 180]) {
      const video = path.join(work, `${seconds}s.mp4`);
      const started = Date.now();
      makeVideo(video, seconds);
      const createdMs = Date.now() - started;
      const prepStarted = Date.now();
      const memoryBefore = process.memoryUsage().rss;
      const prepared = await prepareMultimedia({
        platform: 'instagram',
        platformContentId: `bench-${seconds}`,
        contentType: 'reel',
        caption: 'Synthetic benchmark reel.',
        localSource: video,
      }, { ffmpegPath: ffmpeg, ffprobePath: ffprobe });
      const prepMs = Date.now() - prepStarted;
      const memoryAfter = process.memoryUsage().rss;
      report.runs.push({
        durationSeconds: seconds,
        createMs: createdMs,
        prepareMs: prepMs,
        frames: prepared.report ? prepared.report.frames : 0,
        audioExtracted: prepared.report ? prepared.report.audioExtracted : false,
        storageBytes: prepared.storageBytes || 0,
        cleanupResult: prepared.report ? prepared.report.cleanupResult : null,
        remaining: prepared.report ? prepared.report.remaining : null,
        rssDeltaBytes: memoryAfter - memoryBefore,
        operationalState: prepared.operationalState,
        liveSubmission: prepared.liveSubmission,
      });
    }
    const imageStarted = Date.now();
    const imagePrepared = await prepareMultimedia({
      platform: 'instagram',
      platformContentId: 'bench-image',
      contentType: 'image',
      caption: 'Synthetic benchmark image.',
      localSource: image,
    }, { ffmpegPath: ffmpeg, ffprobePath: ffprobe });
    report.image = {
      prepareMs: Date.now() - imageStarted,
      cleanupResult: imagePrepared.report.cleanupResult,
      remaining: imagePrepared.report.remaining,
    };
  } finally {
    recoverAbandoned({ now: new Date(Date.now() + LIMITS.staleDirectoryMs + 1000), staleMs: 1 });
    fs.rmSync(work, { recursive: true, force: true });
  }
  console.log(JSON.stringify(report, null, 2));
}

main().catch((error) => {
  console.error(JSON.stringify({ ok: false, message: String(error.message || error).slice(0, 300) }));
  process.exit(1);
});
