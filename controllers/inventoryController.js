const { sql } = require('../config/db');

// ═══════════════════════════════════════════════════════════════
// 📦 المخازن — المرحلة 1: الأصناف ومتغيراتها + الجرد الافتتاحي
//    + المخزون الحالي. الرصيد لكل (متغير × فرع)، وكل حركة في دفتر
//    لا يُعدّل. المخزن الرئيسي في فرع شمس الابداع (1) والتحويلات
//    والبيع والشراء المرتبط بالإيراد والمصروف في مراحل تالية.
// ═══════════════════════════════════════════════════════════════

const EGYPT_TS =
    "GETUTCDATE() AT TIME ZONE 'UTC' AT TIME ZONE 'Egypt Standard Time'";

const auditLog = async (action, table, recordId, oldObj, newObj) => {
    try {
        const r = new sql.Request();
        r.input('rec', sql.Int, recordId ?? null);
        r.input('old', sql.NVarChar, oldObj ? JSON.stringify(oldObj) : null);
        r.input('new', sql.NVarChar, newObj ? JSON.stringify(newObj) : null);
        await r.query(`
            INSERT INTO tbl_AuditLog (UserID, ActionType, TableName, RecordID, OldValues, NewValues, Timestamp)
            VALUES (NULL, '${action}', '${table}', @rec, @old, @new, ${EGYPT_TS})
        `);
    } catch (e) {
        console.error(`audit log failed (${table}/${action}):`, e.message);
    }
};

// ───────────────────────────────────────────────
// 📋 الأصناف ومتغيراتها
// ───────────────────────────────────────────────
exports.getItems = async (req, res) => {
    try {
        const items = await sql.query(`
            SELECT i.ItemID, i.ItemName, i.IncomeKindID, k.incomeKind AS KindName,
                   i.UnitName, i.DefaultPrice, i.MinAlert, i.FreeFirstPerChild, i.IsActive
            FROM tbl_Item i
            LEFT JOIN tbl_incomeKind k ON k.ID = i.IncomeKindID
            ORDER BY i.ItemName
        `);
        const variants = await sql.query(`
            SELECT VariantID, ItemID, VariantLabel, SortOrder, IsActive
            FROM tbl_ItemVariant ORDER BY ItemID, SortOrder, VariantID
        `);
        const byItem = new Map();
        for (const v of variants.recordset) {
            if (!byItem.has(v.ItemID)) byItem.set(v.ItemID, []);
            byItem.get(v.ItemID).push(v);
        }
        res.json(items.recordset.map(i => ({ ...i, variants: byItem.get(i.ItemID) || [] })));
    } catch (err) {
        res.status(500).json({ message: 'خطأ في جلب الأصناف', error: err.message });
    }
};

exports.createItem = async (req, res) => {
    try {
        const { name, incomeKindId, unitName, defaultPrice, minAlert, freeFirstPerChild } = req.body;
        if (!name || !name.trim()) return res.status(400).json({ message: 'اسم الصنف مطلوب' });
        const r = new sql.Request();
        r.input('name', sql.NVarChar, name.trim());
        r.input('kind', sql.Int, incomeKindId ?? null);
        r.input('unit', sql.NVarChar, (unitName || 'قطعة').trim());
        r.input('price', sql.Decimal(18, 2), Number(defaultPrice) || 0);
        r.input('alert', sql.Int, Number.isFinite(+minAlert) ? +minAlert : 5);
        r.input('free1', sql.Bit, freeFirstPerChild ? 1 : 0);
        const out = await r.query(`
            INSERT INTO tbl_Item (ItemName, IncomeKindID, UnitName, DefaultPrice, MinAlert, FreeFirstPerChild)
            VALUES (@name, @kind, @unit, @price, @alert, @free1);
            SELECT SCOPE_IDENTITY() AS ItemID;
        `);
        const id = out.recordset[0].ItemID;
        await auditLog('Add', 'tbl_Item', id, null, { name: name.trim() });
        res.status(201).json({ itemId: id, message: 'تمت إضافة الصنف' });
    } catch (err) {
        res.status(500).json({ message: 'خطأ في إضافة الصنف', error: err.message });
    }
};

exports.updateItem = async (req, res) => {
    try {
        const id = parseInt(req.params.id);
        const { name, incomeKindId, unitName, defaultPrice, minAlert, freeFirstPerChild, isActive } = req.body;
        if (!name || !name.trim()) return res.status(400).json({ message: 'اسم الصنف مطلوب' });
        const r = new sql.Request();
        r.input('id', sql.Int, id);
        r.input('name', sql.NVarChar, name.trim());
        r.input('kind', sql.Int, incomeKindId ?? null);
        r.input('unit', sql.NVarChar, (unitName || 'قطعة').trim());
        r.input('price', sql.Decimal(18, 2), Number(defaultPrice) || 0);
        r.input('alert', sql.Int, Number.isFinite(+minAlert) ? +minAlert : 5);
        r.input('free1', sql.Bit, freeFirstPerChild ? 1 : 0);
        r.input('active', sql.Bit, isActive === false ? 0 : 1);
        await r.query(`
            UPDATE tbl_Item SET ItemName=@name, IncomeKindID=@kind, UnitName=@unit,
                DefaultPrice=@price, MinAlert=@alert, FreeFirstPerChild=@free1, IsActive=@active
            WHERE ItemID=@id
        `);
        await auditLog('Update', 'tbl_Item', id, null, { name: name.trim() });
        res.json({ message: 'تم تحديث الصنف' });
    } catch (err) {
        res.status(500).json({ message: 'خطأ في تحديث الصنف', error: err.message });
    }
};

