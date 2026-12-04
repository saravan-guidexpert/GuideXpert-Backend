'use strict';

/**
 * Read-only permalink coverage audit over stored ugc_content.
 *
 * Reads content, associations, creators and accounts. Writes nothing, calls no
 * provider and never prints captions, media references or credentials.
 */
const UgcContent = require('../../../models/UgcContent');
const UgcContentAssociation = require('../../../models/UgcContentAssociation');
const UgcCreator = require('../../../models/UgcCreator');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const { validatePermalink, instagramShortcodeFromMediaId } = require('./index');

function emptyCounts() {
  return { total: 0, valid: 0, missing: 0, invalid: 0 };
}

function percent(counts) {
  return counts.total ? Math.round((counts.valid / counts.total) * 1000) / 10 : null;
}

function withPercent(row) {
  return { ...row, coveragePercent: percent(row) };
}

/**
 * valid   - a present permalink that validates for this exact item.
 * missing - no permalink is stored (any non-present availability).
 * invalid - a permalink is stored as present but is unsafe, malformed or
 *           points at a different item.
 */
function classifyContent(content) {
  const metric = content && content.permalink;
  if (!metric || metric.availability !== 'present') {
    return { status: 'missing', reason: metric && metric.availability ? metric.availability : 'no_field' };
  }
  const checked = validatePermalink(metric.value, {
    platform: content.platform,
    platformContentId: content.platformContentId,
  });
  if (!checked.ok) return { status: 'invalid', reason: checked.code };
  const canonical = checked.url === metric.value;
  return { status: 'valid', reason: canonical ? null : 'not_canonical_form', kind: checked.kind, code: checked.code };
}

function bump(counts, status) {
  counts.total += 1;
  counts[status] += 1;
}

function sortedRows(map, keyOrder) {
  return [...map.values()].sort(keyOrder);
}

async function auditPermalinks(options = {}) {
  const includeRecords = options.includeRecords === true;
  const contents = await UgcContent.find({})
    .select('platform platformContentId contentType contentTypeAvailability permalink permalinkSource')
    .lean();
  const verdicts = new Map();
  const totals = emptyCounts();
  const reasons = {};
  const sources = {};
  const byPlatformType = new Map();
  const derivation = { checked: 0, matches: 0, mismatches: 0 };
  const records = [];

  for (const content of contents) {
    const verdict = classifyContent(content);
    verdicts.set(String(content._id), verdict);
    bump(totals, verdict.status);
    if (verdict.reason) {
      const key = `${verdict.status}:${verdict.reason}`;
      reasons[key] = (reasons[key] || 0) + 1;
    }
    if (verdict.status === 'valid') {
      const source = content.permalinkSource || 'legacy_unlabelled';
      sources[source] = (sources[source] || 0) + 1;
    }
    const type = content.contentTypeAvailability === 'present' && content.contentType ? content.contentType : 'unknown';
    const key = `${content.platform}:${type}`;
    if (!byPlatformType.has(key)) byPlatformType.set(key, { platform: content.platform, contentType: type, ...emptyCounts() });
    bump(byPlatformType.get(key), verdict.status);
    if (content.platform === 'instagram' && verdict.status === 'valid') {
      const derived = instagramShortcodeFromMediaId(content.platformContentId);
      if (derived) {
        derivation.checked += 1;
        if (derived === verdict.code) derivation.matches += 1;
        else derivation.mismatches += 1;
      }
    }
    if (includeRecords) {
      records.push({
        contentId: String(content._id),
        platform: content.platform,
        platformContentId: content.platformContentId,
        contentType: type,
        status: verdict.status,
        reason: verdict.reason,
        permalinkSource: content.permalinkSource || null,
        permalink: content.permalink && content.permalink.availability === 'present' ? content.permalink.value : null,
      });
    }
  }

  const associations = await UgcContentAssociation.find({}).select('contentId creatorId accountId relationship').lean();
  const creators = await UgcCreator.find({}).select('displayName status').lean();
  const accounts = await UgcCreatorAccount.find({}).select('platform handle creatorId status').lean();
  const creatorById = new Map(creators.map((row) => [String(row._id), row]));
  const accountById = new Map(accounts.map((row) => [String(row._id), row]));
  const byCreator = new Map();
  const byAccount = new Map();
  const seenCreatorContent = new Set();
  const seenAccountContent = new Set();
  const associated = new Set();
  for (const association of associations) {
    const contentId = String(association.contentId);
    const verdict = verdicts.get(contentId);
    if (!verdict) continue;
    associated.add(contentId);
    const creatorKey = String(association.creatorId);
    if (!seenCreatorContent.has(`${creatorKey}:${contentId}`)) {
      seenCreatorContent.add(`${creatorKey}:${contentId}`);
      if (!byCreator.has(creatorKey)) {
        const creator = creatorById.get(creatorKey);
        byCreator.set(creatorKey, {
          creatorId: creatorKey,
          displayName: creator ? creator.displayName : null,
          status: creator ? creator.status : 'unknown',
          ...emptyCounts(),
          collaboratorTotal: 0,
        });
      }
      const row = byCreator.get(creatorKey);
      bump(row, verdict.status);
      if (association.relationship !== 'owned') row.collaboratorTotal += 1;
    }
    const accountKey = String(association.accountId);
    if (!seenAccountContent.has(`${accountKey}:${contentId}`)) {
      seenAccountContent.add(`${accountKey}:${contentId}`);
      if (!byAccount.has(accountKey)) {
        const account = accountById.get(accountKey);
        byAccount.set(accountKey, {
          accountId: accountKey,
          creatorId: account ? String(account.creatorId) : null,
          platform: account ? account.platform : null,
          handle: account ? account.handle : null,
          ...emptyCounts(),
        });
      }
      bump(byAccount.get(accountKey), verdict.status);
    }
  }
  const unassociated = emptyCounts();
  for (const [contentId, verdict] of verdicts) {
    if (!associated.has(contentId)) bump(unassociated, verdict.status);
  }

  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    readOnly: true,
    totals: withPercent(totals),
    reasons,
    validBySource: sources,
    byPlatformAndContentType: sortedRows(byPlatformType, (a, b) => `${a.platform}:${a.contentType}`.localeCompare(`${b.platform}:${b.contentType}`)).map(withPercent),
    byCreator: sortedRows(byCreator, (a, b) => String(a.displayName).localeCompare(String(b.displayName))).map(withPercent),
    byAccount: sortedRows(byAccount, (a, b) => `${a.platform}:${a.handle}`.localeCompare(`${b.platform}:${b.handle}`)).map(withPercent),
    unassociated: withPercent(unassociated),
    instagramShortcodeDerivation: derivation,
    ...(includeRecords ? { records } : {}),
  };
}

module.exports = { auditPermalinks, classifyContent };
