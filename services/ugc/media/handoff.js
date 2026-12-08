'use strict';

const { withAccountWrite } = require('../accountWriteGate');
const { withContentWrite } = require('../contentWorkGate');
const { createHash, randomUUID } = require('crypto');
const fs = require('fs');
const path = require('path');
const { inspectMediaUrl } = require('../../../feasibility/instagram/normalize');
const { isInstagramPermalink, validateMediaUrl } = require('./security');
const { managedRoot } = require('./storage');

const DEFAULT_TTL_MS = 30 * 60 * 1000;
const ephemeralStore = new Map();

function present(field) {
  return field && field.availability === 'present' ? field.value : null;
}

function bypassReason(stored) {
  if (!stored) return null;
  if (stored.classification) return 'stored_classification';
  if (stored.humanReviewed) return 'human_reviewed';
  if (stored.leaseActive) return 'processing_lease';
  if (stored.attempt && (stored.attempt.submissionStarted === true || stored.attempt.status !== 'pending')) return 'existing_attempt';
  return null;
}

function redactUrl(value) {
  if (typeof value !== 'string' || !value) return null;
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.hostname}/[redacted]`;
  } catch {
    return '[unparseable-url]';
  }
}

function handoffKey(platform, platformContentId) {
  return `${platform || 'instagram'}:${String(platformContentId || '').trim()}`;
}

function handoffDirectory() {
  const directory = path.join(managedRoot(), 'handoffs');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  return directory;
}

function handoffFile(platform, platformContentId) {
  const digest = createHash('sha256').update(handoffKey(platform, platformContentId)).digest('hex');
  return path.join(handoffDirectory(), `${digest}.json`);
}

function readHandoffFile(platform, platformContentId) {
  const file = handoffFile(platform, platformContentId);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    fs.rmSync(file, { force: true });
    return null;
  }
}

function writeHandoffFile(entry) {
  const file = handoffFile(entry.platform, entry.platformContentId);
  fs.writeFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
}

function deleteHandoffFile(platform, platformContentId) {
  fs.rmSync(handoffFile(platform, platformContentId), { force: true });
}

function referenceFromField(field, role) {
  const value = present(field);
  if (!value) return null;
  if (isInstagramPermalink(value)) {
    return {
      ok: false,
      code: 'permalink_is_not_media',
      role,
      redacted: redactUrl(value),
    };
  }
  return {
    ok: true,
    role,
    redacted: redactUrl(value),
    signedOrTemporary: field.signedOrTemporary || null,
    expiry: field.expiry || null,
    expired: field.expiry ? new Date(field.expiry).getTime() <= Date.now() : null,
    // Ephemeral value for an approved download path only. Never write this onto ugc_content.
    url: value,
  };
}

function actorMediaExpiry(raw = {}) {
  const value = raw.mediaUrlsExpireAt;
  if (value == null || value === '') return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

function withFallbackExpiry(reference, fallbackExpiry) {
  if (!reference || !reference.ok) return reference;
  if (reference.expiry || !fallbackExpiry) return reference;
  return {
    ...reference,
    expiry: fallbackExpiry,
    expired: new Date(fallbackExpiry).getTime() <= Date.now(),
  };
}

function fieldFromRawUrl(url, role, fallbackExpiry = null) {
  if (!url || typeof url !== 'string') return null;
  const inspected = inspectMediaUrl(url);
  return withFallbackExpiry(referenceFromField({
    value: inspected.value,
    availability: inspected.availability,
    signedOrTemporary: inspected.signedOrTemporary,
    expiry: inspected.expiry,
  }, role), fallbackExpiry);
}

function extractRawActorMedia(raw = {}) {
  const fallbackExpiry = actorMediaExpiry(raw);
  const video = fieldFromRawUrl(raw.videoUrl, 'video', fallbackExpiry);
  const thumbnail = fieldFromRawUrl(raw.coverUrl || raw.displayUrl, 'thumbnail', fallbackExpiry);
  const children = Array.isArray(raw.childPosts)
    ? raw.childPosts
    : (Array.isArray(raw.images) ? raw.images : []);
  const carousel = children.map((child, index) => {
    if (child == null) return { ok: false, code: 'carousel_media_missing', role: `carousel:${index}` };
    if (typeof child === 'string') {
      return fieldFromRawUrl(child, `carousel:${index}`, fallbackExpiry)
        || { ok: false, code: 'carousel_media_missing', role: `carousel:${index}` };
    }
    const videoChild = child.videoUrl
      ? fieldFromRawUrl(child.videoUrl, `carousel:${index}:video`, fallbackExpiry)
      : null;
    if (videoChild) return videoChild;
    const image = child.displayUrl || child.coverUrl || child.thumbnailUrl || child.imageUrl || child.url;
    return fieldFromRawUrl(image, `carousel:${index}`, fallbackExpiry)
      || { ok: false, code: 'carousel_media_missing', role: `carousel:${index}` };
  });
  return {
    video,
    thumbnail,
    carousel,
    slidesCount: Number.isFinite(Number(raw.slidesCount)) ? Number(raw.slidesCount) : null,
    mediaUrlsExpireAt: fallbackExpiry,
  };
}

function extractProviderMediaReferences(content = {}) {
  const video = referenceFromField(content.videoUrl, 'video');
  const thumbnail = referenceFromField(content.thumbnailUrl, 'thumbnail');
  const children = Array.isArray(content.childPosts) ? content.childPosts : [];
  const carousel = children.map((child, index) => {
    const image = child && (child.displayUrl || child.thumbnailUrl || child.imageUrl || child.videoUrl);
    if (!image) return { ok: false, code: 'carousel_media_missing', role: `carousel:${index}` };
    if (typeof image === 'object') return referenceFromField(image, `carousel:${index}`);
    return referenceFromField({ value: image, availability: 'present' }, `carousel:${index}`);
  }).filter(Boolean);
  return {
    platformContentId: present(content.platformContentId),
    contentType: present(content.contentType),
    permalink: present(content.contentUrl),
    permalinkIsMedia: false,
    video,
    thumbnail,
    carousel,
    capabilities: {
      videoUrl: Boolean(video && video.ok),
      thumbnailUrl: Boolean(thumbnail && thumbnail.ok),
      carouselChildren: carousel.some((item) => item.ok),
    },
    permanentStorage: 'ephemeral_only',
  };
}

function pruneExpired(now = Date.now()) {
  for (const [key, entry] of ephemeralStore.entries()) {
    if (!entry || entry.expiresAtMs <= now) ephemeralStore.delete(key);
  }
  const directory = handoffDirectory();
  for (const name of fs.readdirSync(directory)) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(directory, name);
    try {
      const entry = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!entry || entry.expiresAtMs <= now) fs.rmSync(file, { force: true });
    } catch {
      fs.rmSync(file, { force: true });
    }
  }
}

function receiptFromEntry(entry) {
  if (!entry) return null;
  return {
    handoffId: entry.handoffId,
    platform: entry.platform,
    platformContentId: entry.platformContentId,
    contentType: entry.contentType || null,
    readyCount: entry.items.length,
    roles: entry.items.map((item) => item.role),
    earliestExpiry: entry.items
      .map((item) => item.expiry)
      .filter(Boolean)
      .sort()[0] || null,
    expiresAt: new Date(entry.expiresAtMs).toISOString(),
    temporary: true,
    permanentStorage: false,
  };
}

async function storeEphemeralItems(identity, items, options = {}) {
  pruneExpired();
  const platform = identity.platform || 'instagram';
  const platformContentId = String(identity.platformContentId || '').trim();
  if (!platformContentId) return { ok: false, code: 'content_identity_required', receipt: null };
  const ready = (items || []).filter((item) => item && item.ok && item.url && item.expired !== true);
  if (!ready.length) {
    if (!options.sourceAccountId && !options.guardContent) {
      ephemeralStore.delete(handoffKey(platform, platformContentId));
      deleteHandoffFile(platform, platformContentId);
      try {
        const { discardDurableHandoff } = require('./durableHandoff');
        await discardDurableHandoff(platform, platformContentId);
      } catch { /* ignore */ }
    }
    return {
      ok: false,
      code: 'media_reference_missing',
      receipt: {
        handoffId: null,
        platform,
        platformContentId,
        contentType: identity.contentType || null,
        readyCount: 0,
        roles: [],
        earliestExpiry: null,
        expiresAt: null,
        temporary: true,
        permanentStorage: false,
        actorSupplied: Boolean(identity.actorSupplied),
      },
    };
  }
  const ttlMs = Math.max(60 * 1000, Number(options.ttlMs) || DEFAULT_TTL_MS);
  const entry = {
    handoffId: randomUUID().replace(/-/g, ''),
    platform,
    platformContentId,
    contentType: identity.contentType || null,
    contentId: identity.contentId || null,
    createdAtMs: Date.now(),
    expiresAtMs: Date.now() + ttlMs,
    items: ready.map((item) => ({
      role: item.role,
      url: item.url,
      redacted: item.redacted,
      expiry: item.expiry || null,
    })),
  };
  let durable;
  try {
    const { persistDurableHandoff } = require('./durableHandoff');
    const persist = (session) => persistDurableHandoff(entry, { ...options, session });
    if (options.sourceAccountId) durable = await withAccountWrite(options.sourceAccountId, persist, { allowArchived: true });
    else if (options.guardContent) durable = await withContentWrite(entry.contentId, persist);
    else durable = await persist(null);
  } catch (error) {
    if (options.sourceAccountId || options.guardContent) {
      return { ok: false, code: error.code || 'durable_persist_failed', receipt: null };
    }
    durable = { ok: false, durable: false, code: error.code || 'durable_persist_failed' };
  }
  if (!durable) return { ok: false, code: 'account_unavailable', receipt: null };
  ephemeralStore.set(handoffKey(platform, platformContentId), entry);
  writeHandoffFile(entry);
  const receipt = receiptFromEntry(entry);
  receipt.durable = durable.ok === true;
  receipt.durableCode = durable.code || null;
  return {
    ok: true,
    code: durable.ok ? 'ephemeral_and_durable_media_captured' : 'ephemeral_media_captured',
    receipt,
    durable,
  };
}

async function captureMediaHandoffFromRaw(raw = {}, identity = {}, options = {}) {
  const platformContentId = String(identity.platformContentId || raw.id || raw.shortCode || '').trim();
  const extracted = extractRawActorMedia(raw);
  const candidates = [];
  if (extracted.video && extracted.video.ok) candidates.push(extracted.video);
  else if (extracted.thumbnail && extracted.thumbnail.ok) candidates.push(extracted.thumbnail);
  for (const slide of extracted.carousel) {
    if (slide && slide.ok) candidates.push(slide);
  }
  const usable = [];
  for (const candidate of candidates) {
    if (candidate.expired === true) continue;
    const validation = await validateMediaUrl(candidate.url, options);
    if (!validation.ok) continue;
    usable.push(candidate);
  }
  const stored = await storeEphemeralItems({
    platform: identity.platform || 'instagram',
    platformContentId,
    contentType: identity.contentType || null,
    contentId: identity.contentId || null,
    actorSupplied: candidates.length > 0,
  }, usable, options);
  if (stored.receipt) {
    stored.receipt.slidesCount = extracted.slidesCount;
    stored.receipt.carouselChildrenCaptured = extracted.carousel.some((item) => item && item.ok);
    const looksLikeCarousel = String(identity.contentType || raw.type || '').toLowerCase().includes('sidecar')
      || String(identity.contentType || raw.type || '').toLowerCase() === 'carousel'
      || (extracted.slidesCount != null && extracted.slidesCount > 1);
    stored.receipt.primaryCarouselGap = Boolean(
      looksLikeCarousel
      && extracted.slidesCount > 0
      && !extracted.carousel.some((item) => item && item.ok)
    );
  }
  return stored;
}

function loadHandoffEntry(platform, platformContentId) {
  const key = handoffKey(platform, platformContentId);
  const memory = ephemeralStore.get(key);
  if (memory) return memory;
  const disk = readHandoffFile(platform, platformContentId);
  if (disk) ephemeralStore.set(key, disk);
  return disk;
}

async function peekMediaHandoff(platform, platformContentId, options = {}) {
  pruneExpired();
  const local = receiptFromEntry(loadHandoffEntry(platform, platformContentId));
  if (local && local.readyCount > 0) {
    local.durable = false;
    return local;
  }
  try {
    const { peekDurableHandoff } = require('./durableHandoff');
    return await peekDurableHandoff(platform, platformContentId, options);
  } catch {
    return null;
  }
}

async function claimMediaHandoff(platform, platformContentId, options = {}) {
  pruneExpired();
  const key = handoffKey(platform, platformContentId);
  const entry = loadHandoffEntry(platform, platformContentId);
  if (entry) {
    if (options.consume !== false) {
      ephemeralStore.delete(key);
      deleteHandoffFile(platform, platformContentId);
    }
    let durableClaim = null;
    if (options.consume !== false) {
      try {
        const { claimDurableHandoff, durableHandoffState } = require('./durableHandoff');
        durableClaim = await claimDurableHandoff(platform, platformContentId, options);
        if (!durableClaim.ok && durableClaim.code === 'media_handoff_missing') {
          // The local copy must not bypass an Atlas claim held by another invocation, or a consumed handoff.
          const state = await durableHandoffState(platform, platformContentId, options);
          if (state && (state.status === 'consumed' || (state.status === 'claimed' && state.leaseLive))) {
            return {
              ok: false,
              code: state.status === 'consumed' ? 'media_handoff_already_consumed' : 'media_handoff_claimed_elsewhere',
              acquire: false,
              items: [],
            };
          }
        }
      } catch { /* local claim still usable */ }
    }
    return {
      ok: true,
      code: durableClaim && durableClaim.ok ? 'ephemeral_and_durable_media_claimed' : 'ephemeral_media_claimed',
      acquire: false,
      downloads: false,
      durable: Boolean(durableClaim && durableClaim.ok),
      claimToken: durableClaim && durableClaim.claimToken ? durableClaim.claimToken : null,
      handoffId: entry.handoffId,
      platform: entry.platform,
      platformContentId: entry.platformContentId,
      contentType: entry.contentType,
      // Claimed URLs stay in-process only for the authorized download job. Do not log.
      items: entry.items.map((item) => ({
        role: item.role,
        url: item.url,
        expiry: item.expiry,
        redacted: item.redacted,
      })),
      receipt: receiptFromEntry(entry),
    };
  }

  try {
    const { claimDurableHandoff } = require('./durableHandoff');
    return await claimDurableHandoff(platform, platformContentId, options);
  } catch (error) {
    return { ok: false, code: error.code || 'media_handoff_missing', acquire: false, items: [] };
  }
}

async function discardMediaHandoff(platform, platformContentId) {
  ephemeralStore.delete(handoffKey(platform, platformContentId));
  deleteHandoffFile(platform, platformContentId);
  try {
    const { discardDurableHandoff } = require('./durableHandoff');
    await discardDurableHandoff(platform, platformContentId);
  } catch { /* ignore */ }
  return true;
}

function clearLocalMediaHandoffsForTests() {
  ephemeralStore.clear();
  const directory = handoffDirectory();
  for (const name of fs.readdirSync(directory)) {
    if (name.endsWith('.json')) fs.rmSync(path.join(directory, name), { force: true });
  }
}

async function resetMediaHandoffsForTests() {
  clearLocalMediaHandoffsForTests();
  try {
    const { resetDurableHandoffsForTests } = require('./durableHandoff');
    await resetDurableHandoffsForTests();
  } catch { /* ignore */ }
}

async function planMediaHandoff(input = {}, options = {}) {
  const storedBlock = bypassReason(input.stored);
  if (storedBlock) {
    return {
      ok: false,
      code: storedBlock,
      acquire: false,
      reason: 'already_finalized',
      references: null,
    };
  }
  if (input.rawProviderItem) {
    const captured = await captureMediaHandoffFromRaw(input.rawProviderItem, {
      platform: input.platform || 'instagram',
      platformContentId: input.platformContentId
        || (input.providerContent && present(input.providerContent.platformContentId))
        || input.rawProviderItem.id
        || input.rawProviderItem.shortCode,
      contentType: input.contentType || present(input.providerContent && input.providerContent.contentType),
    }, options);
    if (!captured.ok) {
      return {
        ok: false,
        code: captured.code,
        acquire: false,
        references: null,
        receipt: captured.receipt,
        missingCapability: 'raw_provider_item_lacks_usable_media_reference',
      };
    }
    const claimed = await claimMediaHandoff(
      captured.receipt.platform,
      captured.receipt.platformContentId,
      { consume: false }
    );
    return {
      ok: true,
      code: 'ephemeral_media_ready',
      acquire: false,
      downloads: false,
      syncIndependent: true,
      references: {
        platformContentId: captured.receipt.platformContentId,
        contentType: captured.receipt.contentType,
        permalinkIsMedia: false,
        items: claimed.items.map((item) => ({
          role: item.role,
          ok: true,
          code: null,
          redacted: item.redacted,
          expiry: item.expiry || null,
        })),
        readyCount: claimed.items.length,
      },
      ephemeralUrls: claimed.items.map((item) => ({ role: item.role, url: item.url, expiry: item.expiry || null })),
      receipt: captured.receipt,
    };
  }
  const references = extractProviderMediaReferences(input.providerContent || {});
  if (isInstagramPermalink(references.permalink || '')) {
    references.permalinkIsMedia = false;
  }
  const candidates = [];
  if (references.video && references.video.ok) candidates.push(references.video);
  else if (references.thumbnail && references.thumbnail.ok) candidates.push(references.thumbnail);
  for (const slide of references.carousel) {
    if (slide.ok) candidates.push(slide);
  }
  if (!candidates.length) {
    return {
      ok: false,
      code: 'media_reference_missing',
      acquire: false,
      references: {
        ...references,
        video: references.video && { ...references.video, url: undefined },
        thumbnail: references.thumbnail && { ...references.thumbnail, url: undefined },
        carousel: references.carousel.map((item) => ({ ...item, url: undefined })),
      },
      missingCapability: !references.capabilities.videoUrl
        ? 'provider_result_videoUrl_removed_before_persistence_or_absent'
        : 'no_permitted_media_reference',
    };
  }
  const usable = [];
  for (const candidate of candidates) {
    if (candidate.expired === true) {
      usable.push({ role: candidate.role, ok: false, code: 'media_reference_expired', redacted: candidate.redacted });
      continue;
    }
    const validation = await validateMediaUrl(candidate.url, options);
    usable.push({
      role: candidate.role,
      ok: validation.ok,
      code: validation.ok ? null : validation.code,
      redacted: candidate.redacted,
      expiry: candidate.expiry,
      url: validation.ok ? candidate.url : undefined,
    });
  }
  const ready = usable.filter((item) => item.ok);
  if (ready.length && references.platformContentId) {
    await storeEphemeralItems({
      platform: 'instagram',
      platformContentId: references.platformContentId,
      contentType: references.contentType,
      actorSupplied: true,
    }, ready, options);
  }
  return {
    ok: ready.length > 0,
    code: ready.length ? 'ephemeral_media_ready' : (usable[0] && usable[0].code) || 'media_reference_unusable',
    acquire: false,
    downloads: false,
    syncIndependent: true,
    references: {
      platformContentId: references.platformContentId,
      contentType: references.contentType,
      permalinkIsMedia: false,
      items: usable.map((item) => ({
        role: item.role,
        ok: item.ok,
        code: item.code || null,
        redacted: item.redacted,
        expiry: item.expiry || null,
      })),
      readyCount: ready.length,
    },
    ephemeralUrls: ready.map((item) => ({ role: item.role, url: item.url, expiry: item.expiry || null })),
  };
}

module.exports = {
  DEFAULT_TTL_MS,
  redactUrl,
  extractRawActorMedia,
  extractProviderMediaReferences,
  captureMediaHandoffFromRaw,
  peekMediaHandoff,
  claimMediaHandoff,
  discardMediaHandoff,
  clearLocalMediaHandoffsForTests,
  resetMediaHandoffsForTests,
  planMediaHandoff,
};
