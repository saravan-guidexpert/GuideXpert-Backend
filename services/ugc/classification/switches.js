'use strict';

const { hostedSideEffectsBlocked } = require('../../../config/deploymentRuntime');

/**
 * Genre classification, video download and transcription are capabilities that are on in code. They are not
 * read from the environment, so a deployment cannot leave them off by omission.
 *
 * Whether automation runs is decided by the automation settings (dashboard toggles, pause, emergency stop)
 * and UGC_EMERGENCY_PAUSE, checked by the dispatcher. No spend policy, cap or approval flag is involved.
 */
const CLASSIFICATION_ENABLED = true;
const MEDIA_DOWNLOAD_ENABLED = true;
// Transcription runs when the speech assessment finds speech and the provider key is present.
const TRANSCRIPTION_ENABLED = true;

function classificationEnabled() {
  return !hostedSideEffectsBlocked() && CLASSIFICATION_ENABLED === true;
}

function mediaDownloadEnabled() {
  return !hostedSideEffectsBlocked() && MEDIA_DOWNLOAD_ENABLED === true;
}

function transcriptionEnabled() {
  return !hostedSideEffectsBlocked() && TRANSCRIPTION_ENABLED === true;
}

module.exports = {
  CLASSIFICATION_ENABLED,
  MEDIA_DOWNLOAD_ENABLED,
  TRANSCRIPTION_ENABLED,
  classificationEnabled,
  mediaDownloadEnabled,
  transcriptionEnabled,
};
