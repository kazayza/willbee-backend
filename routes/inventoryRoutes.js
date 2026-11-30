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

module.exports = router;
