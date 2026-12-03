'use strict';

const crypto = require('crypto');
const { spawn } = require('child_process');
const fs = require('fs');
const { LIMITS, frameCountForDuration, sampleTimestamps } = require('./limits');
const { jobFile, jobPath } = require('./storage');
const { signatureOf } = require('./security');
const { resolveFfmpeg, resolveFfprobe } = require('./binaries');

function commandFailure(code, message) {
  return Object.assign(new Error(message), { code });
}

function runCommand(binary, args, options = {}) {
  if (typeof options.runner === 'function') return options.runner(binary, args, options);
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(binary, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      reject(commandFailure('ffmpeg_unavailable', 'FFmpeg could not be started.'));
      return;
    }
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(commandFailure('processing_timeout', 'Media processing exceeded its time limit.'));
    }, options.timeoutMs || LIMITS.processTimeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(commandFailure(error.code === 'ENOENT' ? 'ffmpeg_unavailable' : 'processing_failed', 'Media processing did not start.'));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        code,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      });
    });
  });
}

function probeFromFfmpegStderr(stderr) {
  const durationMatch = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr || '');
  let durationSeconds = null;
  if (durationMatch) {
    durationSeconds = (Number(durationMatch[1]) * 3600)
      + (Number(durationMatch[2]) * 60)
      + Number(durationMatch[3]);
  }
  const videoMatch = /Video:\s*([^,\s]+).*?,\s*(\d+)x(\d+)/.exec(stderr || '');
  const audioMatch = /Audio:\s*([^,\s]+)/.exec(stderr || '');
  return {
    durationSeconds: Number.isFinite(durationSeconds) ? durationSeconds : null,
    width: videoMatch ? Number(videoMatch[2]) : null,
    height: videoMatch ? Number(videoMatch[3]) : null,
    videoCodec: videoMatch ? videoMatch[1] : null,
    audioCodec: audioMatch ? audioMatch[1] : null,
    hasAudio: Boolean(audioMatch),
    valid: Boolean(videoMatch || audioMatch),
  };
}

async function probeMedia(file, options = {}) {
  const args = ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file];
  const candidates = [resolveFfprobe(options), 'ffprobe'].filter(Boolean);
  for (const binary of candidates) {
    try {
      const result = await runCommand(binary, args, options);
      if (result.code === 0 && result.stdout) {
        const parsed = JSON.parse(result.stdout || '{}');
        const streams = parsed.streams || [];
        const video = streams.find((stream) => stream.codec_type === 'video') || null;
        const audio = streams.find((stream) => stream.codec_type === 'audio') || null;
        const duration = Number(parsed.format && parsed.format.duration);
        return {
          durationSeconds: Number.isFinite(duration) ? duration : null,
          width: video && video.width ? Number(video.width) : null,
          height: video && video.height ? Number(video.height) : null,
          videoCodec: video && video.codec_name ? video.codec_name : null,
          audioCodec: audio && audio.codec_name ? audio.codec_name : null,
          hasAudio: Boolean(audio),
          valid: Boolean(video || audio),
        };
      }
    } catch {
      // Try the next candidate / ffmpeg stderr fallback.
    }
  }

  const ffmpeg = resolveFfmpeg(options) || 'ffmpeg';
  try {
    const result = await runCommand(ffmpeg, ['-i', file, '-f', 'null', '-'], options);
    const probed = probeFromFfmpegStderr(result.stderr || '');
    if (probed.valid) return probed;
  } catch {
    // Fall through — invalid_media below.
  }
  throw commandFailure('invalid_media', 'The media file could not be inspected.');
}

async function extractFrames(source, directory, probe, options = {}) {
  const plan = frameCountForDuration(probe.durationSeconds, options.framePolicy);
  if (!plan.ok) return { ok: false, code: plan.code, frames: [], coverage: 'none' };
  const count = Math.min(plan.frames, LIMITS.maxFrames);
  const timestamps = sampleTimestamps(probe.durationSeconds, count);
  const framesDir = jobPath(directory, 'frames');
  fs.mkdirSync(framesDir, { recursive: true, mode: 0o700 });
  const frames = [];
  const seen = new Set();
  for (let index = 0; index < timestamps.length; index += 1) {
    const name = `frame-${String(index + 1).padStart(2, '0')}.jpg`;
    const output = jobPath(directory, 'frames', name);
    const result = await runCommand(resolveFfmpeg(options) || 'ffmpeg', [
      '-y', '-ss', String(timestamps[index]), '-i', source, '-frames:v', '1',
      '-vf', `scale='min(${LIMITS.maxImageEdge},iw)':-2`, output,
    ], options);
    if (result.code !== 0 || !fs.existsSync(output)) continue;
    const bytes = fs.readFileSync(output);
    if (!signatureOf(bytes) || signatureOf(bytes).type !== 'image/jpeg') {
      fs.rmSync(output, { force: true });
      continue;
    }
    const hash = crypto.createHash('sha256').update(bytes).digest('hex');
    if (seen.has(hash)) {
      fs.rmSync(output, { force: true });
      continue;
    }
    seen.add(hash);
    frames.push({ id: `frame:${index + 1}`, timestampSeconds: timestamps[index], file: output, bytes: bytes.length });
  }
  return {
    ok: frames.length > 0,
    code: frames.length ? null : 'frames_unavailable',
    frames,
    requested: count,
    durationSeconds: probe.durationSeconds,
    coverage: 'sampled_across_duration',
    complete: false,
  };
}

async function prepareStill(source, directory, name, options = {}) {
  const output = jobFile(directory, name);
  const result = await runCommand(resolveFfmpeg(options) || 'ffmpeg', [
    '-y', '-i', source, '-frames:v', '1', '-vf', `scale='min(${LIMITS.maxImageEdge},iw)':-2`, output,
  ], options);
  if (result.code !== 0 || !fs.existsSync(output)) return { ok: false, code: 'image_processing_failed' };
  const signature = signatureOf(fs.readFileSync(output));
  if (!signature || !signature.type.startsWith('image/')) return { ok: false, code: 'content_type_rejected' };
  return { ok: true, file: output, bytes: fs.statSync(output).size, contentType: signature.type };
}

async function extractAudio(source, directory, probe, options = {}) {
  if (!probe.hasAudio) return { ok: true, present: false, reason: 'audio_stream_missing', file: null };
  const output = jobFile(directory, 'audio.mp3');
  const ffmpeg = resolveFfmpeg(options) || 'ffmpeg';
  const result = await runCommand(ffmpeg, [
    '-y', '-i', source, '-vn', '-ac', '1', '-ar', '16000', output,
  ], options);
  if (result.code !== 0 || !fs.existsSync(output)) return { ok: false, code: 'audio_extraction_failed', present: false };
  const detected = await runCommand(ffmpeg, [
    '-i', output, '-af', 'volumedetect', '-f', 'null', '-',
  ], options);
  const match = /mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/.exec(detected.stderr || '');
  const meanVolume = match ? Number(match[1]) : null;
  const nearSilence = meanVolume != null && meanVolume <= -50;
  return {
    ok: true,
    present: true,
    speechLikely: !nearSilence,
    nearSilence,
    meanVolume,
    file: output,
    bytes: fs.statSync(output).size,
    reason: nearSilence ? 'near_silence' : 'audio_present_speech_unconfirmed',
  };
}

module.exports = {
  runCommand,
  probeMedia,
  extractFrames,
  prepareStill,
  extractAudio,
};
