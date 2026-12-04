'use strict';

/**
 * Historical permalink reconciliation.
 *
 * planReconciliation is read only and is what operators run first (dry run).
 * applyReconciliation writes only the permalink fields and only for records
 * that still match the state the plan was built from.
 *
 * Recovery sources, in order:
 *   1. The record's own stored value, canonicalized (never replaced).
 *   2. A link already present in a stored provider execution dataset for the
 *      same platform content id (previously authorized data, no new run).
 *   3. A link rebuilt from a verified shortcode, media id or video id.
 *   4. Otherwise the record is marked unavailable. Nothing is fabricated.
 *
 * No provider, Apify, media, transcription or model call is made here, and
 * MongoDB ids are never used to build a link.
 */
const UgcContent = require('../../../models/UgcContent');
const UgcProviderExecution = require('../../../models/UgcProviderExecution');
const { validatePermalink, reconstructPermalink } = require('./index');
const { classifyContent } = require('./audit');

function fieldValue(field) {
  if (typeof field === 'string' && field.trim()) return field.trim();
  if (field && typeof field === 'object' && field.availability === 'present' && field.value != null && field.value !== '') {
    return String(field.value);
  }
  return null;
}

function availabilityMapFor(content, permalinkAvailability) {
  const current = content.fieldAvailability && typeof content.fieldAvailability === 'object' ? content.fieldAvailability : {};
  return { ...current, permalink: permalinkAvailability };
}

async function executionLinks(targets) {
  const byKey = new Map();
  if (!targets.length) return byKey;
  const wanted = new Map();
  for (const content of targets) wanted.set(`${content.platform}:${content.platformContentId}`, content);
  const ids = [...new Set(targets.map((content) => content.platformContentId))];
  const rows = await UgcProviderExecution.aggregate([
    { $match: { 'result.content': { $type: 'array' } } },
    { $project: { platform: 1, createdAt: 1, content: '$result.content' } },
    { $unwind: '$content' },
    {
      $match: {
        $or: [
          { 'content.platformContentId.value': { $in: ids } },
          { 'content.platformContentId': { $in: ids } },
        ],
      },
    },
    { $sort: { createdAt: -1, _id: -1 } },
    {
      $project: {
        platform: 1,
        platformContentId: '$content.platformContentId',
        contentUrl: '$content.contentUrl',
      },
    },
  ]);
  for (const row of rows) {
    const platformContentId = fieldValue(row.platformContentId);
    const url = fieldValue(row.contentUrl);
    if (!platformContentId || !url) continue;
    const key = `${row.platform}:${platformContentId}`;
    if (!wanted.has(key) || byKey.has(key)) continue;
    byKey.set(key, url);
  }
  return byKey;
}

function snapshotOf(content) {
  const metric = content.permalink;
  return {
    availability: metric && metric.availability ? metric.availability : 'missing',
    value: metric && metric.availability === 'present' ? metric.value : null,
    source: content.permalinkSource || null,
  };
}

function decide(content, verdict, datasetUrl) {
  const context = { platform: content.platform, platformContentId: content.platformContentId };
  const from = snapshotOf(content);
  const base = {
    contentId: String(content._id),
    platform: content.platform,
    platformContentId: content.platformContentId,
    contentType: content.contentTypeAvailability === 'present' && content.contentType ? content.contentType : 'unknown',
    from,
  };
  if (verdict.status === 'valid') {
    const checked = validatePermalink(from.value, context);
    if (checked.url === from.value) return null;
    return { ...base, action: 'canonicalize', source: content.permalinkSource || null, to: { availability: 'present', value: checked.url }, reason: verdict.reason };
  }
  if (datasetUrl) {
    const checked = validatePermalink(datasetUrl, context);
    if (checked.ok) {
      return { ...base, action: 'restore_from_execution_dataset', source: 'execution_dataset', to: { availability: 'present', value: checked.url }, reason: verdict.reason };
    }
  }
  const rebuilt = reconstructPermalink({
    platform: content.platform,
    platformContentId: content.platformContentId,
    contentType: content.contentType,
  });
  if (rebuilt) {
    const checked = validatePermalink(rebuilt.url, context);
    if (checked.ok) {
      return { ...base, action: 'rebuild_from_identifier', source: rebuilt.source, to: { availability: 'present', value: checked.url }, reason: verdict.reason };
    }
  }
  if (from.availability !== 'present' && content.permalinkSource === 'unavailable') return null;
  return { ...base, action: 'mark_unavailable', source: 'unavailable', to: { availability: 'missing', value: null }, reason: verdict.reason };
}

