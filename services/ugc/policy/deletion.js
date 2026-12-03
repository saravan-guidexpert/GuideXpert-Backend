'use strict';

const mongoose = require('mongoose');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcDataDeletionRequest = require('../../../models/UgcDataDeletionRequest');
const { addCalendarDays, DELETION_DEADLINE_DAYS } = require('./retention');

function failure(code, message) {
  return { ok: false, code, message, providerDeletion: false, youtubeDeletion: false };
}

function persistentDatabase() {
  const { ugcDatabaseName } = require('../db/connection');
  return ugcDatabaseName() === 'ugc_validation';
}

function publicRequest(request, now = new Date()) {
  const due = new Date(request.dueAt);
  const open = request.status !== 'completed';
  const overdue = open && !Number.isNaN(due.getTime()) && now.getTime() > due.getTime();
  const status = request.status === 'recorded' ? 'verification_required' : request.status;
  return {
    requestKey: request.requestKey,
    creatorId: String(request.creatorId),
    accountId: String(request.accountId),
    platform: request.platform || null,
    scope: request.scope,
    status,
    displayStatus: overdue ? 'overdue' : status,
    recordedAt: request.recordedAt,
    dueAt: request.dueAt,
    completedAt: request.completedAt || null,
    attempts: request.attempts || 0,
    providerDeletion: false,
    youtubeDeletion: false,
    explanation: 'Deleting stored GuideXpert data does not delete the channel, videos, or statistics from YouTube.',
  };
}

async function recordDeletionRequest(input) {
  if (!input || input.handle || input.profileUrl || input.platformAccountId) {
    return failure('invalid_subject', 'A deletion request cannot be addressed by a public handle or channel id.');
  }
  if (!input.requesterId || !input.creatorId || !input.accountId || !input.requestKey || input.scope !== 'stored_api_data') {
    return failure('invalid_request', 'A deletion request needs an administrator, creator, account, key, and stored API scope.');
  }
  const account = await UgcCreatorAccount.findById(input.accountId).select('creatorId platform').lean();
  if (!account || String(account.creatorId) !== String(input.creatorId)) {
    return failure('invalid_subject', 'The deletion request is not valid.');
  }
  if (input.platform && input.platform !== account.platform) {
    return failure('invalid_subject', 'The deletion request is not valid.');
  }
  const existing = await UgcDataDeletionRequest.findOne({ requestKey: input.requestKey }).lean();
  if (existing) return { ok: true, created: false, request: publicRequest(existing, input.now ? new Date(input.now) : new Date()), providerDeletion: false };
  const recordedAt = input.now ? new Date(input.now) : new Date();
  const request = await UgcDataDeletionRequest.create({
    requestKey: input.requestKey,
    requesterId: input.requesterId,
    creatorId: input.creatorId,
    accountId: input.accountId,
    platform: account.platform,
    scope: input.scope,
    status: 'verification_required',
    recordedAt,
    dueAt: addCalendarDays(recordedAt, DELETION_DEADLINE_DAYS),
    attempts: 0,
  });
  return { ok: true, created: true, request: publicRequest(request.toObject(), recordedAt), providerDeletion: false, youtubeDeletion: false };
}

async function listDeletionRequests(now = new Date()) {
  const rows = await UgcDataDeletionRequest.find({}).sort({ recordedAt: -1 }).limit(50).lean();
  return {
    ok: true,
    requests: rows.map((row) => publicRequest(row, now)),
    subjectVerification: 'unresolved',
    note: 'An administrator who registered a creator is not the YouTube channel owner. Processing stays blocked until a separate subject verification exists.',
  };
}

async function processDeletionRequest(requestKey, options = {}) {
  if (persistentDatabase()) return failure('persistent_database_refused', 'The persistent validation database is not a deletion target.');
  const request = await UgcDataDeletionRequest.findOne({ requestKey });
  if (!request) return failure('request_not_found', 'The deletion request does not exist.');
  const now = options.now ? new Date(options.now) : new Date();
  if (request.status === 'completed') {
    return { ok: true, replayed: true, request: publicRequest(request.toObject(), now), providerDeletion: false, youtubeDeletion: false };
  }
  request.attempts = (request.attempts || 0) + 1;
  if (options.injectFailure === true) {
    request.status = 'failed';
    request.failureCode = 'processing_failed';
    await request.save();
    return failure('processing_failed', 'The deletion request could not be completed.');
  }
  request.status = 'verification_required';
  await request.save();
  return {
    ok: false,
    code: 'subject_verification_unresolved',
    message: 'The YouTube channel owner cannot be verified from the registering administrator. Stored data was not deleted.',
    request: publicRequest(request.toObject(), now),
    providerDeletion: false,
    youtubeDeletion: false,
    deletesStoredData: false,
  };
}

module.exports = {
  listDeletionRequests,
  processDeletionRequest,
  publicRequest,
  recordDeletionRequest,
};
