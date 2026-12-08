'use strict';

const UgcContentClassification = require('../../../models/UgcContentClassification');
const {
  CONTENT_FORMATS,
  CONTENT_INTENTS,
  UNCLASSIFIED,
  isAssignableGenre,
} = require('./taxonomy');

function failure(code, message) {
  return { ok: false, code, message };
}

function normalizeSecondary(primary, secondary) {
  if (!Array.isArray(secondary) || secondary.length > 3) return null;
  const unique = [];
  for (const id of secondary) {
    if (!isAssignableGenre(id) || id === primary || unique.includes(id)) return null;
    unique.push(id);
  }
  return unique;
}

function clipString(value, max) {
  if (value == null) return null;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, max);
}

function clipStringList(value, maxItems, maxLen) {
  if (value == null) return null;
  if (!Array.isArray(value)) return undefined;
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') return undefined;
    const trimmed = item.trim();
    if (!trimmed) continue;
    out.push(trimmed.slice(0, maxLen));
    if (out.length >= maxItems) break;
  }
  return out;
}

function applyIntelligenceEdits(row, input) {
  const edits = {};
  if (Object.prototype.hasOwnProperty.call(input, 'detailedGenre')) {
    const next = clipString(input.detailedGenre, 100);
    if (next === undefined) return failure('invalid_intelligence', 'detailedGenre must be a string or null.');
    row.detailedGenre = next;
    edits.detailedGenre = next;
  }
  if (Object.prototype.hasOwnProperty.call(input, 'subgenre')) {
    const next = clipString(input.subgenre, 100);
    if (next === undefined) return failure('invalid_intelligence', 'subgenre must be a string or null.');
    row.subgenre = next;
    edits.subgenre = next;
  }
  if (Object.prototype.hasOwnProperty.call(input, 'contentTitle')) {
    const next = clipString(input.contentTitle, 100);
    if (next === undefined) return failure('invalid_intelligence', 'contentTitle must be a string or null.');
    row.contentTitle = next;
    edits.contentTitle = next;
  }
  if (Object.prototype.hasOwnProperty.call(input, 'contentSummary')) {
    const next = clipString(input.contentSummary, 800);
    if (next === undefined) return failure('invalid_intelligence', 'contentSummary must be a string or null.');
    row.contentSummary = next;
    edits.contentSummary = next;
  }
  if (Object.prototype.hasOwnProperty.call(input, 'topics')) {
    const next = clipStringList(input.topics, 8, 40);
    if (next === undefined) return failure('invalid_intelligence', 'topics must be a string array.');
    row.topics = next;
    edits.topics = next;
  }
  if (Object.prototype.hasOwnProperty.call(input, 'contentFormat')) {
    const next = clipString(input.contentFormat, 40);
    if (next === undefined) return failure('invalid_intelligence', 'contentFormat must be a string or null.');
    if (next !== null && !CONTENT_FORMATS.includes(next)) {
      return failure('invalid_intelligence', 'contentFormat is not in the allowed set.');
    }
    row.contentFormat = next;
    edits.contentFormat = next;
  }
  if (Object.prototype.hasOwnProperty.call(input, 'contentIntent')) {
    const next = clipString(input.contentIntent, 40);
    if (next === undefined) return failure('invalid_intelligence', 'contentIntent must be a string or null.');
    if (next !== null && !CONTENT_INTENTS.includes(next)) {
      return failure('invalid_intelligence', 'contentIntent is not in the allowed set.');
    }
    row.contentIntent = next;
    edits.contentIntent = next;
  }
  if (Object.prototype.hasOwnProperty.call(input, 'languages')) {
    const next = clipStringList(input.languages, 4, 40);
    if (next === undefined) return failure('invalid_intelligence', 'languages must be a string array.');
    row.languages = next;
    row.language = next.length ? next[0] : null;
    edits.languages = next;
    edits.language = row.language;
  }
  return { ok: true, edits };
}

async function reviewClassification(input = {}) {
  if (!input.reviewerId || typeof input.reviewerId !== 'string') return failure('reviewer_required', 'A reviewer identity is required.');
  const row = await UgcContentClassification.findById(input.classificationId);
  if (!row) return failure('not_found', 'The classification is not available.');
  const at = input.now || new Date();
  if (row.platform === 'youtube') {
    const { readYouTubeGenreCapabilities } = require('../policy/capabilities');
    const { isExpired } = require('../policy/retention');
    const Content = require('../../../models/UgcContent');
    const content = await Content.findById(row.contentId).select('lastObservedAt').lean();
    if (!(await readYouTubeGenreCapabilities(process.env, at)).classification
      || !content?.lastObservedAt || isExpired(content.lastObservedAt, at, 'metadata')) {
      return failure('youtube_categorization_unavailable', 'YouTube review requires recorded approval and current metadata.');
    }
  }
  const original = row.modelOutput;
  let primary = row.primaryGenre;
  let secondary = row.secondaryGenres;
  let intelligenceEdits = {};
  if (input.action === 'approve') {
    row.reviewStatus = 'approved';
    row.reviewRequired = false;
    row.locked = true;
  } else if (input.action === 'correct') {
    if (!isAssignableGenre(input.primaryGenre)) return failure('invalid_genre', 'The corrected primary genre is not in the taxonomy.');
    const nextSecondary = normalizeSecondary(input.primaryGenre, input.secondaryGenres || []);
    if (!nextSecondary) return failure('invalid_genre', 'The corrected secondary genres are not valid.');
    primary = input.primaryGenre;
    secondary = nextSecondary;
    row.primaryGenre = primary;
    row.secondaryGenres = secondary;
    const applied = applyIntelligenceEdits(row, input);
    if (!applied.ok) return applied;
    intelligenceEdits = applied.edits;
    row.status = 'classified';
    row.reviewStatus = 'corrected';
    row.reviewRequired = false;
    row.locked = true;
  } else if (input.action === 'insufficient' || input.action === 'unclassified') {
    primary = UNCLASSIFIED.id;
    secondary = [];
    row.primaryGenre = primary;
    row.secondaryGenres = secondary;
    row.status = 'insufficient_evidence';
    row.reviewStatus = 'insufficient';
    row.reviewRequired = true;
    row.locked = true;
  } else if (input.action === 'reject') {
    row.status = 'review_required';
    row.reviewStatus = 'rejected';
    row.reviewRequired = true;
    row.locked = true;
  } else {
    return failure('invalid_review', 'The review action is not supported.');
  }
  row.modelOutput = original;
  row.corrections.push({
    action: input.action,
    reviewerId: input.reviewerId,
    at,
    primaryGenre: primary,
    secondaryGenres: secondary,
    note: typeof input.note === 'string' ? input.note.slice(0, 300) : null,
    intelligence: Object.keys(intelligenceEdits).length ? intelligenceEdits : undefined,
  });
  row.markModified('modelOutput');
  row.markModified('corrections');
  await row.save();
  return { ok: true, classification: row.toObject() };
}

module.exports = { reviewClassification };
