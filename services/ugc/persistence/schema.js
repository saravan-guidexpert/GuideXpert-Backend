'use strict';

const SCHEMA_VERSION = 1;
const AVAILABILITY = ['present', 'zero', 'missing', 'hidden', 'unsupported'];
const PLATFORMS = ['instagram', 'youtube'];
const CONTENT_TYPES = ['image', 'video', 'carousel', 'reel'];
const RELATIONSHIPS = ['owned', 'collaborator', 'appeared'];

module.exports = {
  SCHEMA_VERSION,
  AVAILABILITY,
  PLATFORMS,
  CONTENT_TYPES,
  RELATIONSHIPS,
};