exports.addVariant = async (req, res) => {
    try {
        const itemId = parseInt(req.params.id);
        const { label } = req.body;
        if (!label || !label.trim()) return res.status(400).json({ message: 'اسم المتغير مطلوب' });
        const r = new sql.Request();
        r.input('item', sql.Int, itemId);
        r.input('label', sql.NVarChar, label.trim());
        const dup = await r.query(`
            SELECT VariantID FROM tbl_ItemVariant WHERE ItemID=@item AND VariantLabel=@label
        `);
        if (dup.recordset.length) return res.status(400).json({ message: 'هذا المتغير موجود من قبل لهذا الصنف' });
        const out = await r.query(`
            INSERT INTO tbl_ItemVariant (ItemID, VariantLabel, SortOrder)
            VALUES (@item, @label, (SELECT ISNULL(MAX(SortOrder),0)+1 FROM tbl_ItemVariant WHERE ItemID=@item));
            SELECT SCOPE_IDENTITY() AS VariantID;
        `);
        res.status(201).json({ variantId: out.recordset[0].VariantID, message: 'تمت إضافة المتغير' });
    } catch (err) {
        res.status(500).json({ message: 'خطأ في إضافة المتغير', error: err.message });
    }
};

// إضافة مجموعة متغيرات دفعة واحدة (قوالب المقاسات والمراحل) — يتخطى الموجود
exports.bulkVariants = async (req, res) => {
    try {
        const itemId = parseInt(req.params.id);
        const labels = (req.body.labels || []).map(x => String(x).trim()).filter(Boolean);
        if (!labels.length) return res.status(400).json({ message: 'لا توجد متغيرات' });
        let added = 0;
        for (const label of labels) {
            const r = new sql.Request();
            r.input('item', sql.Int, itemId);
            r.input('label', sql.NVarChar, label);
            const dup = await r.query(`SELECT VariantID FROM tbl_ItemVariant WHERE ItemID=@item AND VariantLabel=@label`);
            if (dup.recordset.length) continue;
            await r.query(`
                INSERT INTO tbl_ItemVariant (ItemID, VariantLabel, SortOrder)
                VALUES (@item, @label, (SELECT ISNULL(MAX(SortOrder),0)+1 FROM tbl_ItemVariant WHERE ItemID=@item))
            `);
            added++;
        }
        res.json({ added, message: `تمت إضافة ${added} متغير` });
    } catch (err) {
        res.status(500).json({ message: 'خطأ في إضافة المتغيرات', error: err.message });
    }
};

exports.updateVariant = async (req, res) => {
    try {
        const id = parseInt(req.params.id);
        const { label, isActive } = req.body;
        const r = new sql.Request();
        r.input('id', sql.Int, id);
        r.input('label', sql.NVarChar, (label || '').trim());
        r.input('active', sql.Bit, isActive === false ? 0 : 1);
        await r.query(`
            UPDATE tbl_ItemVariant
            SET VariantLabel = CASE WHEN @label = '' THEN VariantLabel ELSE @label END,
                IsActive = @active
            WHERE VariantID = @id
        `);
        res.json({ message: 'تم تحديث المتغير' });
    } catch (err) {
        res.status(500).json({ message: 'خطأ في تحديث المتغير', error: err.message });
    }
};

// ───────────────────────────────────────────────
// 📊 المخزون الحالي
// ───────────────────────────────────────────────
exports.getStock = async (req, res) => {
    try {
        const branchId = req.query.branchId ? parseInt(req.query.branchId) : null;
        const includeZero = req.query.includeZero === '1';
        const r = new sql.Request();
        r.input('branch', sql.Int, branchId);
        const result = await r.query(`
            SELECT i.ItemID, i.ItemName, i.MinAlert, i.FreeFirstPerChild, i.IsActive AS ItemActive,
                   v.VariantID, v.VariantLabel, v.IsActive AS VariantActive,
                   ISNULL(SUM(b.Qty), 0) AS Qty,
                   ISNULL(MAX(b.LastCost), 0) AS LastCost
            FROM tbl_ItemVariant v
            JOIN tbl_Item i ON i.ItemID = v.ItemID
            LEFT JOIN tbl_StockBalance b ON b.VariantID = v.VariantID
                 AND (@branch IS NULL OR b.BranchID = @branch)
            GROUP BY i.ItemID, i.ItemName, i.MinAlert, i.FreeFirstPerChild, i.IsActive,
                     v.VariantID, v.VariantLabel, v.IsActive
            ORDER BY i.ItemName, v.VariantID
        `);
        let rows = result.recordset.map(x => ({
            ...x,
            lowStock: x.Qty > 0 && x.Qty <= x.MinAlert,
            outOfStock: x.Qty <= 0,
        }));
        if (!includeZero) rows = rows.filter(x => x.Qty !== 0);
        const totalQty = rows.reduce((s, x) => s + x.Qty, 0);
        const totalValue = rows.reduce((s, x) => s + x.Qty * x.LastCost, 0);
        res.json({ rows, totalQty, totalValue });
    } catch (err) {
        res.status(500).json({ message: 'خطأ في جلب المخزون', error: err.message });
    }
};

