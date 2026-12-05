'use strict';

const {
  CLASSIFICATION_OUTCOMES,
  CONTENT_FORMATS,
  CONTENT_INTENTS,
  ACCEPTED_SCHEMA_VERSIONS,
  PRESENTATION_STYLES,
  PROMOTIONAL_INTENTS,
  TAXONOMY_VERSION,
  UNCLASSIFIED,
  isAssignableGenre,
  isGenreId,
} = require('./taxonomy');
const { PROMPT_VERSION } = require('./prompt');
const { presentIds, presentItems, suppliedCoverage, allowedEvidenceTypes } = require('./evidence');

const MAX_EXPLANATION = 600;
const MAX_SECONDARY = 3;
const MAX_INDICATORS = 8;
const MAX_TITLE = 100;
const MAX_DETAILED_GENRE = 100;
const MAX_SUMMARY = 800;
const MAX_TAKEAWAY = 120;
const OPTIONAL = [
  'topics',
  'contentFormat',
  'language',
  'languages',
  'keywords',
  'evidenceTypes',
  'confidenceIndicator',
  'missingEvidence',
  'reviewRequired',
  'contentTitle',
  'detailedGenre',
  'subgenre',
  'contentSummary',
  'contentIntent',
  'keyTakeaways',
  'evidenceCoverage',
];
const CONFIDENCE_INDICATORS = ['insufficient', 'low', 'moderate', 'high'];
const EVIDENCE_TYPE_IDS = ['title', 'caption', 'description', 'hashtag', 'on_screen_text', 'spoken', 'transcript', 'audio_context', 'image', 'frame', 'scene', 'visual_context', 'language', 'metadata_only', 'visual', 'audio_text', 'multimodal'];
const SENSITIVE_ATTRIBUTE = /\b(hindu|muslim|christian|jewish|buddhist|ethnicity|pregnant|diagnosis|years old)\b/i;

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

function compactStringList(value) {
  if (!Array.isArray(value)) return value;
  return value
    .filter((item) => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean);
}

function nullableString(value, maxLength) {
  if (value === null) return true;
  return typeof value === 'string' && value.trim() && value.length <= maxLength;
}

function sanitizeEvidenceCoverage(value) {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return value;
  return {
    caption: value.caption === true,
    frames: value.frames === true,
    slides: value.slides === true,
    transcript: value.transcript === true,
    audio: value.audio === true,
    note: typeof value.note === 'string' ? value.note.trim().slice(0, 200) || null : null,
  };
}

