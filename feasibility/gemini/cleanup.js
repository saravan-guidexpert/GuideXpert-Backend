'use strict';

const fs = require('fs');

function cleanupLocal(filePath) {
  try {
    if (filePath) fs.rmSync(filePath, { force: true });
    return { ok: !filePath || !fs.existsSync(filePath) };
  } catch {
    return { ok: false, reason: 'local_cleanup_failed' };
  }
}

function interpretRemoteCleanup(status) {
  if (status === 200 || status === 204) return { ok: true };
  return { ok: false, reason: 'remote_cleanup_failed' };
}

module.exports = { cleanupLocal, interpretRemoteCleanup };
