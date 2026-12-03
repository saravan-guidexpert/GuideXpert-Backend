'use strict';

const { PROMPT_VERSION } = require('./prompt');

const SCHEMA_VERSION = 'ugc-comparison-1';
const MODEL_ID = 'gpt-6-luna';

function stringList(maxItems, maxLength) {
  return {
    type: 'array',
    maxItems,
    items: { type: 'string', minLength: 1, maxLength },
  };
}

function evidenceRef() {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['id', 'kind'],
    properties: {
      id: { type: 'string', minLength: 1, maxLength: 120 },
      kind: { type: 'string', minLength: 1, maxLength: 40 },
    },
  };
}

function responseSchema() {
  const properties = {
    schemaVersion: { type: 'string', enum: [SCHEMA_VERSION] },
    promptVersion: { type: 'string', enum: [PROMPT_VERSION] },
    modelId: { type: 'string', enum: [MODEL_ID] },
    status: { type: 'string', enum: ['ready', 'insufficient_evidence'] },
    executiveSummary: { type: 'string', maxLength: 1200 },
    individualAnalyses: {
      type: 'array',
      maxItems: 5,
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'subjectKey',
          'contentStrengths',
          'contentWeaknesses',
          'performanceStrengths',
          'performanceLimitations',
          'relevantGenresTopics',
          'contentConsistency',
          'campaignSuitability',
          'evidenceReferences',
          'missingInformation',
        ],
        properties: {
          subjectKey: { type: 'string', minLength: 1, maxLength: 80 },
          contentStrengths: stringList(8, 200),
          contentWeaknesses: stringList(8, 200),
          performanceStrengths: stringList(8, 200),
          performanceLimitations: stringList(8, 200),
          relevantGenresTopics: stringList(12, 80),
          contentConsistency: { type: 'string', maxLength: 400 },
          campaignSuitability: { type: 'string', maxLength: 600 },
          evidenceReferences: { type: 'array', maxItems: 20, items: evidenceRef() },
          missingInformation: stringList(10, 200),
        },
      },
    },
    comparativeAnalysis: {
      type: 'object',
      additionalProperties: false,
      required: [
        'audienceDifferences',
        'contentPerformanceDifferences',
        'engagementDifferences',
        'genreOverlap',
        'genreDifferentiation',
        'topicRelevance',
        'formatDifferences',
        'growthDifferences',
        'campaignAlignment',
      ],
      properties: {
        audienceDifferences: { type: 'string', maxLength: 800 },
        contentPerformanceDifferences: { type: 'string', maxLength: 800 },
        engagementDifferences: { type: 'string', maxLength: 800 },
        genreOverlap: { type: 'string', maxLength: 600 },
        genreDifferentiation: { type: 'string', maxLength: 600 },
        topicRelevance: { type: 'string', maxLength: 600 },
        formatDifferences: { type: 'string', maxLength: 600 },
        growthDifferences: { type: 'string', maxLength: 600 },
        campaignAlignment: { type: 'string', maxLength: 800 },
      },
    },
    strategicRecommendations: {
      type: 'object',
      additionalProperties: false,
      required: [
        'shortlist',
        'reasons',
        'tradeoffs',
        'alternatives',
        'campaignRoles',
        'suggestedFormats',
        'contentExamples',
      ],
      properties: {
        shortlist: stringList(5, 80),
        reasons: stringList(10, 300),
        tradeoffs: stringList(10, 300),
        alternatives: stringList(8, 300),
        campaignRoles: stringList(8, 200),
        suggestedFormats: stringList(8, 120),
        contentExamples: stringList(10, 200),
      },
    },
    limitations: stringList(20, 300),
    evidenceReferences: { type: 'array', maxItems: 40, items: evidenceRef() },
  };
  return {
    type: 'object',
    additionalProperties: false,
    required: Object.keys(properties),
    properties,
  };
}

module.exports = {
  SCHEMA_VERSION,
  MODEL_ID,
  responseSchema,
};
