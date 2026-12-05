const FdpTeacherAttendance = require('../models/FdpTeacherAttendance');
const FdpTeacherFeedback = require('../models/FdpTeacherFeedback');
const { FDP_TEACHING_SUBJECTS } = FdpTeacherAttendance;
const { ADMIN_LIST_MAX_LIMIT } = require('../constants/listPagination');
const {
  EMAIL_RE,
  str,
  normalizeMobile,
  buildDateRange,
  buildSearchQuery,
} = require('../utils/fdpFormHelpers');

/** A repeat submission from the same number inside this window is treated as an accidental double-submit. */
const DUPLICATE_WINDOW_MS = 5 * 60 * 1000;

const MOBILE_RE = /^[6-9]\d{9}$/;

/**
 * GET /api/fdp-teacher-feedback/lookup?mobileNumber=XXXXXXXXXX
 * Returns the teacher's latest FDP attendance details so the feedback form can pre-fill itself.
 */
exports.lookupFdpTeacher = async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const mobileNumber = normalizeMobile(req.query.mobileNumber);
    if (!MOBILE_RE.test(mobileNumber)) {
      return res.status(400).json({ success: false, message: 'Enter a valid 10-digit mobile number.' });
    }

    const record = await FdpTeacherAttendance.findOne({ mobileNumber })
      .sort({ submittedAt: -1 })
      .select('name teachingSubject schoolOrCollege city')
      .lean();

    if (!record) return res.status(200).json({ success: true, found: false });

    return res.status(200).json({
      success: true,
      found: true,
      data: {
        name: record.name,
        teachingSubject: record.teachingSubject,
        schoolOrCollege: record.schoolOrCollege,
        city: record.city,
      },
    });
  } catch (err) {
    console.error('[lookupFdpTeacher] Error:', err);
    return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
};

function validate(body) {
  const name = str(body.name);
  const mobileNumber = normalizeMobile(body.mobileNumber);
  const email = str(body.email).toLowerCase();
  const teachingSubject = str(body.teachingSubject);
  const schoolOrCollege = str(body.schoolOrCollege);
  const city = str(body.city);
  const rating = Number(body.rating);
  const feedback = typeof body.feedback === 'string' ? body.feedback.trim() : '';

  if (!MOBILE_RE.test(mobileNumber)) return { error: 'Enter a valid 10-digit mobile number.' };
  if (name.length < 2) return { error: 'Please enter your name (at least 2 characters).' };
  if (name.length > 100) return { error: 'Name must be at most 100 characters.' };
  if (email && (email.length > 120 || !EMAIL_RE.test(email))) return { error: 'Enter a valid email address.' };
  if (!FDP_TEACHING_SUBJECTS.includes(teachingSubject)) return { error: 'Please select your teaching subject.' };
  if (schoolOrCollege.length < 2) return { error: 'Please enter your school or college.' };
  if (schoolOrCollege.length > 150) return { error: 'School / College must be at most 150 characters.' };
  if (city.length < 2) return { error: 'Please enter your city.' };
  if (city.length > 80) return { error: 'City must be at most 80 characters.' };
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) return { error: 'Please select a rating from 1 to 5.' };
  if (feedback.length > 1000) return { error: 'Feedback must be at most 1000 characters.' };

  return { value: { name, mobileNumber, email, teachingSubject, schoolOrCollege, city, rating, feedback } };
}

exports.submitFdpTeacherFeedback = async (req, res) => {
  try {
    const { value, error } = validate(req.body || {});
    if (error) return res.status(400).json({ success: false, message: error });

    const since = new Date(Date.now() - DUPLICATE_WINDOW_MS);
    const recent = await FdpTeacherFeedback.findOne({
      mobileNumber: value.mobileNumber,
      submittedAt: { $gte: since },
    })
      .select('_id')
      .lean();

    if (!recent) {
      const attended = await FdpTeacherAttendance.exists({ mobileNumber: value.mobileNumber });
      await FdpTeacherFeedback.create({
        ...value,
        attendanceMatched: Boolean(attended),
        submittedAt: new Date(),
      });
    }

    return res.status(200).json({ success: true, message: 'Feedback submitted successfully' });
  } catch (err) {
    if (err.name === 'ValidationError') {
      const msg = Object.values(err.errors)
        .map((e) => e.message)
        .join('; ');
      return res.status(400).json({ success: false, message: msg || 'Validation failed' });
    }
    console.error('[submitFdpTeacherFeedback] Error:', err);
    return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
};

function mapRow(r) {
  return {
    id: r._id,
    name: r.name,
    mobileNumber: r.mobileNumber,
    email: r.email || '',
    teachingSubject: r.teachingSubject,
    schoolOrCollege: r.schoolOrCollege,
    city: r.city,
    rating: r.rating,
    feedback: r.feedback || '',
    timestamp: r.submittedAt,
  };
}

/** GET /api/admin/fdp-teacher-feedback — same filters and dedupe options as the attendance list. */
exports.getFdpTeacherFeedback = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(ADMIN_LIST_MAX_LIMIT, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const skip = (page - 1) * limit;

    const match = {};
    const dateRange = buildDateRange(req.query.from, req.query.to);
    if (dateRange) match.submittedAt = dateRange;
    const subject = str(req.query.subject);
    if (subject && FDP_TEACHING_SUBJECTS.includes(subject)) match.teachingSubject = subject;
    const search = buildSearchQuery(req.query.q, ['name', 'mobileNumber', 'email', 'schoolOrCollege', 'city', 'feedback']);
    if (search) Object.assign(match, search);

    const uniqueByMobile = String(req.query.uniqueByMobile || '').toLowerCase() === 'true';
    const sortDirection = String(req.query.dedupeMode || 'latest').toLowerCase() === 'oldest' ? 1 : -1;

    const [totalRecords, uniqueAgg, ratingAgg] = await Promise.all([
      FdpTeacherFeedback.countDocuments(match),
      FdpTeacherFeedback.aggregate([
        { $match: match },
        { $group: { _id: '$mobileNumber' } },
        { $count: 'uniqueAttendees' },
      ]),
      FdpTeacherFeedback.aggregate([{ $match: match }, { $group: { _id: null, avg: { $avg: '$rating' } } }]),
    ]);
    const uniqueAttendees = uniqueAgg[0]?.uniqueAttendees || 0;
    const averageRating = ratingAgg[0]?.avg != null ? Math.round(ratingAgg[0].avg * 10) / 10 : null;
    const stats = {
      totalRecords,
      uniqueAttendees,
      duplicateCount: Math.max(0, totalRecords - uniqueAttendees),
      averageRating,
    };

    const records = uniqueByMobile
      ? await FdpTeacherFeedback.aggregate([
          { $match: match },
          { $sort: { submittedAt: sortDirection } },
          { $group: { _id: '$mobileNumber', record: { $first: '$$ROOT' } } },
          { $replaceRoot: { newRoot: '$record' } },
          { $sort: { submittedAt: -1 } },
          { $skip: skip },
          { $limit: limit },
        ])
      : await FdpTeacherFeedback.find(match).sort({ submittedAt: -1 }).skip(skip).limit(limit).lean();

    const total = uniqueByMobile ? uniqueAttendees : totalRecords;

    return res.status(200).json({
      success: true,
      data: records.map(mapRow),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) || 1 },
      stats,
    });
  } catch (err) {
    console.error('[getFdpTeacherFeedback] Error:', err);
    return res.status(500).json({ success: false, message: 'Something went wrong.' });
  }
};
