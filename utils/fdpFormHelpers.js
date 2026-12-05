/** Shared helpers for the FDP teacher attendance and feedback endpoints. */

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const str = (v) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '');

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeMobile(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return digits;
}

/** `from` / `to` are YYYY-MM-DD calendar days in IST, so day boundaries don't shift with the server timezone. */
function buildDateRange(from, to) {
  const range = {};
  if (typeof from === 'string' && DATE_ONLY.test(from)) {
    const start = new Date(`${from}T00:00:00.000+05:30`);
    if (!Number.isNaN(start.getTime())) range.$gte = start;
  }
  if (typeof to === 'string' && DATE_ONLY.test(to)) {
    const end = new Date(`${to}T23:59:59.999+05:30`);
    if (!Number.isNaN(end.getTime())) range.$lte = end;
  }
  return Object.keys(range).length ? range : null;
}

/** Case-insensitive search across the given string fields. */
function buildSearchQuery(q, fields) {
  const term = str(q);
  if (!term) return null;
  const rx = { $regex: escapeRegex(term), $options: 'i' };
  return { $or: fields.map((field) => ({ [field]: rx })) };
}

module.exports = { EMAIL_RE, str, normalizeMobile, buildDateRange, buildSearchQuery };
