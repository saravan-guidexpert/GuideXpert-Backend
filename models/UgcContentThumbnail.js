'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');

// A small copy of one Instagram image. Instagram's image links expire after a few days, so the link alone cannot
// keep showing a post. Keyed by the content id: one image per post, no extra index.
const ugcContentThumbnailSchema = new mongoose.Schema({
  _id: { type: mongoose.Schema.Types.ObjectId, ref: 'UgcContent', required: true },
  data: { type: Buffer, required: true },
  contentType: { type: String, required: true, enum: ['image/webp'] },
  capturedAt: { type: Date, required: true },
}, {
  collection: 'ugc_content_thumbnails',
  versionKey: false,
});

module.exports = bindUgcModel('UgcContentThumbnail', ugcContentThumbnailSchema);
