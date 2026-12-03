'use strict';

const {
  CLASSIFICATION_OUTCOMES,
  OUTPUT_SCHEMA_VERSION,
  PRESENTATION_STYLES,
  PROMOTIONAL_INTENTS,
  TAXONOMY_VERSION,
  UNCLASSIFIED,
  isAssignableGenre,
  isGenreId,
} = require('./taxonomy');
const { PROMPT_VERSION } = require('./prompt');
const { presentIds } = require('./evidence');

const MAX_EXPLANATION = 600;
const MAX_SECONDARY = 3;
const MAX_INDICATORS = 8;

const REQUIRED = [
  'schemaVersion',
  'taxonomyVersion',
  'promptVersion',
  'modelId',
  'status',
  'primaryGenre',
  'secondaryGenres',
  'presentationStyle',
  'promotionalIntent',
  'sponsorshipIndicators',
  'explanation',
  'evidenceReferences',
  'abstained',
];

function parseClassification(text) {
  if (typeof text !== 'string' || !text.trim()) return { ok: false, errors: ['invalid_json'] };
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    return { ok: false, errors: ['invalid_json'] };
  }
  return validateClassification(payload);
}

function validateClassification(payload, evidence) {
  const errors = [];
  if (payload == null || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, errors: ['payload_not_object'] };
  }
  for (const key of REQUIRED) {
    if (!Object.prototype.hasOwnProperty.call(payload, key)) errors.push(`missing_${key}`);
  }
  for (const key of Object.keys(payload)) {
    if (!REQUIRED.includes(key) && key !== 'modelConfidence') errors.push(`unknown_field_${key}`);
  }
  if (payload.schemaVersion !== OUTPUT_SCHEMA_VERSION) errors.push('schema_version');
  if (payload.taxonomyVersion !== TAXONOMY_VERSION) errors.push('taxonomy_version');
  if (payload.promptVersion !== PROMPT_VERSION) errors.push('prompt_version');
  if (typeof payload.modelId !== 'string' || !payload.modelId || payload.modelId.length > 80) errors.push('model_id');
  if (!CLASSIFICATION_OUTCOMES.includes(payload.status)) errors.push('status');
  if (!isGenreId(payload.primaryGenre) && payload.primaryGenre !== UNCLASSIFIED.id) errors.push('primary_genre');
  if (!Array.isArray(payload.secondaryGenres) || payload.secondaryGenres.length > MAX_SECONDARY) errors.push('secondary_genres');
  else {
    const seen = new Set();
    for (const id of payload.secondaryGenres) {
      if (!isAssignableGenre(id) || id === payload.primaryGenre || seen.has(id)) errors.push('secondary_genres');
      seen.add(id);
    }
  }
  if (!PRESENTATION_STYLES.includes(payload.presentationStyle)) errors.push('presentation_style');
  if (!PROMOTIONAL_INTENTS.includes(payload.promotionalIntent)) errors.push('promotional_intent');
  if (!Array.isArray(payload.sponsorshipIndicators) || payload.sponsorshipIndicators.length > MAX_INDICATORS) {
    errors.push('sponsorship_indicators');
  } else if (payload.sponsorshipIndicators.some((item) => typeof item !== 'string' || item.length > 80)) {
    errors.push('sponsorship_indicators');
  }
  if (typeof payload.explanation !== 'string' || !payload.explanation.trim() || payload.explanation.length > MAX_EXPLANATION) {
    errors.push('explanation');
  }
  if (typeof payload.abstained !== 'boolean') errors.push('abstained');
  if (!Array.isArray(payload.evidenceReferences)) errors.push('evidence_references');
  else if (evidence) {
    const allowed = presentIds(evidence);
    for (const reference of payload.evidenceReferences) {
      if (!reference || typeof reference.id !== 'string' || !allowed.has(reference.id)) errors.push('unsupported_evidence');
    }
    const claimed = new Set(payload.evidenceReferences.map((reference) => reference && reference.kind).filter(Boolean));
    const visualClaim = ['image', 'frame', 'scene', 'visual_context'].some((kind) => claimed.has(kind));
    const audioClaim = ['spoken', 'transcript', 'audio_context'].some((kind) => claimed.has(kind));
    if (visualClaim && evidence.mode !== 'visual' && evidence.mode !== 'multimodal') errors.push('visual_claim_without_evidence');
    if (audioClaim && evidence.mode !== 'audio_text' && evidence.mode !== 'multimodal') errors.push('audio_claim_without_evidence');
  }
  if (payload.status === 'insufficient_evidence' || payload.abstained === true) {
    if (payload.primaryGenre !== UNCLASSIFIED.id || (payload.secondaryGenres || []).length > 0 || payload.abstained !== true || payload.status !== 'insufficient_evidence') {
      errors.push('inconsistent_abstention');
    }
  }
  if (payload.status === 'classified') {
    if (payload.primaryGenre === UNCLASSIFIED.id || payload.abstained !== false) errors.push('inconsistent_classification');
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'modelConfidence')) {
    const confidence = payload.modelConfidence;
    if (!(confidence === null || (typeof confidence === 'number' && confidence >= 0 && confidence <= 1))) {
      errors.push('model_confidence');
    }
  }
  return { ok: errors.length === 0, errors: [...new Set(errors)] };
}

module.exports = {
  MAX_EXPLANATION,
  MAX_SECONDARY,
  parseClassification,
  validateClassification,
};
