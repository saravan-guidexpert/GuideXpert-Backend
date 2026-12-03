'use strict';

const STANDARD_RETENTION_DAYS = 30;
const EXTENDED_RETENTION_MONTHS = 36;
const DELETION_DEADLINE_DAYS = 7;
const STATISTIC_FIELDS = new Set([
  'viewCount',
  'likeCount',
  'commentCount',
  'subscriberCount',
  'followerCount',
  'contentCount',
  'totalViews',
  'playCount',
]);
const METADATA_FIELDS = new Set([
  'title',
  'description',
  'displayName',
  'handle',
  'caption',
  'biography',
  'commentText',
]);

function asDate(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function addCalendarDays(value, days) {
  const date = asDate(value);
  if (!date) return null;
  const next = new Date(date.getTime());
  next.setUTCDate(next.getUTCDate() + days);
  return next;
}

function addCalendarMonths(value, months) {
  const date = asDate(value);
  if (!date) return null;
  const next = new Date(date.getTime());
  const day = next.getUTCDate();
  next.setUTCDate(1);
  next.setUTCMonth(next.getUTCMonth() + months);
  const last = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
  next.setUTCDate(Math.min(day, last));
  return next;
}

function fieldClassFor(name) {
  if (STATISTIC_FIELDS.has(name)) return 'statistic';
  if (METADATA_FIELDS.has(name)) return 'metadata';
  return 'metadata';
}

function retentionDeadline(retrievedAt, fieldClass, capabilities) {
  const start = asDate(retrievedAt);
  if (!start) return null;
  const statistic = fieldClass === 'statistic';
  const extended = Boolean(capabilities && capabilities.extendedRetention === true && statistic);
  const deadline = extended
    ? addCalendarMonths(start, EXTENDED_RETENTION_MONTHS)
    : addCalendarDays(start, STANDARD_RETENTION_DAYS);
  return {
    retrievedAt: start.toISOString(),
    fieldClass: statistic ? 'statistic' : 'metadata',
    extended,
    deadline: deadline.toISOString(),
  };
}

function isExpired(retrievedAt, now, fieldClass, capabilities) {
  const plan = retentionDeadline(retrievedAt, fieldClass, capabilities);
  const current = asDate(now);
  if (!plan || !current) return true;
  return current.getTime() >= new Date(plan.deadline).getTime();
}

function refuseTimestampRewrite(existingRetrievedAt, proposedRetrievedAt) {
  const existing = asDate(existingRetrievedAt);
  const proposed = asDate(proposedRetrievedAt);
  if (!existing || !proposed || existing.getTime() !== proposed.getTime()) {
    return { ok: false, code: 'retention_timestamp_immutable' };
  }
  return { ok: true, retrievedAt: existing.toISOString() };
}

module.exports = {
  DELETION_DEADLINE_DAYS,
  EXTENDED_RETENTION_MONTHS,
  METADATA_FIELDS,
  STANDARD_RETENTION_DAYS,
  STATISTIC_FIELDS,
  addCalendarDays,
  addCalendarMonths,
  fieldClassFor,
  isExpired,
  refuseTimestampRewrite,
  retentionDeadline,
};