function sanitizeClassification(payload) {
  if (payload == null || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const next = { ...payload };
  if (Object.prototype.hasOwnProperty.call(next, 'topics')) next.topics = compactStringList(next.topics);
  if (Object.prototype.hasOwnProperty.call(next, 'keywords')) next.keywords = compactStringList(next.keywords);
  if (Object.prototype.hasOwnProperty.call(next, 'missingEvidence')) next.missingEvidence = compactStringList(next.missingEvidence);
  if (Object.prototype.hasOwnProperty.call(next, 'evidenceTypes')) next.evidenceTypes = compactStringList(next.evidenceTypes);
  if (Object.prototype.hasOwnProperty.call(next, 'sponsorshipIndicators')) {
    next.sponsorshipIndicators = compactStringList(next.sponsorshipIndicators);
  }
  if (Object.prototype.hasOwnProperty.call(next, 'languages')) next.languages = compactStringList(next.languages);
  if (Object.prototype.hasOwnProperty.call(next, 'keyTakeaways')) next.keyTakeaways = compactStringList(next.keyTakeaways);
  if (Object.prototype.hasOwnProperty.call(next, 'evidenceCoverage')) {
    next.evidenceCoverage = sanitizeEvidenceCoverage(next.evidenceCoverage);
  }
  if (typeof next.contentTitle === 'string') next.contentTitle = next.contentTitle.trim() || null;
  if (typeof next.detailedGenre === 'string') next.detailedGenre = next.detailedGenre.trim() || null;
  if (typeof next.subgenre === 'string') next.subgenre = next.subgenre.trim() || null;
  if (typeof next.contentSummary === 'string') next.contentSummary = next.contentSummary.trim() || null;
  return next;
}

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
  payload = sanitizeClassification(payload);
  if (payload == null || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, errors: ['payload_not_object'] };
  }
  for (const key of REQUIRED) {
    if (!Object.prototype.hasOwnProperty.call(payload, key)) errors.push(`missing_${key}`);
  }
  for (const key of Object.keys(payload)) {
    if (!REQUIRED.includes(key) && key !== 'modelConfidence' && !OPTIONAL.includes(key)) errors.push(`unknown_field_${key}`);
  }
  if (!ACCEPTED_SCHEMA_VERSIONS.includes(payload.schemaVersion)) errors.push('schema_version');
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
      else {
        const item = presentItems(evidence).find((candidate) => candidate.id === reference.id);
        if (item && reference.kind !== item.kind) errors.push('evidence_reference_kind');
      }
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
  if (Object.prototype.hasOwnProperty.call(payload, 'topics') && !stringList(payload.topics, 8, 40)) errors.push('topics');
  if (Object.prototype.hasOwnProperty.call(payload, 'keywords') && !stringList(payload.keywords, 12, 40)) errors.push('keywords');
  if (Object.prototype.hasOwnProperty.call(payload, 'missingEvidence') && !stringList(payload.missingEvidence, 8, 40)) errors.push('missing_evidence');
  if (Object.prototype.hasOwnProperty.call(payload, 'languages') && !stringList(payload.languages, 4, 40)) errors.push('languages');
  if (Object.prototype.hasOwnProperty.call(payload, 'keyTakeaways') && !stringList(payload.keyTakeaways, 5, MAX_TAKEAWAY)) errors.push('key_takeaways');
  if (Object.prototype.hasOwnProperty.call(payload, 'contentFormat') && payload.contentFormat !== null && !CONTENT_FORMATS.includes(payload.contentFormat)) {
    errors.push('content_format');
  }
  if (evidence && payload.contentFormat && evidence.dimensions && evidence.dimensions.contentFormat && evidence.dimensions.contentFormat.availability === 'present' && payload.contentFormat !== evidence.dimensions.contentFormat.value) {
    errors.push('format_conflict');
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'language') && !(payload.language === null || (typeof payload.language === 'string' && payload.language.trim() && payload.language.length <= 40))) {
    errors.push('language');
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'contentTitle') && !nullableString(payload.contentTitle, MAX_TITLE) && payload.contentTitle !== null) {
    errors.push('content_title');
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'detailedGenre') && !nullableString(payload.detailedGenre, MAX_DETAILED_GENRE) && payload.detailedGenre !== null) {
    errors.push('detailed_genre');
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'subgenre') && !nullableString(payload.subgenre, MAX_DETAILED_GENRE) && payload.subgenre !== null) {
    errors.push('subgenre');
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'contentSummary') && !nullableString(payload.contentSummary, MAX_SUMMARY) && payload.contentSummary !== null) {
    errors.push('content_summary');
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'contentIntent') && payload.contentIntent !== null && !CONTENT_INTENTS.includes(payload.contentIntent)) {
    errors.push('content_intent');
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'evidenceCoverage') && payload.evidenceCoverage != null) {
    const coverage = payload.evidenceCoverage;
    if (typeof coverage !== 'object' || Array.isArray(coverage)) errors.push('evidence_coverage');
    else {
      for (const key of ['caption', 'frames', 'slides', 'transcript', 'audio']) {
        if (typeof coverage[key] !== 'boolean') errors.push('evidence_coverage');
      }
      if (evidence) {
        const supplied = suppliedCoverage(evidence);
        for (const key of ['caption', 'frames', 'slides', 'transcript', 'audio']) {
          if (coverage[key] === true && supplied[key] !== true) errors.push('evidence_coverage_unsupported');
        }
      }
      if (!(coverage.note === null || (typeof coverage.note === 'string' && coverage.note.length <= 200))) {
        errors.push('evidence_coverage');
      }
    }
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'confidenceIndicator') && !(payload.confidenceIndicator === null || CONFIDENCE_INDICATORS.includes(payload.confidenceIndicator))) {
    errors.push('confidence_indicator');
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'reviewRequired') && typeof payload.reviewRequired !== 'boolean') errors.push('review_required');
  if (Object.prototype.hasOwnProperty.call(payload, 'evidenceTypes')) {
    if (!Array.isArray(payload.evidenceTypes) || payload.evidenceTypes.length > 16) errors.push('evidence_types');
    else {
      for (const type of payload.evidenceTypes) {
        if (!EVIDENCE_TYPE_IDS.includes(type)) errors.push('evidence_types');
        else if (evidence && type !== evidence.mode) {
          const present = (evidence.items || []).some((item) => item.kind === type && item.availability === 'present');
          if (!present) errors.push('evidence_type');
        }
      }
    }
  }
  const sensitiveSource = [
    ...(payload.topics || []),
    ...(payload.keywords || []),
    ...(payload.keyTakeaways || []),
    payload.contentTitle || '',
    payload.contentSummary || '',
    payload.detailedGenre || '',
    payload.subgenre || '',
  ].join(' ');
  if (SENSITIVE_ATTRIBUTE.test(sensitiveSource)) errors.push('sensitive_attribute');
  if (evidence && evidence.mode === 'metadata_only' && /\b(watched|viewed) the video\b|\blistened to the audio\b|\bsaw the frames\b/i.test(payload.explanation || '')) {
    errors.push('unsupported_modality_claim');
  }
  if (evidence && evidence.mode === 'metadata_only' && /\b(watched|viewed) the (complete |entire )?video\b/i.test([payload.contentSummary, payload.explanation].filter(Boolean).join(' '))) {
    errors.push('unsupported_modality_claim');
  }
  return { ok: errors.length === 0, errors: [...new Set(errors)] };
}

