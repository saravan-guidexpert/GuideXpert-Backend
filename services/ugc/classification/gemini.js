'use strict';

const { OUTPUT_SCHEMA_VERSION, TAXONOMY_VERSION, applyPrecedence } = require('./taxonomy');
const { PROMPT_VERSION } = require('./prompt');
const { TEXT_KINDS, AUDIO_KINDS, VISUAL_KINDS } = require('./evidence');

const APPROVED_MODEL_ID = 'gemini-3.6-flash';
const KEYWORDS = [
  ['technology_ai', /\b(python|coding|gemini|machine learning|artificial intelligence)\b/i],
  ['education_learning', /\b(tutorial|learn|lesson|explain|చదువు)\b/i],
  ['career_placements', /\b(placement|internship|resume|job|नौकरी)\b/i],
  ['college_campus', /\b(campus|hostel|college fest)\b/i],
  ['entertainment_comedy', /\b(comedy|sketch|joke)\b/i],
  ['fashion_beauty', /\b(makeup|outfit|skincare)\b/i],
  ['fitness_wellness', /\b(workout|gym|yoga)\b/i],
  ['food_cooking', /\b(recipe|cooking|biryani)\b/i],
  ['travel', /\b(travel|trip|destination)\b/i],
  ['music_dance', /\b(song|dance|melody)\b/i],
  ['gaming', /\b(gameplay|video game)\b/i],
  ['business_finance', /\b(stock|revenue|finance)\b/i],
  ['motivation_self_improvement', /\b(motivation|discipline)\b/i],
  ['news_informational', /\b(breaking news|news update)\b/i],
  ['sports', /\b(match highlights|cricket match)\b/i],
  ['art_creativity', /\b(painting|illustration)\b/i],
  ['lifestyle', /\b(daily vlog|morning routine)\b/i],
];

function approvedModelId(env = process.env) {
  const configured = typeof env.UGC_GEMINI_MODEL === 'string' ? env.UGC_GEMINI_MODEL.trim() : '';
  return configured || APPROVED_MODEL_ID;
}

function liveDisabled() {
  return Object.assign(new Error('Live Gemini classification is disabled.'), {
    code: 'live_classification_disabled',
    retryable: false,
    submission: null,
  });
}

function presentText(evidence) {
  return (evidence.items || [])
    .filter((item) => item.availability === 'present' && [...TEXT_KINDS, ...AUDIO_KINDS, ...VISUAL_KINDS, 'language'].includes(item.kind))
    .map((item) => item.value)
    .join('\n');
}

function styleFor(text) {
  if (/\btutorial\b/i.test(text)) return 'tutorial';
  if (/\binterview\b/i.test(text)) return 'interview';
  if (/\bsketch\b/i.test(text)) return 'skit';
  if (/\breview\b/i.test(text)) return 'review';
  if (/\bsong\b|\bdance\b/i.test(text)) return 'performance';
  if (/\bvlog\b/i.test(text)) return 'vlog';
  return 'unknown';
}

function referencesFor(evidence, ids) {
  const present = new Map((evidence.items || []).filter((item) => item.availability === 'present').map((item) => [item.id, item.kind]));
  return ids.filter((id) => present.has(id)).map((id) => ({ id, kind: present.get(id) }));
}

function mockClassify(evidence) {
  const modelId = approvedModelId();
  const text = presentText(evidence);
  const matched = KEYWORDS.filter(([, pattern]) => pattern.test(text)).map(([id]) => id);
  const decision = applyPrecedence(matched);
  const used = (evidence.items || [])
    .filter((item) => item.availability === 'present' && item.value && text.includes(item.value.slice(0, 24)))
    .map((item) => item.id);
  const base = {
    schemaVersion: OUTPUT_SCHEMA_VERSION,
    taxonomyVersion: TAXONOMY_VERSION,
    promptVersion: PROMPT_VERSION,
    modelId,
    presentationStyle: styleFor(text),
    promotionalIntent: /\b(sponsored|#ad)\b/i.test(text) ? 'sponsored' : 'unknown',
    sponsorshipIndicators: /\b(sponsored|#ad)\b/i.test(text) ? ['sponsored'] : [],
    modelConfidence: null,
  };
  if (decision.abstained) {
    return {
      ...base,
      status: 'insufficient_evidence',
      primaryGenre: 'unclassified',
      secondaryGenres: [],
      explanation: 'The supplied evidence does not support a genre.',
      evidenceReferences: [],
      abstained: true,
    };
  }
  return {
    ...base,
    status: 'classified',
    primaryGenre: decision.primaryGenre,
    secondaryGenres: decision.secondaryGenres,
    explanation: `Mock rules selected ${decision.primaryGenre} from the supplied text.`,
    evidenceReferences: referencesFor(evidence, used),
    abstained: false,
  };
}

async function classifyEvidence(evidence, options = {}) {
  if (!options || options.provider !== 'mock') throw liveDisabled();
  const started = Date.now();
  const context = options.context || { submitted: false, markSubmitted() { this.submitted = true; } };
  let timer;
  try {
    const work = Promise.resolve().then(() => (options.classify ? options.classify(evidence, context) : mockClassify(evidence)));
    const output = await new Promise((resolve, reject) => {
      if (options.deadlineMs != null) {
        timer = setTimeout(() => {
          const error = new Error('The classification deadline elapsed.');
          error.code = 'timeout';
          error.submission = context.submitted ? 'ambiguous' : 'rejected';
          error.retryable = context.submitted !== true;
          reject(error);
        }, options.deadlineMs);
        if (timer.unref) timer.unref();
      }
      work.then(resolve, reject);
    });
    return {
      ok: true,
      provider: 'mock',
      modelId: approvedModelId(),
      output,
      usage: null,
      latencyMs: Date.now() - started,
      actualBilledUsd: null,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

module.exports = {
  APPROVED_MODEL_ID,
  approvedModelId,
  mockClassify,
  classifyEvidence,
  liveDisabled,
};