// ───────────────────────────────────────────────
// 🧮 الجرد الافتتاحي (لكل فرع): يُكتب مرة، ويصحح بإعادة كتابته
//    ما دامت لا توجد حركات أخرى (شراء/بيع/تحويل) للمتغير في الفرع.
// ───────────────────────────────────────────────
exports.postOpening = async (req, res) => {
    try {
        const { branchId, lines, byName } = req.body;
        if (!branchId) return res.status(400).json({ message: 'الفرع مطلوب' });
        if (!Array.isArray(lines) || !lines.length) return res.status(400).json({ message: 'لا توجد سطور جرد' });

        // فحص: أي متغير له حركات غير افتتاحية في هذا الفرع يُرفض
        for (const ln of lines) {
            const chk = new sql.Request();
            chk.input('v', sql.Int, ln.variantId);
            chk.input('b', sql.Int, branchId);
            const ex = await chk.query(`
                SELECT COUNT(*) AS c FROM tbl_StockMovement
                WHERE VariantID=@v AND BranchID=@b AND MovementType <> 'opening'
            `);
            if (ex.recordset[0].c > 0) {
                return res.status(400).json({
                    message: 'يوجد صنف له حركات شراء أو بيع في هذا الفرع — لا يمكن إعادة الجرد الافتتاحي له',
                });
            }
        }

        const tx = new sql.Transaction();
        await tx.begin();
        try {
            for (const ln of lines) {
                const qty = Math.max(0, parseInt(ln.qty) || 0);
                const r = new sql.Request(tx);
                r.input('v', sql.Int, ln.variantId);
                r.input('b', sql.Int, branchId);
                r.input('q', sql.Int, qty);
                r.input('by', sql.NVarChar, byName || null);
                await r.query(`DELETE FROM tbl_StockMovement WHERE VariantID=@v AND BranchID=@b AND MovementType='opening'`);
                if (qty > 0) {
                    await r.query(`
                        INSERT INTO tbl_StockMovement
                            (VariantID, BranchID, MovementType, QtyChange, RefType, Notes, CreatedBy, CreatedAt)
                        VALUES (@v, @b, 'opening', @q, 'opening', N'جرد افتتاحي', @by, ${EGYPT_TS})
                    `);
                }
                await r.query(`
                    MERGE tbl_StockBalance AS t
                    USING (SELECT @v AS VariantID, @b AS BranchID) AS s
                    ON t.VariantID = s.VariantID AND t.BranchID = s.BranchID
                    WHEN MATCHED THEN UPDATE SET Qty = @q
                    WHEN NOT MATCHED THEN INSERT (VariantID, BranchID, Qty) VALUES (@v, @b, @q);
                `);
            }
            await tx.commit();
        } catch (e) {
            await tx.rollback();
            throw e;
        }
        await auditLog('Add', 'tbl_StockMovement', null, null, { opening: branchId, lines: lines.length });
        res.status(201).json({ message: 'تم حفظ الجرد الافتتاحي' });
    } catch (err) {
        res.status(500).json({ message: 'خطأ في حفظ الجرد', error: err.message });
    }
};

// ───────────────────────────────────────────────
// 📜 حركات متغير (للعرض والمراجعة)
// ───────────────────────────────────────────────
exports.getMovements = async (req, res) => {
    try {
        const r = new sql.Request();
        r.input('v', sql.Int, parseInt(req.query.variantId) || 0);
        r.input('b', sql.Int, req.query.branchId ? parseInt(req.query.branchId) : null);
        const result = await r.query(`
            SELECT TOP 200 m.MovementID, m.MovementType, m.QtyChange, m.UnitCost,
                   m.RefType, m.RefID, m.ChildID, m.Notes, m.CreatedBy, m.CreatedAt,
                   m.BranchID
            FROM tbl_StockMovement m
            WHERE m.VariantID = @v AND (@b IS NULL OR m.BranchID = @b)
            ORDER BY m.MovementID DESC
        `);
        res.json(result.recordset);
    } catch (err) {
        res.status(500).json({ message: 'خطأ في جلب الحركات', error: err.message });
    }
};