/**
 * Bounded, content-free diagnostics for rejected enum-like labels. Labels are
 * model-chosen identifiers (not user content) and are restricted to a safe charset.
 */
function rejectedEnumValues(payload, evidence) {
  const safe = (value) => (typeof value === 'string' ? value.replace(/[^A-Za-z0-9_:. -]/g, '?').slice(0, 40) : `(${typeof value})`);
  const out = {};
  if (payload && Array.isArray(payload.evidenceTypes)) {
    const allowed = new Set(evidence ? allowedEvidenceTypes(evidence) : EVIDENCE_TYPE_IDS);
    const rejected = payload.evidenceTypes.filter((type) => !allowed.has(type)).slice(0, 8).map(safe);
    if (rejected.length) out.evidenceTypes = rejected;
  }
  if (payload && Array.isArray(payload.evidenceReferences)) {
    const kinds = payload.evidenceReferences
      .map((reference) => reference && reference.kind)
      .filter((kind) => !EVIDENCE_TYPE_IDS.includes(kind))
      .slice(0, 8)
      .map(safe);
    if (kinds.length) out.evidenceReferenceKinds = kinds;
  }
  return out;
}

function stringList(value, maxItems, maxLength) {
  return Array.isArray(value) && value.length <= maxItems && value.every((item) => typeof item === 'string' && item.trim() && item.length <= maxLength);
}

module.exports = {
  MAX_EXPLANATION,
  MAX_SECONDARY,
  MAX_TITLE,
  MAX_DETAILED_GENRE,
  MAX_SUMMARY,
  MAX_TAKEAWAY,
  EVIDENCE_TYPE_IDS,
  rejectedEnumValues,
  sanitizeClassification,
  parseClassification,
  validateClassification,
};
