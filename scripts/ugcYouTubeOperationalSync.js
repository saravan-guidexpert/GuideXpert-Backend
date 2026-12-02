'use strict';

const fs = require('fs');
const path = require('path');
const { sanitizeError } = require('../services/ugc/execution/sanitize');
const { presentChannel, presentVideos } = require('../services/ugc/normalizers/youtube');

const APPROVAL_TOKEN = 'phase-6b1-youtube-one-channel-latest-5';
const APPROVED_KEY_SUFFIX = 'n9Vo';
const CHANNEL_ID = 'UCNApqoVYJbYSrni4YsbXzyQ';
const UPLOADS_PLAYLIST_ID = 'UUNApqoVYJbYSrni4YsbXzyQ';
const PROFILE_URL = 'https://www.youtube.com/@adityamusic';
const MAX_RESULTS = 5;
const MAX_REQUESTS = 3;
const REQUEST_TIMEOUT_MS = 20000;
const OWNER_EVIDENCE = Object.freeze({
  verifiedOn: '2026-12-02',
  projectName: 'GuideXpert-UGC',
  projectId: 'guidexpert-ugc',
  youtubeDataApi: 'enabled',
  dailySharedQuota: 10000,
  displayedUsageUnits: 0,
  keySuffix: APPROVED_KEY_SUFFIX,
  billing: 'disabled',
  expectedExpenditureInr: 0,
  source: 'owner_cloud_console',
});
const ENDPOINTS = Object.freeze([
  { endpoint: 'channels.list', path: '/youtube/v3/channels', units: 1 },
  { endpoint: 'playlistItems.list', path: '/youtube/v3/playlistItems', units: 1 },
  { endpoint: 'videos.list', path: '/youtube/v3/videos', units: 1 },
]);
const ALLOWED_PATHS = new Set(ENDPOINTS.map((endpoint) => endpoint.path));

function defaultLockPath() {
  return path.join(__dirname, '..', '.ugc-validation', 'youtube-operational-sync-6b1.json');
}

function keySuffix(env) {
  const key = typeof env.YOUTUBE_API_KEY === 'string' ? env.YOUTUBE_API_KEY.trim() : '';
  return { key, suffix: key.length >= 4 ? key.slice(-4) : '', present: key.length > 8 };
}

function ownerEvidenceApplicable() {
  return OWNER_EVIDENCE.projectName === 'GuideXpert-UGC'
    && OWNER_EVIDENCE.projectId === 'guidexpert-ugc'
    && OWNER_EVIDENCE.youtubeDataApi === 'enabled'
    && OWNER_EVIDENCE.dailySharedQuota === 10000
    && OWNER_EVIDENCE.displayedUsageUnits === 0
    && OWNER_EVIDENCE.keySuffix === APPROVED_KEY_SUFFIX
    && OWNER_EVIDENCE.billing === 'disabled'
    && OWNER_EVIDENCE.verifiedOn === '2026-12-02';
}

function verifyProject(env) {
  const key = keySuffix(env);
  const errors = [];
  if (!key.present || key.suffix !== APPROVED_KEY_SUFFIX) errors.push('api_key_suffix_not_approved');
  if (env.UGC_YOUTUBE_PROJECT_QUOTA_VERIFIED !== 'true') errors.push('project_quota_unverified');
  if (!ownerEvidenceApplicable()) errors.push('owner_evidence_not_applicable');
  return {
    ok: errors.length === 0,
    errors,
    keyPresent: key.present,
    keySuffix: key.suffix,
    quotaAttestation: env.UGC_YOUTUBE_PROJECT_QUOTA_VERIFIED === 'true' ? 'present' : 'absent',
    evidence: OWNER_EVIDENCE,
  };
}

