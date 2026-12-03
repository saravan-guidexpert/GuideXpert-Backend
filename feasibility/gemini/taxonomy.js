'use strict';

const TAXONOMY_VERSION = 'feasibility-0';
const SCHEMA_VERSION = 'feasibility-0';

const GENRES = [
  'Education',
  'Technology',
  'Career guidance',
  'Campus life',
  'Entertainment and comedy',
  'Lifestyle',
  'Motivation',
  'Promotional content',
  'Other',
  'Unknown or insufficient evidence',
];

const ANALYSIS_MODES = ['audiovisual', 'visual_only', 'caption_only', 'metadata_only'];
const AUDIO_AVAILABILITY = ['present', 'absent', 'unknown'];
const STATUSES = ['classified', 'insufficient_evidence'];

module.exports = {
  TAXONOMY_VERSION,
  SCHEMA_VERSION,
  GENRES,
  ANALYSIS_MODES,
  AUDIO_AVAILABILITY,
  STATUSES,
};
