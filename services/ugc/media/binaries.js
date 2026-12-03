'use strict';

const fs = require('fs');
const path = require('path');

const LOCAL_BIN = path.join(__dirname, '../../../.ugc-validation/bin');

function executable(candidate) {
  if (!candidate) return null;
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return candidate;
  } catch {
    return null;
  }
}

function resolveFromPath(name) {
  const pathEnv = process.env.PATH || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const found = executable(path.join(dir, name));
    if (found) return found;
  }
  return null;
}

function resolvePackaged(name) {
  try {
    if (name === 'ffmpeg') {
      const mod = require('ffmpeg-static');
      return executable(mod);
    }
    if (name === 'ffprobe') {
      const mod = require('ffprobe-static');
      const candidate = mod && (mod.path || mod);
      return executable(candidate);
    }
  } catch {
    return null;
  }
  return null;
}

function resolveBinary(name, envName) {
  // Prefer staged local validation binaries when present (working arch), then packaged
  // ffmpeg-static / ffprobe-static (required on Vercel Linux), then PATH.
  // Do not require UGC_FFMPEG_PATH / UGC_FFPROBE_PATH.
  return executable(process.env[envName])
    || executable(path.join(LOCAL_BIN, name))
    || resolvePackaged(name)
    || resolveFromPath(name);
}

function resolveFfmpeg(options = {}) {
  return executable(options.ffmpegPath) || resolveBinary('ffmpeg', 'UGC_FFMPEG_PATH');
}

function resolveFfprobe(options = {}) {
  return executable(options.ffprobePath) || resolveBinary('ffprobe', 'UGC_FFPROBE_PATH');
}

function describeBinaries(options = {}) {
  const ffmpeg = resolveFfmpeg(options);
  const ffprobe = resolveFfprobe(options);
  return {
    ffmpeg,
    ffprobe,
    available: Boolean(ffmpeg && ffprobe),
    localBin: LOCAL_BIN,
    packaged: Boolean(resolvePackaged('ffmpeg') && resolvePackaged('ffprobe')),
  };
}

module.exports = {
  LOCAL_BIN,
  resolveFfmpeg,
  resolveFfprobe,
  describeBinaries,
};
