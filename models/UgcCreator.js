'use strict';

const mongoose = require('mongoose');
const { bindUgcModel } = require('../services/ugc/db/connection');

const ugcCreatorSchema = new mongoose.Schema({
  displayName: {
    type: String,
    required: true,
    trim: true,
    minlength: 1,
    maxlength: 120,
  },
  organizationName: {
    type: String,
    trim: true,
    maxlength: 160,
    default: '',
  },
  notes: {
    type: String,
    trim: true,
    maxlength: 2000,
    default: '',
  },
  status: {
    type: String,
    enum: ['active', 'archived'],
    default: 'active',
    required: true,
  },
  archivedAt: {
    type: Date,
    default: null,
  },
  archivedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Admin',
    default: null,
  },
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Admin',
    required: true,
  },
  updatedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Admin',
    required: true,
  },
}, {
  collection: 'ugc_creators',
  timestamps: true,
});

ugcCreatorSchema.index(
  { status: 1, displayName: 1, _id: 1 },
  { name: 'ugc_creators_status_name' }
);

const UgcCreator = bindUgcModel('UgcCreator', ugcCreatorSchema);
module.exports = UgcCreator;
