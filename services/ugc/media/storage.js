'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { LIMITS } = require('./limits');

const ROOT_NAME = 'guidexpert-ugc';
const JOB_PATTERN = /^job-[a-f0-9]{32}$/;
const DIAG_PATTERN = /^diag-[a-f0-9]{32}$/;
const MANAGED_DIR_PATTERN = /^(?:job|diag)-[a-f0-9]{32}$/;

function managedRoot() {
  return path.join(os.tmpdir(), ROOT_NAME);
}

function ensureRoot() {
  const root = managedRoot();
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  return root;
}

function real(file) {
  return fs.realpathSync(file);
}

function insideManaged(candidate) {
  const root = real(ensureRoot());
  const resolved = real(candidate);
  return resolved === root || resolved.startsWith(`${root}${path.sep}`);
}

function createManagedDirectory(prefix) {
  const root = ensureRoot();
  const id = crypto.randomBytes(16).toString('hex');
  const directory = path.join(root, `${prefix}-${id}`);
  fs.mkdirSync(directory, { mode: 0o700 });
  const record = {
    id,
    kind: prefix,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    active: true,
  };
  fs.writeFileSync(path.join(directory, 'job.json'), `${JSON.stringify(record)}\n`, { mode: 0o600 });
  return { id, directory, kind: prefix };
}

function createJob() {
  return createManagedDirectory('job');
}

function createDiagnosticJob() {
  return createManagedDirectory('diag');
}

function assertJobDirectory(directory) {
  if (!directory || !insideManaged(directory)) {
    throw Object.assign(new Error('The temporary directory is outside the managed media root.'), { code: 'path_escape' });
  }
  const base = path.basename(real(directory));
  if (!MANAGED_DIR_PATTERN.test(base)) {
    throw Object.assign(new Error('The temporary directory name is not a managed job.'), { code: 'path_escape' });
  }
  return real(directory);
}

function jobFile(directory, name) {
  const root = assertJobDirectory(directory);
  const target = path.resolve(root, name);
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw Object.assign(new Error('The media path leaves the job directory.'), { code: 'path_escape' });
  }
  return target;
}

function jobPath(directory, ...segments) {
  const root = assertJobDirectory(directory);
  const target = path.resolve(root, ...segments);
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw Object.assign(new Error('The media path leaves the job directory.'), { code: 'path_escape' });
  }
  return target;
}

function walkBytes(directory) {
  let total = 0;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) total += walkBytes(full);
    else if (entry.isFile()) total += fs.statSync(full).size;
  }
  return total;
}

function directoryBytes(directory) {
  return walkBytes(assertJobDirectory(directory));
}

function removeJob(directory) {
  const resolved = assertJobDirectory(directory);
  fs.rmSync(resolved, { recursive: true, force: true });
  return { removed: !fs.existsSync(resolved), directory: path.basename(resolved) };
}

/**
 * Removes a managed job directory and reports the outcome as sanitized telemetry: a state and a count only,
 * never a path, a file name or a URL. Safe to persist and to show to administrators.
 */
function removeJobObserved(directory) {
  let state = 'cleanup_failed';
  let remaining = 1;
  try {
    const result = removeJob(directory);
    remaining = result.removed ? 0 : 1;
    state = result.removed ? 'cleanup_completed' : 'cleanup_failed';
  } catch {
    try {
      remaining = directory && fs.existsSync(directory) ? 1 : 0;
    } catch {
      remaining = 1;
    }
  }
  return { state, remainingEntries: remaining };
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function recoverAbandoned(options = {}) {
  const root = ensureRoot();
  const now = options.now || new Date();
  const staleMs = options.staleMs || LIMITS.staleDirectoryMs;
  const removed = [];
  const kept = [];
  // Only reclaim abandoned multimedia job-* directories. Never touch diag-* workspaces.
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !JOB_PATTERN.test(entry.name)) continue;
    const directory = path.join(root, entry.name);
    let record = null;
    try {
      record = JSON.parse(fs.readFileSync(path.join(directory, 'job.json'), 'utf8'));
    } catch {
      record = null;
    }
    const stamp = record && record.startedAt ? new Date(record.startedAt).getTime() : fs.statSync(directory).mtimeMs;
    const age = now.getTime() - stamp;
    // Live PID jobs are always preserved, even when callers pass a tiny staleMs.
    if (record && record.active === true && pidAlive(record.pid)) {
      kept.push(entry.name);
      continue;
    }
    if (age < staleMs && record && record.active === true) {
      kept.push(entry.name);
      continue;
    }
    fs.rmSync(directory, { recursive: true, force: true });
    removed.push(entry.name);
  }

  // Local handoff JSON files are instance-local backups; prune expired / corrupt copies.
  const handoffsDir = path.join(root, 'handoffs');
  const removedHandoffs = [];
  if (fs.existsSync(handoffsDir)) {
    for (const name of fs.readdirSync(handoffsDir)) {
      if (!name.endsWith('.json')) continue;
      const file = path.join(handoffsDir, name);
      try {
        const entry = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!entry || !entry.expiresAtMs || entry.expiresAtMs <= now.getTime()) {
          fs.rmSync(file, { force: true });
          removedHandoffs.push(name);
        }
      } catch {
        fs.rmSync(file, { force: true });
        removedHandoffs.push(name);
      }
    }
  }

  return {
    removed,
    kept,
    removedHandoffs,
    remaining: fs.readdirSync(root).filter((name) => JOB_PATTERN.test(name)).length,
  };
}

module.exports = {
  managedRoot,
  createJob,
  createDiagnosticJob,
  assertJobDirectory,
  jobFile,
  jobPath,
  directoryBytes,
  removeJob,
  removeJobObserved,
  recoverAbandoned,
  pidAlive,
  JOB_PATTERN,
  DIAG_PATTERN,
};
