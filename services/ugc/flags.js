'use strict';

const { classificationEnabled } = require('./classification/switches');

const ACTIVATION_FLAGS = [
  'UGC_ENABLED',
  'UGC_LIVE_SYNC_ENABLED',
  'UGC_CLASSIFICATION_ENABLED',
  'UGC_GEMINI_BATCH_ENABLED',
  'UGC_FULL_MEDIA_PROCESSING_ENABLED',
  'UGC_PROVIDER_FALLBACK_ENABLED',
  'UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED',
  'UGC_EXTENDED_HISTORY_ENABLED',
  'UGC_COMMENT_COLLECTION_ENABLED',
];

function isEnabled(name, env) {
  return env[name] === 'true';
}

function readFlags(env = process.env) {
  const flags = {};
  for (const name of ACTIVATION_FLAGS) flags[name] = isEnabled(name, env);
  return flags;
}

function buildStatus(env = process.env) {
  const flags = readFlags(env);
  const moduleEnabled = flags.UGC_ENABLED;
  return {
    success: true,
    module: 'UGC Analytics',
    enabled: moduleEnabled,
    mode: 'metadata-only',
    providers: [
      { name: 'instagram-data-api/instagram-scraper', role: 'primary', checked: false },
      { name: 'youtube-data-api-v3', role: 'metadata', checked: false },
    ],
    classificationAvailable: moduleEnabled && classificationEnabled(),
    liveSyncAvailable: moduleEnabled && flags.UGC_LIVE_SYNC_ENABLED,
    fallbackAvailable: moduleEnabled && flags.UGC_PROVIDER_FALLBACK_ENABLED,
  };
}

module.exports = {
  ACTIVATION_FLAGS,
  isEnabled,
  readFlags,
  buildStatus,
};
