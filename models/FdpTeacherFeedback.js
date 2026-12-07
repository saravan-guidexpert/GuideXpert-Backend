const mongoose = require('mongoose');
const { FDP_TEACHING_SUBJECTS } = require('./FdpTeacherAttendance');

const fdpTeacherFeedbackSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, minlength: 2, maxlength: 100 },
    mobileNumber: {
      type: String,
      required: true,
      trim: true,
      match: [/^[6-9]\d{9}$/, 'Enter a valid 10-digit mobile number'],
    },
    email: { type: String, trim: true, lowercase: true, maxlength: 120, default: '' },
    teachingSubject: { type: String, required: true, enum: FDP_TEACHING_SUBJECTS },
    schoolOrCollege: { type: String, required: true, trim: true, minlength: 2, maxlength: 150 },
    city: { type: String, required: true, trim: true, minlength: 2, maxlength: 80 },
    rating: { type: Number, required: true, min: 1, max: 5 },
    feedback: { type: String, trim: true, maxlength: 1000, default: '' },
    /** True when the number matched an FDP attendance record at submit time. */
    attendanceMatched: { type: Boolean, default: false },
    submittedAt: { type: Date, default: Date.now },
  },
  { collection: 'fdpTeacherFeedback' }
);

fdpTeacherFeedbackSchema.index({ submittedAt: -1 });
fdpTeacherFeedbackSchema.index({ mobileNumber: 1, submittedAt: -1 });

module.exports = mongoose.model('FdpTeacherFeedback', fdpTeacherFeedbackSchema);