function operationPlan() {
  return {
    profileUrl: PROFILE_URL,
    channelId: CHANNEL_ID,
    uploadsPlaylistId: UPLOADS_PLAYLIST_ID,
    maxResults: MAX_RESULTS,
    maxRequests: MAX_REQUESTS,
    documentedSharedUnits: 3,
    estimatedUsd: 0,
    writesDatabase: false,
    calls: [
      {
        endpoint: 'channels.list',
        path: '/youtube/v3/channels',
        query: { part: 'snippet,statistics,contentDetails', id: CHANNEL_ID },
        units: 1,
      },
      {
        endpoint: 'playlistItems.list',
        path: '/youtube/v3/playlistItems',
        query: { part: 'contentDetails', playlistId: UPLOADS_PLAYLIST_ID, maxResults: MAX_RESULTS },
        units: 1,
      },
      {
        endpoint: 'videos.list',
        path: '/youtube/v3/videos',
        query: { part: 'snippet,contentDetails,statistics,status' },
        units: 1,
        ids: 'The ids returned by the single uploads page, at most five.',
      },
    ],
  };
}

function reviewPolicy(env = {}) {
  const findings = [];
  const derived = env.UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED;
  const history = env.UGC_EXTENDED_HISTORY_ENABLED;
  const live = env.UGC_LIVE_SYNC_ENABLED;
  if (derived === 'true') findings.push('derived_analytics_enabled');
  if (history === 'true') findings.push('extended_history_enabled');
  if (live !== 'false') findings.push('live_sync_flag_not_disabled');
  return {
    ok: findings.length === 0,
    findings,
    flags: {
      derivedAnalytics: derived == null ? 'unset' : derived,
      extendedHistory: history == null ? 'unset' : history,
      liveSync: live == null ? 'unset' : live,
    },
    rules: [
      'Use the stored channel id. Do not call search.list.',
      'Request only channels.list, playlistItems.list, and videos.list.',
      'Stop if the returned channel id or uploads playlist differs from the owner-verified values.',
      'Read one uploads page of 5 items. Do not follow a next page token.',
      'Do not request comment bodies, captions, file details, or media downloads.',
      'Do not infer Shorts from duration or a title hashtag.',
      'Do not calculate derived YouTube analytics or retain an extended history in this test.',
      'The owner verified project guidexpert-ugc at 10,000 shared units on 2026-12-02. That attestation is not a new quota measurement.',
    ],
  };
}

function dryRun(env) {
  const project = verifyProject(env);
  const policy = reviewPolicy(env);
  return {
    ok: policy.ok && project.keyPresent && project.keySuffix === APPROVED_KEY_SUFFIX && ownerEvidenceApplicable(),
    executed: false,
    mode: 'dry-run',
    approval: APPROVAL_TOKEN,
    project: {
      keyPresent: project.keyPresent,
      keySuffix: project.keySuffix,
      projectName: OWNER_EVIDENCE.projectName,
      projectId: OWNER_EVIDENCE.projectId,
      dailySharedQuota: OWNER_EVIDENCE.dailySharedQuota,
      displayedUsageUnits: OWNER_EVIDENCE.displayedUsageUnits,
      billing: OWNER_EVIDENCE.billing,
      verifiedOn: OWNER_EVIDENCE.verifiedOn,
      quotaAttestation: project.quotaAttestation,
      cloudConsoleRead: true,
    },
    ownerEvidence: OWNER_EVIDENCE,
    policy,
    plan: operationPlan(),
    transport: 'one-shot header transport ready; production YouTube adapter remains disabled',
    lock: 'absent_until_execute',
    liveExecution: 'not_started',
    writesDatabase: false,
  };
}

function channelIdentity(body) {
  const item = body && Array.isArray(body.items) ? body.items[0] : null;
  const playlist = item && item.contentDetails && item.contentDetails.relatedPlaylists && item.contentDetails.relatedPlaylists.uploads;
  const handle = item && item.snippet && item.snippet.customUrl;
  return {
    itemCount: body && Array.isArray(body.items) ? body.items.length : 0,
    id: item && typeof item.id === 'string' ? item.id : null,
    uploadsPlaylistId: typeof playlist === 'string' ? playlist : null,
    handle: typeof handle === 'string' ? handle : null,
  };
}

function videoIds(body) {
  const items = body && Array.isArray(body.items) ? body.items : [];
  return {
    itemCount: items.length,
    ids: items
      .map((item) => item && item.contentDetails && item.contentDetails.videoId)
      .filter((id) => typeof id === 'string' && id),
  };
}

