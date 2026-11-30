const express = require('express');
const router = express.Router();
const controller = require('../controllers/checkinController');

// 🕐 الحضور والانصراف بالبصمة — المرحلة الثانية
router.get('/branches-settings', controller.getBranchesSettings); // إعدادات كل الفروع
router.put('/branches/:id/settings', controller.updateBranchSettings); // حفظ إعدادات فرع
router.get('/holidays', controller.getHolidays);          // العطلات الرسمية
router.post('/holidays', controller.addHoliday);          // إضافة عطلة
router.delete('/holidays/:id', controller.deleteHoliday); // حذف عطلة
router.get('/status', controller.getStatus);              // حالة اليوم لموظف
router.post('/in', controller.checkIn);                   // تسجيل حضور
router.post('/out', controller.checkOut);                 // تسجيل انصراف
router.post('/manual', controller.manualEntry);           // تسجيل يدوي (مدير)
router.get('/day', controller.getDay);                    // عرض يوم لفرع
router.get('/employees/:id/rights', controller.getRights);   // حقوق حضور موظف
router.put('/employees/:id/rights', controller.updateRights); // تعديل الحقوق
router.post('/permissions', controller.createPermission);      // طلب إذن جديد
router.get('/permissions/mine', controller.listMyPermissions); // طلبات موظف
router.get('/permissions', controller.listPermissions);        // طلبات للمدير
router.post('/permissions/:id/decide', controller.decidePermission); // اعتماد/رفض

module.exports = router;
