const express = require('express');
const router = express.Router();
const profileController = require('../controllers/profileController');

// 👤 ملفي — بيانات الموظف الخاصة به وحده
router.get('/me', profileController.getMyProfile);

module.exports = router;
