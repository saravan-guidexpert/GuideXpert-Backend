const express = require('express');
const router = express.Router();
const { submitFdpTeacherAttendance } = require('../controllers/fdpTeacherAttendanceController');

router.post('/submit', submitFdpTeacherAttendance);

module.exports = router;
