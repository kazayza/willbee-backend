const express = require('express');
const router = express.Router();
const inventoryController = require('../controllers/inventoryController');

// 📦 الأصناف ومتغيراتها
router.get('/items', inventoryController.getItems);
router.post('/items', inventoryController.createItem);
router.put('/items/:id', inventoryController.updateItem);
router.post('/items/:id/variants', inventoryController.addVariant);
router.post('/items/:id/variants/bulk', inventoryController.bulkVariants);
router.put('/variants/:id', inventoryController.updateVariant);

// 📊 المخزون والجرد والحركات
router.get('/stock', inventoryController.getStock);
router.post('/opening', inventoryController.postOpening);
router.get('/movements', inventoryController.getMovements);
router.get('/free-first', inventoryController.freeFirstCheck);
router.get('/ref-movements', inventoryController.refMovements);

// 🔁 التحويلات والتسويات والتقارير
router.post('/transfers', inventoryController.createTransfer);
router.get('/transfers', inventoryController.listTransfers);
router.post('/transfers/:id/receive', inventoryController.receiveTransfer);
router.post('/adjust', inventoryController.adjustStock);
router.get('/reports/item-sales', inventoryController.itemSalesReport);

module.exports = router;