async function planReconciliation() {
  const contents = await UgcContent.find({})
    .select('platform platformContentId contentType contentTypeAvailability permalink permalinkSource fieldAvailability')
    .lean();
  const verdicts = contents.map((content) => ({ content, verdict: classifyContent(content) }));
  const needing = verdicts.filter((row) => row.verdict.status !== 'valid').map((row) => row.content);
  const datasetLinks = await executionLinks(needing);
  const actions = [];
  for (const { content, verdict } of verdicts) {
    const datasetUrl = datasetLinks.get(`${content.platform}:${content.platformContentId}`) || null;
    const decision = decide(content, verdict, datasetUrl);
    if (decision) actions.push(decision);
  }
  const counts = { total: contents.length, alreadyValid: 0, needsAction: actions.length };
  counts.alreadyValid = verdicts.filter((row) => row.verdict.status === 'valid').length - actions.filter((row) => row.action === 'canonicalize').length;
  const byAction = {};
  for (const row of actions) byAction[row.action] = (byAction[row.action] || 0) + 1;
  const before = { valid: 0, missing: 0, invalid: 0 };
  for (const { verdict } of verdicts) before[verdict.status] += 1;
  return {
    ok: true,
    dryRun: true,
    generatedAt: new Date().toISOString(),
    providerCalls: 0,
    counts,
    before,
    byAction,
    projectedValidAfterApply: Math.min(contents.length, before.valid + actions.filter((row) => row.action === 'restore_from_execution_dataset' || row.action === 'rebuild_from_identifier').length),
    unrecoverable: actions.filter((row) => row.action === 'mark_unavailable').length,
    actions,
  };
}

async function applyReconciliation(plan, options = {}) {
  if (!plan || !Array.isArray(plan.actions)) return { ok: false, code: 'invalid_plan' };
  if (options.confirm !== true) return { ok: false, code: 'confirmation_required' };
  const now = options.now instanceof Date ? options.now : new Date();
  const outcome = { updated: 0, skippedChanged: 0, skippedUnsafe: 0, byAction: {} };
  for (const action of plan.actions) {
    const content = await UgcContent.findById(action.contentId).select('platform platformContentId permalink permalinkSource fieldAvailability').lean();
    if (!content) { outcome.skippedChanged += 1; continue; }
    const current = snapshotOf(content);
    // Only act on the exact state the plan was built from.
    if (current.availability !== action.from.availability || current.value !== action.from.value) {
      outcome.skippedChanged += 1;
      continue;
    }
    let permalink;
    if (action.to.availability === 'present') {
      const checked = validatePermalink(action.to.value, { platform: content.platform, platformContentId: content.platformContentId });
      if (!checked.ok) { outcome.skippedUnsafe += 1; continue; }
      permalink = { value: checked.url, availability: 'present' };
    } else {
      if (current.availability === 'present' && validatePermalink(current.value, { platform: content.platform, platformContentId: content.platformContentId }).ok) {
        // Never blank a link that is usable.
        outcome.skippedUnsafe += 1;
        continue;
      }
      permalink = { value: null, availability: 'missing' };
    }
    const filter = { _id: content._id, 'permalink.availability': current.availability };
    if (current.availability === 'present') filter['permalink.value'] = current.value;
    const result = await UgcContent.updateOne(filter, {
      $set: {
        permalink,
        permalinkSource: action.source,
        permalinkReconciledAt: now,
        fieldAvailability: availabilityMapFor(content, permalink.availability),
      },
    });
    if (result.modifiedCount === 1) {
      outcome.updated += 1;
      outcome.byAction[action.action] = (outcome.byAction[action.action] || 0) + 1;
    } else {
      outcome.skippedChanged += 1;
    }
  }
  return { ok: true, providerCalls: 0, ...outcome };
}

module.exports = { planReconciliation, applyReconciliation };
