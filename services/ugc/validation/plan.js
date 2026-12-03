'use strict';

const { PRIMARY_ACTOR } = require('../providers/instagram/adapter');

const PLAN = Object.freeze({
  instagramProfileUrl: 'https://www.instagram.com/___venkat.__.32/',
  youtubeChannelUrl: 'https://www.youtube.com/@adityamusic',
  youtubeChannelId: 'UCNApqoVYJbYSrni4YsbXzyQ',
  previouslyObservedInstagramId: '44314487500',
  actor: PRIMARY_ACTOR,
  profileCapUsd: 0.1,
  contentCapUsd: 0.4,
  totalCapUsd: 0.5,
  contentLimit: 5,
  youtubeQuotaUnits: 3,
  sessionBudgetMs: 180000,
  operations: Object.freeze(['instagram_profile', 'instagram_content', 'youtube_metadata']),
});

function assertApprovedTarget(platform, profileUrl) {
  if (platform === 'instagram' && profileUrl === PLAN.instagramProfileUrl) return { ok: true };
  if (platform === 'youtube' && profileUrl === PLAN.youtubeChannelUrl) return { ok: true };
  return { ok: false, code: 'invalid_target', message: 'Validation is limited to the approved Instagram profile and YouTube channel.' };
}

function assertApprovedOperation(operation) {
  if (PLAN.operations.includes(operation)) return { ok: true };
  return { ok: false, code: 'unauthorized_operation', message: 'That operation is outside the approved validation plan.' };
}

function assertApprovedCap(operation, capUsd) {
  const expected = operation === 'instagram_profile'
    ? PLAN.profileCapUsd
    : operation === 'instagram_content'
      ? PLAN.contentCapUsd
      : 0;
  if (capUsd === expected) return { ok: true };
  return { ok: false, code: 'budget_restriction', message: 'The charge cap does not match the approved validation plan.' };
}

module.exports = {
  PLAN,
  assertApprovedTarget,
  assertApprovedOperation,
  assertApprovedCap,
};
