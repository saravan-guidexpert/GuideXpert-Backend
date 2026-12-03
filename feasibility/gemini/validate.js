'use strict';

const {
  TAXONOMY_VERSION,
  SCHEMA_VERSION,
  GENRES,
  ANALYSIS_MODES,
  AUDIO_AVAILABILITY,
  STATUSES,
} = require('./taxonomy');

const REQUIRED = [
  'schemaVersion',
  'taxonomyVersion',
  'modelId',
  'primaryGenre',
  'secondaryGenres',
  'contentTopics',
  'spokenLanguages',
  'summary',
  'evidence',
  'analysisMode',
  'audioAvailability',
  'uncertaintyReason',
  'status',
];

function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function validateClassification(payload) {
  const errors = [];
  if (payload == null || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, errors: ['payload_not_object'] };
  }
  const keys = Object.keys(payload);
  for (const key of REQUIRED) {
    if (!Object.prototype.hasOwnProperty.call(payload, key)) errors.push(`missing_${key}`);
  }
  for (const key of keys) {
    if (!REQUIRED.includes(key) && key !== 'modelConfidence') errors.push(`unknown_field_${key}`);
  }
  if (payload.schemaVersion !== SCHEMA_VERSION) errors.push('schema_version');
  if (payload.taxonomyVersion !== TAXONOMY_VERSION) errors.push('taxonomy_version');
  if (typeof payload.modelId !== 'string' || !payload.modelId) errors.push('model_id');
  if (!GENRES.includes(payload.primaryGenre)) errors.push('unknown_genre');
  if (!isStringArray(payload.secondaryGenres) || payload.secondaryGenres.some((genre) => !GENRES.includes(genre))) {
    errors.push('secondary_genres');
  }
  if (!isStringArray(payload.contentTopics)) errors.push('content_topics');
  if (!isStringArray(payload.spokenLanguages)) errors.push('spoken_languages');
  if (typeof payload.summary !== 'string') errors.push('summary');
  if (!Array.isArray(payload.evidence)) errors.push('evidence');
  else {
    payload.evidence.forEach((item, index) => {
      if (item == null || typeof item !== 'object') {
        errors.push(`evidence_${index}`);
        return;
      }
      if (typeof item.observation !== 'string' || !item.observation) errors.push(`evidence_${index}_observation`);
      for (const stamp of ['startSeconds', 'endSeconds']) {
        const value = item[stamp];
        if (!(typeof value === 'number' || value === null)) errors.push(`evidence_${index}_${stamp}`);
      }
    });
  }
  if (!ANALYSIS_MODES.includes(payload.analysisMode)) errors.push('analysis_mode');
  if (!AUDIO_AVAILABILITY.includes(payload.audioAvailability)) errors.push('audio_availability');
  if (!(payload.uncertaintyReason === null || typeof payload.uncertaintyReason === 'string')) {
    errors.push('uncertainty_reason');
  }
  if (!STATUSES.includes(payload.status)) errors.push('status');
  if (payload.status === 'insufficient_evidence' && payload.primaryGenre !== 'Unknown or insufficient evidence') {
    errors.push('forced_genre');
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'modelConfidence')) {
    const confidence = payload.modelConfidence;
    if (!(confidence === null || (typeof confidence === 'number' && confidence >= 0 && confidence <= 1))) {
      errors.push('model_confidence');
    }
  }
  return { ok: errors.length === 0, errors };
}

function parseClassification(text) {
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    return { ok: false, errors: ['invalid_json'] };
  }
  return validateClassification(payload);
}

module.exports = { validateClassification, parseClassification };
