'use strict';

const mongoose = require('mongoose');
const UgcContent = require('../../../models/UgcContent');
const { publicPermalink } = require('./index');

/**
 * Original-content link summaries for a set of stored content ids. Read only:
 * no provider, media or model access.
 */
async function loadLinkSummaries(contentIds) {
  const ids = [...new Set((contentIds || []).map((id) => String(id)).filter((id) => mongoose.Types.ObjectId.isValid(id)))];
  const result = new Map();
  if (!ids.length) return result;
  const rows = await UgcContent.find({ _id: { $in: ids } })
    .select('platform platformContentId contentType contentTypeAvailability permalink')
    .lean();
  for (const row of rows) {
    result.set(String(row._id), {
      platform: row.platform,
      format: row.contentTypeAvailability === 'present' && row.contentType ? row.contentType : 'unknown',
      permalink: publicPermalink(row.permalink, row),
    });
  }
  return result;
}

module.exports = { loadLinkSummaries };
