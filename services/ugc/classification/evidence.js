'use strict';

const { fingerprintResult } = require('../ingestion/fingerprint');
const { CONTENT_FORMATS, EVIDENCE_MODES } = require('./taxonomy');

const PROCESSING_VERSION = 'ugc-evidence-1';
const METRIC_INPUTS = ['likeCount', 'commentCount', 'viewCount', 'playCount', 'followerCount', 'subscriberCount', 'collectedAt', 'observedAt', 'lastObservedAt', 'firstDiscoveredAt'];
const TEXT_KINDS = ['title', 'caption', 'description', 'hashtag', 'on_screen_text'];
const AUDIO_KINDS = ['spoken', 'transcript', 'audio_context'];
const VISUAL_KINDS = ['image', 'frame', 'scene', 'visual_context'];
const SLOTS = [
  ['title', 'title'],
  ['caption', 'caption'],
  ['description', 'description'],
  ['hashtags', 'hashtag'],
  ['transcript', 'transcript'],
  ['onScreenText', 'on_screen_text'],
  ['spoken', 'spoken'],
  ['audioContext', 'audio_context'],
  ['language', 'language'],
];

function textValue(value) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  return text ? text : null;
}

function slot(id, kind, value, source, acquiredAt) {
  const present = textValue(value);
  return {
    id,
    kind,
    availability: present ? 'present' : 'missing',
    value: present,
    source: source || null,
    acquiredAt: acquiredAt || null,
  };
}

function referenceItem(kind, value, index, source, acquiredAt) {
  const present = textValue(value);
  return {
    id: `${kind}:${index}`,
    kind,
    availability: present ? 'present' : 'missing',
    value: present,
    source: source || null,
    acquiredAt: acquiredAt || null,
  };
}

function dimension(value, allowed) {
  if (value == null || value === '') return { value: null, availability: 'missing' };
  if (typeof value !== 'string' || (allowed && !allowed.includes(value))) {
    return { value: null, availability: 'missing' };
  }
  return { value, availability: 'present' };
}

function evidenceMode(items) {
  const present = items.filter((item) => item.availability === 'present');
  const visual = present.some((item) => VISUAL_KINDS.includes(item.kind));
  const audio = present.some((item) => AUDIO_KINDS.includes(item.kind));
  if (visual && audio) return 'multimodal';
  if (visual) return 'visual';
  if (audio) return 'audio_text';
  return 'metadata_only';
}

function buildEvidence(input = {}) {
  const sourceInput = { ...input };
  for (const key of METRIC_INPUTS) delete sourceInput[key];
  input = sourceInput;
  const platform = input.platform === 'instagram' || input.platform === 'youtube' ? input.platform : null;
  const platformContentId = textValue(input.platformContentId);
  if (!platform || !platformContentId) {
    return { ok: false, code: 'content_identity_required' };
  }
  const source = textValue(input.source) || 'supplied';
  const acquiredAt = input.acquiredAt || null;
  const items = SLOTS.map(([field, kind]) => slot(field === 'hashtags' ? 'hashtags' : field, kind, input[field], source, acquiredAt));
  const visualInput = {
    image: input.images,
    frame: input.frames,
    scene: input.scenes,
    visual_context: input.visualContext,
  };
  for (const kind of VISUAL_KINDS) {
    const raw = visualInput[kind];
    const values = Array.isArray(raw) ? raw : (raw ? [raw] : []);
    if (values.length === 0) items.push(referenceItem(kind, null, 0, source, acquiredAt));
    values.forEach((value, index) => items.push(referenceItem(kind, value, index, source, acquiredAt)));
  }
  const identity = { platform, platformContentId };
  const mode = evidenceMode(items);
  if (!EVIDENCE_MODES.includes(mode)) return { ok: false, code: 'evidence_mode' };
  const evidence = {
    processingVersion: PROCESSING_VERSION,
    content: identity,
    mode,
    items,
    dimensions: {
      contentFormat: dimension(input.contentFormat, CONTENT_FORMATS),
      language: dimension(input.language),
      promotionalIntent: { value: null, availability: 'missing' },
      presentationStyle: { value: null, availability: 'missing' },
    },
    acquiredAt,
    source,
  };
  evidence.fingerprint = fingerprintResult({
    processingVersion: PROCESSING_VERSION,
    content: identity,
    items: items.map((item) => ({ id: item.id, kind: item.kind, availability: item.availability, value: item.value })),
  });
  return { ok: true, evidence };
}

function presentIds(evidence) {
  return new Set((evidence.items || []).filter((item) => item.availability === 'present').map((item) => item.id));
}

function assessEvidence(evidence) {
  const items = (evidence && evidence.items) || [];
  const present = (kind) => items.some((item) => item.kind === kind && item.availability === 'present');
  const missingEvidence = ['transcript', 'image', 'spoken'].filter((kind) => !present(kind));
  const text = items
    .filter((item) => item.availability === 'present' && ['title', 'caption', 'description', 'hashtag', 'on_screen_text'].includes(item.kind))
    .map((item) => item.value)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  const visual = evidence && (evidence.mode === 'visual' || evidence.mode === 'multimodal');
  const audio = evidence && (evidence.mode === 'audio_text' || evidence.mode === 'multimodal');
  if (!text && !visual && !audio) {
    return { sufficient: false, uncertain: true, reviewRequired: true, missingEvidence, reason: 'no_present_evidence' };
  }
  if (text.length < 12 && !visual && !audio) {
    return { sufficient: false, uncertain: true, reviewRequired: true, missingEvidence, reason: 'thin_metadata' };
  }
  return { sufficient: true, uncertain: false, reviewRequired: false, missingEvidence, reason: (evidence && evidence.mode) || 'metadata_only' };
}

function prepareMediaAcquisition() {
  return {
    available: false,
    downloads: false,
    code: 'media_fetch_disabled',
    message: 'Video and image fetch is not implemented. No media is downloaded.',
  };
}

function prepareTranscriptAcquisition() {
  return {
    available: false,
    downloads: false,
    code: 'transcript_fetch_disabled',
    message: 'Transcript services are not called.',
  };
}

function fieldText(field) {
  if (!field || field.availability !== 'present' || typeof field.value !== 'string') return null;
  return field.value;
}

function evidenceFromStoredContent(content) {
  if (!content || !content.platform || !content.platformContentId) return { ok: false, code: 'content_required' };
  const format = content.contentTypeAvailability === 'present' && CONTENT_FORMATS.includes(content.contentType) ? content.contentType : 'unknown';
  return buildEvidence({
    platform: content.platform,
    platformContentId: content.platformContentId,
    title: fieldText(content.title),
    caption: fieldText(content.caption),
    description: fieldText(content.description),
    contentFormat: format,
    source: 'stored_content',
  });
}

module.exports = {
  PROCESSING_VERSION,
  TEXT_KINDS,
  AUDIO_KINDS,
  VISUAL_KINDS,
  METRIC_INPUTS,
  buildEvidence,
  evidenceMode,
  presentIds,
  assessEvidence,
  prepareMediaAcquisition,
  prepareTranscriptAcquisition,
  evidenceFromStoredContent,
};
