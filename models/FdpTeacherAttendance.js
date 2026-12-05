const mongoose = require('mongoose');

const FDP_TEACHING_SUBJECTS = [
  'Physics',
  'Chemistry',
  'Maths',
  'Statistics',
  'Computer Science',
  'Biology',
  'Commerce',
  'Arts',
  'Kannada',
  'English',
  'Sanskrit',
  'Social Science',
  'Others',
];

const fdpTeacherAttendanceSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, minlength: 2, maxlength: 100 },
    mobileNumber: {
      type: String,
      required: true,
      trim: true,
      match: [/^[6-9]\d{9}$/, 'Enter a valid 10-digit mobile number'],
    },
    teachingSubject: { type: String, required: true, enum: FDP_TEACHING_SUBJECTS },
    schoolOrCollege: { type: String, required: true, trim: true, minlength: 2, maxlength: 150 },
    city: { type: String, required: true, trim: true, minlength: 2, maxlength: 80 },
    submittedAt: { type: Date, default: Date.now },
  },
  { collection: 'fdpTeacherAttendance' }
);

fdpTeacherAttendanceSchema.index({ submittedAt: -1 });
fdpTeacherAttendanceSchema.index({ mobileNumber: 1, submittedAt: -1 });

module.exports = mongoose.model('FdpTeacherAttendance', fdpTeacherAttendanceSchema);
module.exports.FDP_TEACHING_SUBJECTS = FDP_TEACHING_SUBJECTS;
