'use strict';

const { LIMITS } = require('./limits');
const { mediaDownloadEnabled } = require('../classification/switches');
const { contentTypeMatches, signatureOf, validateMediaUrl } = require('./security');

function downloadDisabled(reason = 'media_download_disabled') {
  return {
    ok: false,
    code: reason,
    downloads: false,
    bytes: 0,
    submitted: false,
  };
}

function downloadsEnabled(env = process.env, options = {}) {
  return mediaDownloadEnabled() && options.approvedDownload === true;
}

async function planMediaDownload(url, options = {}) {
  const validation = await validateMediaUrl(url, options);
  if (!validation.ok) return { ...downloadDisabled(validation.code), downloads: false };
  if (!downloadsEnabled(options.env, options)) return downloadDisabled();
  return { ok: true, code: 'approved', downloads: true, url: validation.url.href, host: validation.host };
}

async function iterateBody(body) {
  if (!body) return [];
  if (typeof body[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    for await (const chunk of body) chunks.push(Buffer.from(chunk));
    return chunks;
  }
  if (typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks = [];
    while (true) {
      const next = await reader.read();
      if (next.done) return chunks;
      chunks.push(Buffer.from(next.value));
    }
  }
  return [];
}

async function readBounded(stream, limit, signal) {
  if (signal && signal.aborted) return downloadDisabled('cancelled');
  const chunks = await iterateBody(stream);
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.length;
    if (total > limit) return downloadDisabled('file_too_large');
  }
  return { ok: true, bytes: Buffer.concat(chunks), total };
}

async function acquireApprovedMedia(url, options = {}) {
  const plan = await planMediaDownload(url, options);
  if (!plan.ok) return plan;
  const fetchImpl = options.fetch || globalThis.fetch;
  if (typeof fetchImpl !== 'function') return downloadDisabled('fetch_unavailable');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs || LIMITS.downloadTimeoutMs);
  if (options.signal) options.signal.addEventListener('abort', () => controller.abort(), { once: true });
  try {
    let current = plan.url;
    let response = null;
    for (let hop = 0; hop <= LIMITS.maxRedirects; hop += 1) {
      const validation = await validateMediaUrl(current, options);
      if (!validation.ok) return downloadDisabled(validation.code);
      response = await fetchImpl(current, { redirect: 'manual', signal: controller.signal });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        if (!location || hop === LIMITS.maxRedirects) return downloadDisabled('redirect_rejected');
        current = new URL(location, current).href;
        continue;
      }
      break;
    }
    if (!response || !response.ok) return downloadDisabled('media_unavailable');
    const body = await readBounded(response.body, options.maxBytes || LIMITS.maxVideoBytes, controller.signal);
    if (!body.ok) return body;
    const signature = signatureOf(body.bytes);
    if (!signature || !contentTypeMatches(response.headers.get('content-type'), signature)) {
      return downloadDisabled('content_type_rejected');
    }
    return { ok: true, downloads: true, bytes: body.total, body: body.bytes, contentType: signature.type, extension: signature.extension };
  } catch (error) {
    return downloadDisabled(error && error.name === 'AbortError' ? 'cancelled' : 'media_unavailable');
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  downloadsEnabled,
  planMediaDownload,
  acquireApprovedMedia,
};
