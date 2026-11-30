const express = require('express');
const router = express.Router();
const profileController = require('../controllers/profileController');

// 👤 ملفي — بيانات الموظف الخاصة به وحده
router.get('/me', profileController.getMyProfile);
router.get('/attendance', profileController.getMyAttendance);

module.exports = router;
