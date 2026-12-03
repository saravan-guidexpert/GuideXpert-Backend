'use strict';

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function validTimeZone(timeZone) {
  try {
    Intl.DateTimeFormat('en-US', { timeZone }).format(new Date());
    return true;
  } catch (err) {
    return false;
  }
}

function zonedParts(date, timeZone) {
  const parts = {};
  for (const part of new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    hour: '2-digit',
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(date))) {
    if (part.type !== 'literal') parts[part.type] = part.value;
  }
  let hour = Number(parts.hour);
  if (hour === 24) hour = 0;
  return {
    weekday: parts.weekday,
    hour,
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
  };
}

function calendarDayNumber(date, timeZone) {
  const parts = zonedParts(date, timeZone);
  return Date.UTC(parts.year, parts.month - 1, parts.day);
}

function daysBetween(later, earlier, timeZone) {
  return Math.round((calendarDayNumber(later, timeZone) - calendarDayNumber(earlier, timeZone)) / 86400000);
}

function emptyActivity() {
  return {
    weekdays: WEEKDAYS.map((weekday) => ({ weekday, count: 0 })),
    hours: Array.from({ length: 24 }, (value, hour) => ({ hour, count: 0 })),
  };
}

module.exports = {
  WEEKDAYS,
  validTimeZone,
  zonedParts,
  daysBetween,
  emptyActivity,
};
