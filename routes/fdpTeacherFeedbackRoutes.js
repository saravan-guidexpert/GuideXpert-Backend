const express = require('express');
const router = express.Router();
const { lookupFdpTeacher, submitFdpTeacherFeedback } = require('../controllers/fdpTeacherFeedbackController');

router.get('/lookup', lookupFdpTeacher);
router.post('/submit', submitFdpTeacherFeedback);

module.exports = router;
