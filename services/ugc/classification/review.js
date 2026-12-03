'use strict';

const UgcContentClassification = require('../../../models/UgcContentClassification');
const { UNCLASSIFIED, isAssignableGenre } = require('./taxonomy');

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

async function reviewClassification(input = {}) {
  if (!input.reviewerId || typeof input.reviewerId !== 'string') return failure('reviewer_required', 'A reviewer identity is required.');
  const row = await UgcContentClassification.findById(input.classificationId);
  if (!row) return failure('not_found', 'The classification is not available.');
  const at = input.now || new Date();
  const original = row.modelOutput;
  let primary = row.primaryGenre;
  let secondary = row.secondaryGenres;
  if (input.action === 'approve') {
    row.reviewStatus = 'approved';
    row.locked = true;
  } else if (input.action === 'correct') {
    if (!isAssignableGenre(input.primaryGenre)) return failure('invalid_genre', 'The corrected primary genre is not in the taxonomy.');
    const nextSecondary = normalizeSecondary(input.primaryGenre, input.secondaryGenres || []);
    if (!nextSecondary) return failure('invalid_genre', 'The corrected secondary genres are not valid.');
    primary = input.primaryGenre;
    secondary = nextSecondary;
    row.primaryGenre = primary;
    row.secondaryGenres = secondary;
    row.status = 'classified';
    row.reviewStatus = 'corrected';
    row.locked = true;
  } else if (input.action === 'insufficient') {
    primary = UNCLASSIFIED.id;
    secondary = [];
    row.primaryGenre = primary;
    row.secondaryGenres = secondary;
    row.status = 'insufficient_evidence';
    row.reviewStatus = 'insufficient';
    row.locked = true;
  } else if (input.action === 'reject') {
    row.status = 'review_required';
    row.reviewStatus = 'rejected';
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
  });
  row.markModified('modelOutput');
  await row.save();
  return { ok: true, classification: row.toObject() };
}

module.exports = { reviewClassification };
