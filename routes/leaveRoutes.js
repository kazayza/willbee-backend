const express = require('express');
const router = express.Router();
const leaveController = require('../controllers/leaveController');

// 🏷️ أنواع الإجازات
router.get('/types', leaveController.getTypes);
router.post('/types', leaveController.createType);
router.put('/types/:id', leaveController.updateType);

// 💰 الأرصدة
router.get('/balances/mine', leaveController.myBalances);
router.get('/balances', leaveController.allBalances);
router.put('/balances', leaveController.adjustBalance);
router.post('/rollover', leaveController.rollover);

// 📝 الطلبات
router.post('/requests', leaveController.createRequest);
router.get('/requests/mine', leaveController.myRequests);
router.get('/requests', leaveController.listRequests);
router.post('/requests/:id/decide', leaveController.decideRequest);
router.post('/requests/:id/cancel', leaveController.cancelRequest);

module.exports = router;