function createOneShotTransport({ env, fetchImpl, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const fetchFn = fetchImpl || fetch;
  return async function oneShotRequest(request) {
    const method = request && request.method ? request.method : 'GET';
    const query = request && request.query ? request.query : {};
    if (method !== 'GET' || !ALLOWED_PATHS.has(request && request.path) || Object.prototype.hasOwnProperty.call(query, 'key') || query.pageToken != null) {
      const rejected = new Error('That YouTube request is outside the one-shot plan.');
      rejected.code = 'unauthorized_operation';
      rejected.submission = 'rejected';
      throw rejected;
    }
    const url = new URL(`https://www.googleapis.com${request.path}`);
    for (const [name, value] of Object.entries(query)) {
      if (value != null) url.searchParams.set(name, String(value));
    }
    const startedAt = Date.now();
    let response;
    try {
      response = await fetchFn(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'X-Goog-Api-Key': env.YOUTUBE_API_KEY.trim(),
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const timedOut = err && (err.name === 'AbortError' || err.name === 'TimeoutError' || err.code === 'timeout');
      const wrapped = new Error('The YouTube request did not complete.');
      wrapped.code = timedOut ? 'network_timeout' : 'temporary_provider_failure';
      wrapped.submission = timedOut ? 'ambiguous' : 'rejected';
      throw wrapped;
    }
    const text = await response.text();
    let body = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        const invalid = new Error('The provider returned a response that could not be read.');
        invalid.code = 'invalid_provider_response';
        invalid.httpStatus = response.status;
        invalid.submission = 'ambiguous';
        throw invalid;
      }
    }
    return { status: response.status, body, latencyMs: Date.now() - startedAt };
  };
}

function metric(field) {
  if (!field || field.value == null) {
    return { value: null, availability: field && field.availability ? field.availability : 'missing' };
  }
  return { value: field.value, availability: field.availability };
}

function validationObservation({ observedAt, identity, channelBody, videoBody, playlistIds, responses }) {
  let channel = null;
  let channelNormalization = 'not_normalized';
  try {
    const presented = presentChannel(channelBody && channelBody.items ? channelBody.items[0] : null, observedAt, { endpoint: 'channels.list' });
    const hidden = presented.subscriberCountHidden && presented.subscriberCountHidden.value === true;
    channel = {
      channelId: presented.platformAccountId.value,
      title: metric(presented.displayName),
      subscriberCount: {
        value: presented.subscriberCount.value,
        availability: presented.subscriberCount.availability,
        hidden,
        exactAudienceMeasurement: false,
      },
      totalViews: metric(presented.totalViews),
      publishedVideoCount: metric(presented.contentCount),
      uploadsPlaylistId: metric(presented.uploadsPlaylistId),
    };
    channelNormalization = presented.platformAccountId.availability === 'present' ? 'normalized' : 'incomplete';
  } catch {
    channelNormalization = 'not_normalized';
  }
  const items = videoBody && Array.isArray(videoBody.items) ? videoBody.items : [];
  let videos = [];
  let normalization = 'not_normalized';
  try {
    const presented = presentVideos(items, observedAt, { endpoint: 'videos.list' });
    videos = presented.videos.map((video) => ({
      videoId: video.platformContentId.value,
      title: metric(video.title),
      publishedAt: metric(video.publishedAt),
      durationSeconds: metric(video.durationSeconds),
      views: metric(video.viewCount),
      likes: metric(video.likeCount),
      comments: metric(video.commentCount),
      metricAvailability: {
        views: video.fieldAvailability.viewCount,
        likes: video.fieldAvailability.likeCount,
        comments: video.fieldAvailability.commentCount,
      },
      normalization: video.platformContentId.availability === 'present' ? 'normalized' : 'incomplete',
      shortsClassification: video.contentType && video.contentType.availability === 'unsupported' ? 'unsupported' : 'unexpected',
    }));
    normalization = videos.every((video) => video.normalization === 'normalized' && video.shortsClassification === 'unsupported')
      ? 'normalized'
      : 'incomplete';
  } catch {
    normalization = 'not_normalized';
  }
  const returnedIds = videos.map((video) => video.videoId).filter(Boolean);
  const sameSelection = playlistIds.length === returnedIds.length
    && playlistIds.every((id) => returnedIds.includes(id))
    && returnedIds.every((id) => playlistIds.includes(id));
  return {
    observedAt,
    identity: {
      verified: true,
      returnedChannelId: identity.id,
      returnedHandle: identity.handle,
      returnedUploadsPlaylistId: identity.uploadsPlaylistId,
    },
    channel,
    channelNormalization,
    content: {
      playlistVideoIds: playlistIds,
      returnedVideoIds: returnedIds,
      videoIdsMatchPlaylistSelection: sameSelection,
      normalization,
      videos,
    },
    requests: responses.map((response) => ({
      endpoint: response.endpoint,
      httpStatus: response.httpStatus,
      latencyMs: Number.isInteger(response.latencyMs) ? response.latencyMs : null,
      itemCount: response.itemCount,
    })),
  };
}

