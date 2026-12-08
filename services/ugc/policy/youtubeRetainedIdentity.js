'use strict';

const { createHash } = require('node:crypto');

// Preserve internal linkage without retaining a readable provider identifier.
function fingerprintYouTubeId(id) {
  return createHash('sha256').update('guidexpert-youtube-retention:').update(String(id)).digest('hex');
}

function retiredVideoId(id) {
  return `retired:${fingerprintYouTubeId(id)}`;
}

module.exports = { fingerprintYouTubeId, retiredVideoId };
