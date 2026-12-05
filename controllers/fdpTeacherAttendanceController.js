const FdpTeacherAttendance = require('../models/FdpTeacherAttendance');
const { FDP_TEACHING_SUBJECTS } = FdpTeacherAttendance;
const { ADMIN_LIST_MAX_LIMIT } = require('../constants/listPagination');

/** A repeat submission from the same number inside this window is treated as an accidental double-submit. */
const DUPLICATE_WINDOW_MS = 5 * 60 * 1000;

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

function validate(body) {
  const name = str(body.name);
  const mobileNumber = normalizeMobile(body.mobileNumber);
  const teachingSubject = str(body.teachingSubject);
  const schoolOrCollege = str(body.schoolOrCollege);
  const city = str(body.city);

  if (name.length < 2) return { error: 'Please enter your name (at least 2 characters).' };
  if (name.length > 100) return { error: 'Name must be at most 100 characters.' };
  if (!/^[6-9]\d{9}$/.test(mobileNumber)) return { error: 'Enter a valid 10-digit mobile number.' };
  if (!FDP_TEACHING_SUBJECTS.includes(teachingSubject)) return { error: 'Please select your teaching subject.' };
  if (schoolOrCollege.length < 2) return { error: 'Please enter your school or college.' };
  if (schoolOrCollege.length > 150) return { error: 'School / College must be at most 150 characters.' };
  if (city.length < 2) return { error: 'Please enter your city.' };
  if (city.length > 80) return { error: 'City must be at most 80 characters.' };

  return { value: { name, mobileNumber, teachingSubject, schoolOrCollege, city } };
}

exports.submitFdpTeacherAttendance = async (req, res) => {
  try {
    const { value, error } = validate(req.body || {});
    if (error) return res.status(400).json({ success: false, message: error });

    const since = new Date(Date.now() - DUPLICATE_WINDOW_MS);
    const recent = await FdpTeacherAttendance.findOne({
      mobileNumber: value.mobileNumber,
      submittedAt: { $gte: since },
    })
      .select('_id')
      .lean();

    if (!recent) {
      await FdpTeacherAttendance.create({ ...value, submittedAt: new Date() });
    }

    return res.status(200).json({ success: true, message: 'Attendance recorded successfully' });
  } catch (err) {
    if (err.name === 'ValidationError') {
      const msg = Object.values(err.errors)
        .map((e) => e.message)
        .join('; ');
      return res.status(400).json({ success: false, message: msg || 'Validation failed' });
    }
    console.error('[submitFdpTeacherAttendance] Error:', err);
    return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
};

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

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

function buildSearchQuery(q) {
  const term = str(q);
  if (!term) return null;
  const rx = { $regex: escapeRegex(term), $options: 'i' };
  return { $or: [{ name: rx }, { mobileNumber: rx }, { schoolOrCollege: rx }, { city: rx }] };
}

function mapRow(r) {
  return {
    id: r._id,
    name: r.name,
    mobileNumber: r.mobileNumber,
    teachingSubject: r.teachingSubject,
    schoolOrCollege: r.schoolOrCollege,
    city: r.city,
    timestamp: r.submittedAt,
  };
}

exports.getFdpTeacherAttendance = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(ADMIN_LIST_MAX_LIMIT, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const skip = (page - 1) * limit;

    const match = {};
    const dateRange = buildDateRange(req.query.from, req.query.to);
    if (dateRange) match.submittedAt = dateRange;
    const subject = str(req.query.subject);
    if (subject && FDP_TEACHING_SUBJECTS.includes(subject)) match.teachingSubject = subject;
    const search = buildSearchQuery(req.query.q);
    if (search) Object.assign(match, search);

    const uniqueByMobile = String(req.query.uniqueByMobile || '').toLowerCase() === 'true';
    const sortDirection = String(req.query.dedupeMode || 'latest').toLowerCase() === 'oldest' ? 1 : -1;

    const [totalRecords, uniqueAgg] = await Promise.all([
      FdpTeacherAttendance.countDocuments(match),
      FdpTeacherAttendance.aggregate([
        { $match: match },
        { $group: { _id: '$mobileNumber' } },
        { $count: 'uniqueAttendees' },
      ]),
    ]);
    const uniqueAttendees = uniqueAgg[0]?.uniqueAttendees || 0;
    const stats = {
      totalRecords,
      uniqueAttendees,
      duplicateCount: Math.max(0, totalRecords - uniqueAttendees),
    };

    // One row per mobile number (latest or oldest submission kept), like the other attendance pages.
    const records = uniqueByMobile
      ? await FdpTeacherAttendance.aggregate([
          { $match: match },
          { $sort: { submittedAt: sortDirection } },
          { $group: { _id: '$mobileNumber', record: { $first: '$$ROOT' } } },
          { $replaceRoot: { newRoot: '$record' } },
          { $sort: { submittedAt: -1 } },
          { $skip: skip },
          { $limit: limit },
        ])
      : await FdpTeacherAttendance.find(match).sort({ submittedAt: -1 }).skip(skip).limit(limit).lean();

    const total = uniqueByMobile ? uniqueAttendees : totalRecords;

    return res.status(200).json({
      success: true,
      data: records.map(mapRow),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) || 1 },
      stats,
    });
  } catch (err) {
    console.error('[getFdpTeacherAttendance] Error:', err);
    return res.status(500).json({ success: false, message: 'Something went wrong.' });
  }
};
