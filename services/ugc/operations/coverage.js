'use strict';

const CURRENT_CAP = 5;

const COLLECTION_OPTIONS = [
  {
    items: 5,
    available: true,
    instagramRequests: 'One profile run and one content run. The adapter accepts 1 to 5 posts.',
    estimatedInstagramUsd: 0.002724,
    youtubeQuotaUnits: 3,
    storage: 'One account snapshot plus up to 5 content snapshots per collection.',
  },
  {
    items: 10,
    available: false,
    reason: 'The Instagram adapter and synchronization cap reject more than 5 items.',
  },
  {
    items: 25,
    available: false,
    reason: 'Not supported by the current adapter cap.',
  },
  {
    items: 50,
    available: false,
    reason: 'YouTube videos.list can batch 50 ids, but this synchronization cap remains 5.',
  },
];

module.exports = {
  CURRENT_CAP,
  COLLECTION_OPTIONS,
};
