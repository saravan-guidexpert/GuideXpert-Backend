'use strict';

const crypto = require('node:crypto');
const UgcContent = require('../../../models/UgcContent');
const UgcContentThumbnail = require('../../../models/UgcContentThumbnail');

const PATH_PREFIX = '/api/admin/ugc/thumbnail/';
const WIDTH = 480;
const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const IMAGE_TIMEOUT_MS = 4000;
const CAPTURE_BUDGET_MS = 8000;
const CONCURRENCY = 4;
const DAY_MS = 86400000;

function signature(id, expires, secret) {
  return crypto.createHmac('sha256', secret).update(`ugc-thumbnail:${id}:${expires}`).digest('hex');
}

// An <img> cannot send the admin token, so the address itself carries a short-lived signature. The expiry is rounded
// to a day boundary (24 to 48 hours ahead) so the address stays the same, and cacheable, through the day.
function signedThumbnailPath(contentId, now = new Date(), env = process.env) {
  const secret = env.ADMIN_JWT_SECRET;
  if (!secret) return null;
  const expires = (Math.floor(new Date(now).getTime() / DAY_MS) + 2) * DAY_MS / 1000;
  return `${PATH_PREFIX}${contentId}?e=${expires}&s=${signature(String(contentId), expires, secret)}`;
}

function validSignature(contentId, expires, provided, now = new Date(), env = process.env) {
  const secret = env.ADMIN_JWT_SECRET;
  if (!secret || !/^[a-f0-9]{24}$/.test(String(contentId)) || !/^\d{1,12}$/.test(String(expires))) return false;
  if (!/^[a-f0-9]{64}$/.test(String(provided))) return false;
  if (Number(expires) * 1000 <= new Date(now).getTime()) return false;
  return crypto.timingSafeEqual(Buffer.from(provided, 'hex'), Buffer.from(signature(String(contentId), Number(expires), secret), 'hex'));
}

async function storedThumbnailIds(contentIds) {
  if (!contentIds.length) return new Set();
  const rows = await UgcContentThumbnail.find({ _id: { $in: contentIds } }).select('_id').lean();
  return new Set(rows.map((row) => String(row._id)));
}

async function readLimited(response) {
  if (Number(response.headers.get('content-length')) > MAX_SOURCE_BYTES) return null;
  const parts = [];
  let size = 0;
  for await (const part of response.body) {
    size += part.length;
    if (size > MAX_SOURCE_BYTES) return null;
    parts.push(part);
  }
  return Buffer.concat(parts);
}

async function shrink(url, fetchImage) {
  // Redirects are refused: the host was checked on this address, not on wherever it might point.
  const response = await fetchImage(url, { redirect: 'error', signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS) });
  if (!response.ok || !String(response.headers.get('content-type')).startsWith('image/')) return null;
  const source = await readLimited(response);
  if (!source || !source.length) return null;
  const sharp = require('sharp');
  return sharp(source).rotate().resize({ width: WIDTH, withoutEnlargement: true }).webp({ quality: 70 }).toBuffer();
}

/**
 * Keeps a copy of the image of each collected Instagram post that has none yet, taken from the link the provider just
 * returned. No provider call. Best effort: a failed image is skipped and never affects the collection itself.
 */
async function captureThumbnails(items, { fetchImage, now = new Date() } = {}) {
  // The test runner must not reach the network on fixture addresses; tests pass their own fetchImage.
  const fetcher = fetchImage || (process.env.NODE_TEST_CONTEXT ? null : globalThis.fetch);
  let stored = 0;
  if (!fetcher || !Array.isArray(items) || !items.length) return { stored };
  try {
    const { permittedThumbnail } = require('../classification/reviewPreview');
    const links = new Map();
    for (const item of items) {
      const id = item && item.platformContentId && (item.platformContentId.value ?? item.platformContentId);
      const link = item && item.thumbnailUrl && (item.thumbnailUrl.value ?? item.thumbnailUrl);
      const checked = permittedThumbnail(link, now);
      if (id && checked.url && /(^|\.)(cdninstagram\.com|fbcdn\.net)$/.test(new URL(checked.url).hostname)) links.set(String(id), checked.url);
    }
    if (!links.size) return { stored };
    const contents = await UgcContent.find({ platform: 'instagram', platformContentId: { $in: [...links.keys()] }, deletionLockRef: null })
      .select('_id platformContentId').lean();
    const have = await storedThumbnailIds(contents.map((row) => row._id));
    const queue = contents.filter((row) => !have.has(String(row._id)));
    const deadline = Date.now() + CAPTURE_BUDGET_MS;
    const worker = async () => {
      while (queue.length && Date.now() < deadline) {
        const content = queue.shift();
        try {
          const data = await shrink(links.get(content.platformContentId), fetcher);
          if (!data) continue;
          await UgcContentThumbnail.create({ _id: content._id, data, contentType: 'image/webp', capturedAt: now });
          stored += 1;
        } catch {
          // One unreadable image must not stop the others.
        }
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  } catch {
    // The collection already succeeded; a preview is not worth failing it.
  }
  return { stored };
}

module.exports = {
  captureThumbnails,
  signedThumbnailPath,
  storedThumbnailIds,
  validSignature,
};