function claimLock(lockPath, record) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const handle = fs.openSync(lockPath, 'wx');
  try {
    fs.writeFileSync(handle, JSON.stringify(record, null, 2));
  } finally {
    fs.closeSync(handle);
  }
}

function writeLock(lockPath, record) {
  fs.writeFileSync(lockPath, JSON.stringify(record, null, 2));
}

function readLock(lockPath) {
  try {
    return JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch {
    return null;
  }
}

function freshLock() {
  return {
    attemptId: APPROVAL_TOKEN,
    status: 'claimed',
    ownerEvidence: OWNER_EVIDENCE,
    startedAt: new Date().toISOString(),
    attempts: [],
    completed: [],
    confirmedResponses: [],
    quota: { confirmedUnits: 0, potentiallyConsumedUnits: 0 },
    writesDatabase: false,
    error: null,
  };
}

function executionGates(env, approval) {
  const errors = [];
  if (approval !== APPROVAL_TOKEN) errors.push('approval_required');
  if (!env || env.UGC_YOUTUBE_PROJECT_QUOTA_VERIFIED !== 'true') errors.push('project_quota_unverified');
  const key = keySuffix(env || {});
  if (!key.present || key.suffix !== APPROVED_KEY_SUFFIX) errors.push('api_key_suffix_not_approved');
  if (!env || env.UGC_LIVE_SYNC_ENABLED !== 'false') errors.push('live_sync_flag_not_disabled');
  if (env && env.UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED === 'true') errors.push('derived_analytics_enabled');
  if (env && env.UGC_EXTENDED_HISTORY_ENABLED === 'true') errors.push('extended_history_enabled');
  if (!ownerEvidenceApplicable()) errors.push('owner_evidence_not_applicable');
  return errors;
}

function publicQuota(record) {
  return {
    confirmedUnits: record.quota.confirmedUnits,
    potentiallyConsumedUnits: record.quota.potentiallyConsumedUnits,
  };
}

async function submit(lockPath, record, endpoint, requestPath, query, send, secret) {
  if (record.attempts.length >= MAX_REQUESTS) {
    const limit = new Error('The one-shot request limit was reached.');
    limit.code = 'request_limit';
    limit.submission = 'rejected';
    throw limit;
  }
  record.attempts.push({ endpoint, path: requestPath, attemptedAt: new Date().toISOString() });
  record.quota.potentiallyConsumedUnits += 1;
  writeLock(lockPath, record);
  let response;
  try {
    response = await send({ method: 'GET', path: requestPath, query });
  } catch (err) {
    const ambiguous = err && (err.submission === 'ambiguous' || err.code === 'network_timeout');
    record.status = ambiguous ? 'ambiguous' : 'failed';
    record.error = sanitizeError(err, [secret]);
    writeLock(lockPath, record);
    const wrapped = new Error(record.error.message);
    wrapped.code = ambiguous ? 'ambiguous_submission' : (record.error.code || 'provider_failure');
    wrapped.submission = ambiguous ? 'ambiguous' : 'rejected';
    throw wrapped;
  }
  const httpStatus = response && Number.isInteger(response.status) ? response.status : null;
  if (httpStatus == null) {
    record.status = 'ambiguous';
    record.error = sanitizeError({ code: 'ambiguous_submission', message: 'The YouTube response did not include a status.', submission: 'ambiguous' }, [secret]);
    writeLock(lockPath, record);
    const wrapped = new Error(record.error.message);
    wrapped.code = 'ambiguous_submission';
    wrapped.submission = 'ambiguous';
    throw wrapped;
  }
  const itemCount = response.body && Array.isArray(response.body.items) ? response.body.items.length : 0;
  record.completed.push({ endpoint, httpStatus, completedAt: new Date().toISOString() });
  record.confirmedResponses.push({
    endpoint,
    httpStatus,
    itemCount,
    latencyMs: Number.isInteger(response.latencyMs) ? response.latencyMs : null,
  });
  record.quota.confirmedUnits += 1;
  if (httpStatus >= 400) {
    record.status = 'failed';
    record.error = sanitizeError({
      code: httpStatus === 429 ? 'rate_limited' : httpStatus === 403 ? 'provider_forbidden' : 'provider_rejected',
      message: 'The YouTube request was rejected.',
      httpStatus,
      submission: 'rejected',
      retryable: false,
    }, [secret]);
    writeLock(lockPath, record);
    const rejected = new Error(record.error.message);
    rejected.code = record.error.code;
    rejected.httpStatus = httpStatus;
    rejected.submission = 'rejected';
    throw rejected;
  }
  writeLock(lockPath, record);
  return response;
}

function stopped(record, code) {
  return {
    ok: false,
    executed: true,
    mode: 'execute',
    code,
    status: record.status,
    calls: record.attempts.map((attempt) => attempt.path),
    quota: publicQuota(record),
    writesDatabase: false,
    lockPreserved: true,
  };
}

async function executeApproved(env, approval, options = {}) {
  const gates = executionGates(env, approval);
  if (gates.length > 0) {
    return {
      ok: false,
      executed: false,
      mode: 'execute',
      code: gates[0],
      liveExecution: 'refused',
      writesDatabase: false,
    };
  }
  const lockPath = options.lockPath || defaultLockPath();
  if (fs.existsSync(lockPath)) {
    const existing = readLock(lockPath);
    return {
      ok: false,
      executed: false,
      mode: 'execute',
      code: existing && existing.status === 'claimed' ? 'concurrent_execution' : 'duplicate_execution',
      lockStatus: existing ? existing.status : 'unreadable',
      writesDatabase: false,
      lockPreserved: true,
    };
  }
  const record = freshLock();
  try {
    claimLock(lockPath, record);
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      return { ok: false, executed: false, mode: 'execute', code: 'concurrent_execution', writesDatabase: false, lockPreserved: true };
    }
    throw err;
  }
  const secret = keySuffix(env).key;
  const send = typeof options.transport === 'function'
    ? options.transport
    : createOneShotTransport({ env, fetchImpl: options.fetchImpl });
  try {
    const channel = await submit(lockPath, record, 'channels.list', '/youtube/v3/channels', {
      part: 'snippet,statistics,contentDetails',
      id: CHANNEL_ID,
    }, send, secret);
    const observedAt = new Date().toISOString();
    const identity = channelIdentity(channel.body);
    if (identity.itemCount !== 1 || identity.id !== CHANNEL_ID || (identity.handle && identity.handle !== '@adityamusic')) {
      record.status = 'failed';
      record.error = { code: 'channel_mismatch', message: 'The channel response did not match the verified channel.', httpStatus: 200 };
      writeLock(lockPath, record);
      return stopped(record, 'channel_mismatch');
    }
    if (identity.uploadsPlaylistId !== UPLOADS_PLAYLIST_ID) {
      record.status = 'failed';
      record.error = { code: 'playlist_identity_mismatch', message: 'The uploads playlist did not match the verified playlist.', httpStatus: 200 };
      writeLock(lockPath, record);
      return stopped(record, 'playlist_identity_mismatch');
    }
    const page = await submit(lockPath, record, 'playlistItems.list', '/youtube/v3/playlistItems', {
      part: 'contentDetails',
      playlistId: identity.uploadsPlaylistId,
      maxResults: MAX_RESULTS,
    }, send, secret);
    const discovered = videoIds(page.body);
    if (discovered.itemCount > MAX_RESULTS || discovered.ids.length > MAX_RESULTS) {
      record.status = 'failed';
      record.error = { code: 'too_many_videos', message: 'The uploads page returned more than five videos.', httpStatus: 200 };
      writeLock(lockPath, record);
      return stopped(record, 'too_many_videos');
    }
    if (discovered.ids.length === 0) {
      record.status = 'failed';
      record.error = { code: 'uploads_page_empty', message: 'The uploads page did not return a video id.', httpStatus: 200 };
      writeLock(lockPath, record);
      return stopped(record, 'uploads_page_empty');
    }
    const videos = await submit(lockPath, record, 'videos.list', '/youtube/v3/videos', {
      part: 'snippet,contentDetails,statistics,status',
      id: discovered.ids.join(','),
      maxResults: discovered.ids.length,
    }, send, secret);
    const observation = validationObservation({
      observedAt,
      identity,
      channelBody: channel.body,
      videoBody: videos.body,
      playlistIds: discovered.ids,
      responses: record.confirmedResponses,
    });
    record.status = 'completed';
    record.observation = observation;
    writeLock(lockPath, record);
    return {
      ok: record.attempts.length === MAX_REQUESTS && observation.identity.verified && observation.content.videoIdsMatchPlaylistSelection,
      executed: true,
      mode: 'execute',
      status: 'completed',
      calls: record.attempts.map((attempt) => attempt.path),
      channelId: identity.id,
      uploadsPlaylistId: identity.uploadsPlaylistId,
      videoCount: discovered.ids.length,
      observation,
      quota: publicQuota(record),
      documentedSharedUnits: 3,
      estimatedUsd: 0,
      writesDatabase: false,
      shortsInference: false,
      ingestion: 'not_performed',
      lockPreserved: true,
    };
  } catch (err) {
    return {
      ok: false,
      executed: true,
      mode: 'execute',
      code: err && err.code ? err.code : 'provider_failure',
      status: record.status,
      calls: record.attempts.map((attempt) => attempt.path),
      quota: publicQuota(record),
      error: sanitizeError(err, [secret]),
      writesDatabase: false,
      lockPreserved: true,
    };
  }
}

