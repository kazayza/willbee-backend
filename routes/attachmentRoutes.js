const express = require('express');
const router = express.Router();
const controller = require('../controllers/attachmentController');

// 📎 المرفقات الموحدة — صور ومستندات الأطفال والموظفين (Cloudflare R2)
router.post('/presign', controller.presignUpload);   // رابط رفع موقّع
router.post('/', controller.saveAttachment);          // حفظ المرجع بعد الرفع
router.get('/photos', controller.photosBatch);        // صور جماعية للقوائم
router.get('/', controller.listAttachments);          // قائمة مرفقات جهة
router.delete('/:id', controller.deleteAttachment);   // حذف مرفق

module.exports = router;
