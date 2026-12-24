const mongoose = require('mongoose');
const JeeMockTestLogin = require('../models/JeeMockTestLogin');
const { ADMIN_LIST_MAX_LIMIT } = require('../constants/listPagination');
const otpRepository = require('../utils/otpRepository');
const otpStore = require('../utils/otpStore');
const VerifiedPhoneSession = require('../models/VerifiedPhoneSession');

const INDIAN_MOBILE_REGEX = /^[6-9]\d{9}$/;
const VERIFIED_TTL_MS = 15 * 60 * 1000;

function to10Digits(value) {
  return otpRepository.normalize(value || '');
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function isPhoneVerified(phone) {
  if (otpStore.isVerified(phone)) return true;
  const since = new Date(Date.now() - VERIFIED_TTL_MS);
  const session = await VerifiedPhoneSession.findOne({ phone, verifiedAt: { $gte: since } }).lean();
  return Boolean(session);
}

function requiredText(value, label, min, max) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length < min || text.length > max) {
    return { error: `${label} must be ${min}–${max} characters.` };
  }
  return { text };
}

function requiredMobile(value, label) {
  const digits = to10Digits(value);
  if (!INDIAN_MOBILE_REGEX.test(digits)) {
    return { error: `Enter a valid 10-digit Indian mobile number for ${label}.` };
  }
  return { digits };
}

function utmSetFromBody(body) {
  const set = {};
  for (const key of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content']) {
    const raw = body?.[key];
    if (typeof raw === 'string' && raw.trim()) set[key] = raw.trim().slice(0, 200);
  }
  return set;
}

function parseLoginId(body) {
  const loginId = typeof body?.loginId === 'string' ? body.loginId.trim() : '';
  if (!loginId || !mongoose.Types.ObjectId.isValid(loginId)) {
    return { error: 'Valid loginId is required.' };
  }
  return { loginId };
}

function validationMessage(err) {
  return Object.values(err.errors || {})
    .map((e) => e.message)
    .join('; ');
}

