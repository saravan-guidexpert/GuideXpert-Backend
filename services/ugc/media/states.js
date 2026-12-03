'use strict';

const OPERATIONAL_STATES = Object.freeze([
  'waiting_for_evidence',
  'acquiring_media',
  'extracting_frames',
  'preparing_speech_evidence',
  'budget_blocked',
  'ready_for_classification',
  'processing_classification',
  'classified',
  'human_review_required',
  'media_unavailable',
  'cleanup_completed',
  'cleanup_failed',
]);

function isOperationalState(value) {
  return OPERATIONAL_STATES.includes(value);
}

module.exports = {
  OPERATIONAL_STATES,
  isOperationalState,
};