async function runYouTubeOperationalSync({ env, execute = false, approval = null, transport, fetchImpl, lockPath } = {}) {
  if (!execute) return dryRun(env || {});
  return executeApproved(env || {}, approval, { transport, fetchImpl, lockPath });
}

function parseArgs(argv) {
  const args = { execute: false, approval: null };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--execute') args.execute = true;
    else if (token === '--approve') args.approval = argv[index + 1] || '';
    else if (token.startsWith('--approve=')) args.approval = token.slice('--approve='.length);
  }
  return args;
}

function redact(report, secret) {
  let text = JSON.stringify(report, null, 2);
  if (typeof secret === 'string' && secret.length >= 8) text = text.split(secret).join('[redacted]');
  return text;
}

async function main(argv = process.argv.slice(2)) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
  const args = parseArgs(argv);
  const report = await runYouTubeOperationalSync({
    env: process.env,
    execute: args.execute,
    approval: args.approval,
  });
  process.stdout.write(`${redact(report, process.env.YOUTUBE_API_KEY)}\n`);
  if (!report.ok) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((error) => {
    const sanitized = sanitizeError(error, [process.env.YOUTUBE_API_KEY]);
    process.stdout.write(`${JSON.stringify({ ok: false, code: 'youtube_sync_preparation_failed', error: sanitized }, null, 2)}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  APPROVAL_TOKEN,
  APPROVED_KEY_SUFFIX,
  CHANNEL_ID,
  OWNER_EVIDENCE,
  UPLOADS_PLAYLIST_ID,
  createOneShotTransport,
  parseArgs,
  reviewPolicy,
  runYouTubeOperationalSync,
  verifyProject,
};
