'use strict';

// Runs fn twice, with approved YouTube genre classification switched off and then on, and restores the environment
// and the stored approval afterwards. fn receives a label for assertion messages.

const UgcAutomationSettings = require('../../models/UgcAutomationSettings');
const { DERIVED_POLICY_VERSION, PROJECT_ID, API_CLIENT } = require('../../services/ugc/policy/capabilities');

async function approveYouTubeCategorization() {
  await UgcAutomationSettings.deleteMany({});
  await UgcAutomationSettings.create({
    key: 'global',
    youtubeApproval: {
      source: 'youtube_written_approval', evidenceRef: 'fixture-only', approvedOn: '2020-01-01T00:00:00.000Z',
      policyVersion: DERIVED_POLICY_VERSION, projectId: PROJECT_ID, apiClient: API_CLIENT,
      derivedAnalytics: true, useCases: ['content_categorization', 'custom_channel_scores_and_ratios'],
    },
  });
}

async function withYouTubeCapability(fn) {
  const previous = process.env.UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED;
  try {
    delete process.env.UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED;
    await fn('youtube genre off');
    process.env.UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED = 'true';
    await approveYouTubeCategorization();
    await fn('youtube genre on');
  } finally {
    await UgcAutomationSettings.deleteMany({});
    if (previous === undefined) delete process.env.UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED;
    else process.env.UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED = previous;
  }
}

module.exports = { withYouTubeCapability, approveYouTubeCategorization };