function mapLogin(doc) {
  return {
    id: String(doc._id),
    name: doc.name,
    mobileNumber: doc.mobileNumber,
    otpVerified: Boolean(doc.otpVerified),
    status: doc.otpVerified ? 'verified' : 'otp_sent',
    otpSentAt: doc.otpSentAt || doc.createdAt || null,
    verifiedAt: doc.verifiedAt || null,
    utm_source: doc.utm_source || '',
    utm_medium: doc.utm_medium || '',
    utm_campaign: doc.utm_campaign || '',
    utm_content: doc.utm_content || '',
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

function buildDateRange(from, to) {
  const range = {};
  if (typeof from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(from)) {
    range.$gte = new Date(`${from}T00:00:00+05:30`);
  }
  if (typeof to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(to)) {
    const start = new Date(`${to}T00:00:00+05:30`);
    range.$lte = new Date(start.getTime() + 24 * 60 * 60 * 1000 - 1);
  }
  return Object.keys(range).length ? range : null;
}

function applyLoginFilters(match, query, { includeDates = true, includeStatus = true } = {}) {
  if (includeDates) {
    const dateRange = buildDateRange(query.from, query.to);
    if (dateRange) match.createdAt = dateRange;
  }
  const searchQuery = buildSearchQuery(query.q);
  if (searchQuery) Object.assign(match, searchQuery);
  if (includeStatus) {
    const status = typeof query.status === 'string' ? query.status.trim() : '';
    if (status === 'verified') match.otpVerified = true;
    if (status === 'otp_sent') match.otpVerified = { $ne: true };
  }
  return match;
}

function istDateKey(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function parseMonthKey(value) {
  if (typeof value === 'string' && /^\d{4}-\d{2}$/.test(value)) return value;
  return istDateKey().slice(0, 7);
}

function istDayBounds(dateKey) {
  const start = new Date(`${dateKey}T00:00:00+05:30`);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return { $gte: start, $lt: end };
}

function istMonthBounds(monthKey) {
  const [year, month] = monthKey.split('-').map(Number);
  const startKey = `${monthKey}-01`;
  const next = month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, '0')}-01`;
  return { start: new Date(`${startKey}T00:00:00+05:30`), end: new Date(`${next}T00:00:00+05:30`) };
}

function buildSearchQuery(q) {
  if (!q) return null;
  const term = String(q).trim();
  if (!term) return null;
  const safe = escapeRegex(term);
  const digits = term.replace(/\D/g, '');
  const clauses = [
    { name: { $regex: safe, $options: 'i' } },
    { utm_content: { $regex: safe, $options: 'i' } },
    { utm_source: { $regex: safe, $options: 'i' } },
    { utm_campaign: { $regex: safe, $options: 'i' } },
  ];
  if (digits) {
    clauses.push({ mobileNumber: { $regex: digits } });
  }
  return { $or: clauses };
}

/**
 * POST /api/mock-test-login/start
 */
exports.startJeeMockTestLogin = async (req, res) => {
  try {
    const body = req.body || {};
    const name = requiredText(body.name, 'Name', 2, 100);
    if (name.error) return res.status(400).json({ success: false, message: name.error });
    const mobile = requiredMobile(body.mobileNumber, 'the mobile number');
    if (mobile.error) return res.status(400).json({ success: false, message: mobile.error });

    const now = new Date();
    const doc = await JeeMockTestLogin.create({
      name: name.text,
      mobileNumber: mobile.digits,
      otpVerified: false,
      otpSentAt: now,
      verifiedAt: null,
      ...utmSetFromBody(body),
    });

    return res.status(200).json({
      success: true,
      message: 'Login started.',
      data: { loginId: doc._id.toString(), otpVerified: false },
    });
  } catch (err) {
    if (err.name === 'ValidationError') {
      return res.status(400).json({ success: false, message: validationMessage(err) || 'Validation failed.' });
    }
    console.error('[startJeeMockTestLogin]', err);
    return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
};

/**
 * POST /api/mock-test-login/complete
 */
exports.completeJeeMockTestLogin = async (req, res) => {
  try {
    const body = req.body || {};
    const idParsed = parseLoginId(body);
    if (idParsed.error) return res.status(400).json({ success: false, message: idParsed.error });
    const mobile = requiredMobile(body.mobileNumber, 'the mobile number');
    if (mobile.error) return res.status(400).json({ success: false, message: mobile.error });

    const verified = await isPhoneVerified(mobile.digits);
    if (!verified) {
      return res.status(400).json({
        success: false,
        message: 'Please verify your mobile number with OTP first.',
      });
    }

    const existing = await JeeMockTestLogin.findOne({
      _id: idParsed.loginId,
      mobileNumber: mobile.digits,
    });

    if (!existing) {
      return res.status(404).json({
        success: false,
        message: 'Login session not found. Please request OTP again.',
      });
    }

    if (!existing.otpVerified) {
      existing.otpVerified = true;
      existing.verifiedAt = new Date();
      if (typeof body.name === 'string' && body.name.trim().length >= 2) {
        existing.name = body.name.trim().slice(0, 100);
      }
      await existing.save();
    }

    return res.status(200).json({
      success: true,
      message: 'Login verified.',
      data: mapLogin(existing.toObject()),
    });
  } catch (err) {
    if (err.name === 'ValidationError') {
      return res.status(400).json({ success: false, message: validationMessage(err) || 'Validation failed.' });
    }
    console.error('[completeJeeMockTestLogin]', err);
    return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
};

/**
 * GET /api/admin/mock-test-login
 */
exports.listJeeMockTestLogins = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(ADMIN_LIST_MAX_LIMIT, Math.max(1, parseInt(req.query.limit, 10) || 25));
    const skip = (page - 1) * limit;

    const match = applyLoginFilters({}, req.query);

    const [records, total] = await Promise.all([
      JeeMockTestLogin.find(match).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      JeeMockTestLogin.countDocuments(match),
    ]);

    return res.status(200).json({
      success: true,
      data: records.map(mapLogin),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
    });
  } catch (err) {
    console.error('[listJeeMockTestLogins]', err);
    return res.status(500).json({ success: false, message: 'Something went wrong.' });
  }
};

/**
 * GET /api/admin/mock-test-login/summary
 */
exports.getJeeMockTestLoginSummary = async (req, res) => {
  try {
    const match = applyLoginFilters({}, req.query);
    const statusMatch = applyLoginFilters({}, req.query, { includeStatus: false });
    const todayKey = istDateKey();
    const todayMatch = applyLoginFilters({}, req.query, { includeDates: false });
    todayMatch.createdAt = istDayBounds(todayKey);

    const monthKey = parseMonthKey(req.query.month);
    const { start, end } = istMonthBounds(monthKey);
    const calendarMatch = applyLoginFilters({}, req.query, { includeDates: false });
    calendarMatch.createdAt = { $gte: start, $lt: end };

    const [total, verified, otpSent, today, uniqueRows, sourceRows, calendarRows] = await Promise.all([
      JeeMockTestLogin.countDocuments(match),
      JeeMockTestLogin.countDocuments({ ...match, otpVerified: true }),
      JeeMockTestLogin.countDocuments({ ...match, otpVerified: { $ne: true } }),
      JeeMockTestLogin.countDocuments(todayMatch),
      JeeMockTestLogin.aggregate([
        { $match: match },
        { $group: { _id: '$mobileNumber' } },
        { $count: 'count' },
      ]),
      JeeMockTestLogin.aggregate([
        { $match: statusMatch },
        { $group: { _id: { $ifNull: ['$utm_source', ''] }, count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]),
      JeeMockTestLogin.aggregate([
        { $match: calendarMatch },
        {
          $group: {
            _id: {
              $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'Asia/Kolkata' },
            },
            count: { $sum: 1 },
          },
        },
        { $sort: { _id: 1 } },
      ]),
    ]);

    const bySource = sourceRows.map((row) => ({
      label: row._id ? String(row._id) : 'Direct / organic',
      count: row.count,
    }));

    return res.status(200).json({
      success: true,
      data: {
        kpis: {
          total,
          unique: uniqueRows[0]?.count || 0,
          verified,
          otpSent,
          today,
        },
        bySource,
        calendar: {
          month: monthKey,
          today: todayKey,
          days: calendarRows.map((row) => ({ date: row._id, count: row.count })),
        },
      },
    });
  } catch (err) {
    console.error('[getJeeMockTestLoginSummary]', err);
    return res.status(500).json({ success: false, message: 'Something went wrong.' });
  }
};
