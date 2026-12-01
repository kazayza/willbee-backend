const { sql } = require('../config/db');
const stock = require('../utils/stock');
const { createAndPushNotification } = require('./notificationController');

// 🔔 إشعار الأدمن + مستخدمي فرع معيّن (المربوطين بموظفين فيه) — للتحويلات
const notifyBranchAndAdmins = async (branchId, title, message, relatedId) => {
    try {
        const r = new sql.Request();
        r.input('b', sql.Int, branchId);
        const res = await r.query(`
            SELECT DISTINCT u.UserId FROM tbl_users u
            LEFT JOIN tbl_empolyee e ON e.ID = u.EmpID
            WHERE ISNULL(u.IsActive, 1) = 1 AND (u.Role = 'Admin' OR e.BranchID = @b)
        `);
        for (const u of res.recordset) {
            await createAndPushNotification(u.UserId, title, message, 'Inventory', 'transfer', relatedId);
        }
    } catch (e) {
        console.error('transfer notify failed:', e.message);
    }
};

// أسماء فرعين + بيانات صنف لرسائل الإشعارات
const transferNames = async (variantId, fromBranchId, toBranchId) => {
    const vi = await stock.getVariantItem(null, variantId);
    const r = new sql.Request();
    r.input('f', sql.Int, fromBranchId);
    r.input('t', sql.Int, toBranchId);
    const res = await r.query(`
        SELECT (SELECT branchName FROM tbl_Branch WHERE IDbranch = @f) AS FromName,
               (SELECT branchName FROM tbl_Branch WHERE IDbranch = @t) AS ToName
    `);
    return {
        itemLabel: vi ? `${vi.ItemName} — ${vi.VariantLabel}` : 'صنف',
        fromName: res.recordset[0]?.FromName || '',
        toName: res.recordset[0]?.ToName || '',
    };
};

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

// ───────────────────────────────────────────────
// 🎁 فحص «أول مرة مجانًا» (شانل بوك) لطفل وصنف
// ───────────────────────────────────────────────
exports.freeFirstCheck = async (req, res) => {
    try {
        const itemId = parseInt(req.query.itemId) || 0;
        const childId = parseInt(req.query.childId) || 0;
        const eligible = await stock.freeFirstEligible(null, itemId, childId);
        res.json({ eligible });
    } catch (err) {
        res.status(500).json({ message: 'خطأ في الفحص', error: err.message });
    }
};

// ───────────────────────────────────────────────
// 🔁 التحويلات بين الفروع: إرسال (خصم فوري وحالة «في الطريق»)
//    ثم استلام من الفرع المستلم بالعدد الواصل فعليًا.
// ───────────────────────────────────────────────
exports.createTransfer = async (req, res) => {
    const { variantId, fromBranchId, toBranchId, qty, byName, notes } = req.body;
    if (!variantId || !fromBranchId || !toBranchId || !qty || qty <= 0) {
        return res.status(400).json({ message: 'بيانات التحويل ناقصة' });
    }
    if (fromBranchId === toBranchId) {
        return res.status(400).json({ message: 'لا يمكن التحويل لنفس الفرع' });
    }
    const tx = new sql.Transaction();
    try {
        await tx.begin();
        const bal = await stock.getBalance(tx, variantId, fromBranchId);
        if (bal.Qty < qty) {
            await tx.rollback();
            return res.status(400).json({ message: `رصيد الفرع المرسل لا يكفي: المتاح ${bal.Qty} والمطلوب ${qty}` });
        }
        const r = new sql.Request(tx);
        r.input('v', sql.Int, variantId);
        r.input('from', sql.Int, fromBranchId);
        r.input('to', sql.Int, toBranchId);
        r.input('q', sql.Int, qty);
        r.input('cost', sql.Decimal(18, 2), bal.LastCost || 0);
        r.input('by', sql.NVarChar, byName || null);
        r.input('notes', sql.NVarChar, notes || null);
        const out = await r.query(`
            INSERT INTO tbl_StockTransfer (VariantID, FromBranchID, ToBranchID, QtySent, UnitCost, SentBy, Notes, SentAt)
            VALUES (@v, @from, @to, @q, @cost, @by, @notes, ${stock.EGYPT_TS});
            SELECT SCOPE_IDENTITY() AS TransferID;
        `);
        const transferId = out.recordset[0].TransferID;
        await stock.applyMovement(tx, {
            variantId, branchId: fromBranchId, type: 'transfer_out', qtyChange: -qty,
            refType: 'transfer', refId: transferId, notes: 'تحويل صادر', byName,
        });
        await tx.commit();
        await auditLog('Add', 'tbl_StockTransfer', transferId, null, { variantId, fromBranchId, toBranchId, qty });
        // 🔔 إشعار فرع الاستلام والأدمن بوجود تحويل في الطريق
        const names = await transferNames(variantId, fromBranchId, toBranchId);
        await notifyBranchAndAdmins(toBranchId,
            '🔁 تحويل مخزون في الطريق إليكم',
            `${names.itemLabel} • ${qty} قطعة من ${names.fromName} إلى ${names.toName} — بانتظار تأكيد الاستلام`,
            transferId);
        res.status(201).json({ transferId, message: 'تم إرسال التحويل — بانتظار استلام الفرع المستلم' });
    } catch (err) {
        try { await tx.rollback(); } catch (_) {}
        res.status(err.httpStatus || 500).json({ message: 'خطأ في إنشاء التحويل', error: err.message });
    }
};

exports.listTransfers = async (req, res) => {
    try {
        const r = new sql.Request();
        r.input('b', sql.Int, req.query.branchId ? parseInt(req.query.branchId) : null);
        r.input('st', sql.VarChar, req.query.status || null);
        const result = await r.query(`
            SELECT t.TransferID, t.VariantID, i.ItemName, v.VariantLabel,
                   t.FromBranchID, fb.branchName AS FromBranchName,
                   t.ToBranchID, tb.branchName AS ToBranchName,
                   t.QtySent, t.QtyReceived, t.UnitCost, t.Status,
                   t.SentBy, t.SentAt, t.ReceivedBy, t.ReceivedAt, t.Notes
            FROM tbl_StockTransfer t
            JOIN tbl_ItemVariant v ON v.VariantID = t.VariantID
            JOIN tbl_Item i ON i.ItemID = v.ItemID
            LEFT JOIN tbl_Branch fb ON fb.IDbranch = t.FromBranchID
            LEFT JOIN tbl_Branch tb ON tb.IDbranch = t.ToBranchID
            WHERE (@b IS NULL OR t.FromBranchID = @b OR t.ToBranchID = @b)
              AND (@st IS NULL OR t.Status = @st)
            ORDER BY t.TransferID DESC
        `);
        res.json(result.recordset);
    } catch (err) {
        res.status(500).json({ message: 'خطأ في جلب التحويلات', error: err.message });
    }
};

exports.receiveTransfer = async (req, res) => {
    const id = parseInt(req.params.id);
    const { qtyReceived, byName } = req.body;
    const tx = new sql.Transaction();
    try {
        await tx.begin();
        const chk = new sql.Request(tx);
        chk.input('id', sql.Int, id);
        const cur = await chk.query(`SELECT * FROM tbl_StockTransfer WHERE TransferID=@id`);
        const t = cur.recordset[0];
        if (!t) { await tx.rollback(); return res.status(404).json({ message: 'التحويل غير موجود' }); }
        if (t.Status !== 'sent') { await tx.rollback(); return res.status(400).json({ message: 'هذا التحويل تم استلامه من قبل' }); }
        const received = Math.max(0, Math.min(parseInt(qtyReceived) || 0, t.QtySent));
        if (received > 0) {
            await stock.applyMovement(tx, {
                variantId: t.VariantID, branchId: t.ToBranchID, type: 'transfer_in',
                qtyChange: received, unitCost: t.UnitCost,
                refType: 'transfer', refId: id, notes: 'استلام تحويل وارد', byName,
            });
        }
        const u = new sql.Request(tx);
        u.input('id', sql.Int, id);
        u.input('qr', sql.Int, received);
        u.input('by', sql.NVarChar, byName || null);
        u.input('st', sql.VarChar, received === t.QtySent ? 'received' : 'received_short');
        await u.query(`
            UPDATE tbl_StockTransfer
            SET QtyReceived=@qr, Status=@st, ReceivedBy=@by, ReceivedAt=${stock.EGYPT_TS}
            WHERE TransferID=@id
        `);
        await tx.commit();
        await auditLog('Update', 'tbl_StockTransfer', id, null, { received });
        // 🔔 إشعار فرع الإرسال والأدمن بتأكيد الاستلام (والعجز إن وُجد)
        const names2 = await transferNames(t.VariantID, t.FromBranchID, t.ToBranchID);
        const short = t.QtySent - received;
        await notifyBranchAndAdmins(t.FromBranchID,
            short > 0 ? '⚠️ استلام تحويل بعجز' : '✅ تم استلام تحويل مخزون',
            `${names2.itemLabel} • استلم ${names2.toName} ${received} من ${t.QtySent} قطعة${short > 0 ? ` — بعجز ${short} موثّق للمراجعة` : ''}`,
            id);
        res.json({
            message: received === t.QtySent
                ? 'تم استلام التحويل كاملًا'
                : `تم الاستلام بعجز ${t.QtySent - received} — موثّق للمراجعة`,
        });
    } catch (err) {
        try { await tx.rollback(); } catch (_) {}
        res.status(500).json({ message: 'خطأ في استلام التحويل', error: err.message });
    }
};

// ───────────────────────────────────────────────
// ⚖️ تسوية جرد: تثبيت العدد الفعلي بسبب واضح (حركة adjust بالفرق)
// ───────────────────────────────────────────────
exports.adjustStock = async (req, res) => {
    const { branchId, variantId, countedQty, reason, byName } = req.body;
    if (!branchId || !variantId || countedQty == null || !reason || !reason.trim()) {
        return res.status(400).json({ message: 'الفرع والصنف والعدد والسبب كلها مطلوبة' });
    }
    const tx = new sql.Transaction();
    try {
        await tx.begin();
        const bal = await stock.getBalance(tx, variantId, branchId);
        const diff = countedQty - bal.Qty;
        if (diff !== 0) {
            await stock.applyMovement(tx, {
                variantId, branchId, type: 'adjust', qtyChange: diff,
                refType: 'adjust', notes: reason.trim(), byName,
            });
        }
        await tx.commit();
        await auditLog('Update', 'tbl_StockBalance', null, null, { branchId, variantId, from: bal.Qty, to: countedQty, reason });
        res.json({ diff, message: diff === 0 ? 'العدد مطابق — لا توجد تسوية' : `تمت التسوية بفرق ${diff > 0 ? '+' : ''}${diff}` });
    } catch (err) {
        try { await tx.rollback(); } catch (_) {}
        res.status(500).json({ message: 'خطأ في التسوية', error: err.message });
    }
};

// ───────────────────────────────────────────────
// 📈 تقارير: مبيعات الأصناف + حركات مستند (للتعبئة عند التعديل)
// ───────────────────────────────────────────────
exports.itemSalesReport = async (req, res) => {
    try {
        const r = new sql.Request();
        r.input('from', sql.Date, req.query.from || null);
        r.input('to', sql.Date, req.query.to || null);
        r.input('b', sql.Int, req.query.branchId ? parseInt(req.query.branchId) : null);
        const result = await r.query(`
            SELECT i.ItemID, i.ItemName, v.VariantID, v.VariantLabel,
                   SUM(ISNULL(d.Num, 0)) AS QtySold,
                   SUM(d.incomeAmount) AS Revenue,
                   COUNT(*) AS Operations,
                   SUM(CASE WHEN d.incomeAmount = 0 THEN 1 ELSE 0 END) AS FreeOps
            FROM tbl_incomeDetalis d
            JOIN tbl_income h ON h.ID = d.IDincome
            JOIN tbl_ItemVariant v ON v.VariantID = d.ItemVariantID
            JOIN tbl_Item i ON i.ItemID = v.ItemID
            WHERE d.ItemVariantID IS NOT NULL
              AND (@from IS NULL OR h.incomeDate >= @from)
              AND (@to IS NULL OR h.incomeDate < DATEADD(day, 1, @to))
              AND (@b IS NULL OR d.incomBranchtxt = @b)
            GROUP BY i.ItemID, i.ItemName, v.VariantID, v.VariantLabel
            ORDER BY Revenue DESC
        `);
        res.json(result.recordset);
    } catch (err) {
        res.status(500).json({ message: 'خطأ في تقرير المبيعات', error: err.message });
    }
};

exports.refMovements = async (req, res) => {
    try {
        const r = new sql.Request();
        r.input('rt', sql.VarChar, req.query.refType || '');
        r.input('rid', sql.Int, parseInt(req.query.refId) || 0);
        const result = await r.query(`
            SELECT MovementID, VariantID, BranchID, MovementType, QtyChange, UnitCost, Notes, CreatedAt
            FROM tbl_StockMovement WHERE RefType=@rt AND RefID=@rid ORDER BY MovementID
        `);
        res.json(result.recordset);
    } catch (err) {
        res.status(500).json({ message: 'خطأ في جلب حركات المستند', error: err.message });
    }
};

// ═══════════════════════════════════════════════════════════════
// 🧾 المرحلة 3: الموردون وفواتير الشراء والمديونيات + بيع الأصناف
//    بالأجل. فاتورة الشراء دين على المورد، والدفعة مصروف حقيقي
//    مرتبط بالمورد (والفاتورة اختياريًا) فيظهر في المصروفات
//    والخزينة ويُخصم من الدين في الوقت نفسه.
// ═══════════════════════════════════════════════════════════════

const round2 = (n) => Math.round(Number(n) * 100) / 100;

// ───────────────────────────────────────────────
// 👥 الموردون
// ───────────────────────────────────────────────
exports.listSuppliers = async (req, res) => {
    try {
        const result = await sql.query(`
            SELECT s.SupplierID, s.SupplierName, s.Phone, s.Notes, s.IsActive,
                   ISNULL(p.TotalPurchases, 0) AS TotalPurchases,
                   ISNULL(pay.TotalPaid, 0) AS TotalPaid
            FROM tbl_Supplier s
            LEFT JOIN (SELECT SupplierID, SUM(TotalAmount) AS TotalPurchases
                       FROM tbl_Purchase GROUP BY SupplierID) p ON p.SupplierID = s.SupplierID
            LEFT JOIN (SELECT SupplierID, SUM(expenseAmount) AS TotalPaid
                       FROM tbl_ExpensesDetalis WHERE SupplierID IS NOT NULL
                       GROUP BY SupplierID) pay ON pay.SupplierID = s.SupplierID
            ORDER BY s.IsActive DESC, s.SupplierName
        `);
        res.json(result.recordset.map(r => ({
            ...r, Remaining: round2(Number(r.TotalPurchases) - Number(r.TotalPaid)),
        })));
    } catch (err) {
        res.status(500).json({ message: 'خطأ في جلب الموردين', error: err.message });
    }
};

exports.createSupplier = async (req, res) => {
    try {
        const { name, phone, notes } = req.body;
        if (!name || !String(name).trim()) return res.status(400).json({ message: 'اسم المورد مطلوب' });
        const r = new sql.Request();
        r.input('name', sql.NVarChar, String(name).trim());
        r.input('phone', sql.VarChar, phone || null);
        r.input('notes', sql.NVarChar, notes || null);
        const result = await r.query(`
            INSERT INTO tbl_Supplier (SupplierName, Phone, Notes)
            OUTPUT inserted.SupplierID
            VALUES (@name, @phone, @notes)
        `);
        const supplierId = result.recordset[0].SupplierID;
        await auditLog('إضافة', 'tbl_Supplier', supplierId, null, { name });
        res.status(201).json({ success: true, supplierId });
    } catch (err) {
        res.status(500).json({ message: 'خطأ في إضافة المورد', error: err.message });
    }
};

exports.updateSupplier = async (req, res) => {
    try {
        const { id } = req.params;
        const { name, phone, notes, isActive } = req.body;
        if (!name || !String(name).trim()) return res.status(400).json({ message: 'اسم المورد مطلوب' });
        const r = new sql.Request();
        r.input('id', sql.Int, parseInt(id));
        r.input('name', sql.NVarChar, String(name).trim());
        r.input('phone', sql.VarChar, phone || null);
        r.input('notes', sql.NVarChar, notes || null);
        r.input('active', sql.Bit, isActive === false ? 0 : 1);
        await r.query(`
            UPDATE tbl_Supplier SET SupplierName = @name, Phone = @phone,
                   Notes = @notes, IsActive = @active
            WHERE SupplierID = @id
        `);
        await auditLog('تعديل', 'tbl_Supplier', parseInt(id), null, { name });
        res.json({ success: true, message: 'تم تحديث المورد ✅' });
    } catch (err) {
        res.status(500).json({ message: 'خطأ في تعديل المورد', error: err.message });
    }
};

// ───────────────────────────────────────────────
// 🧾 فواتير الشراء
// ───────────────────────────────────────────────
exports.createPurchase = async (req, res) => {
    const { supplierId, branchId, date, notes, lines, byName } = req.body;
    if (!supplierId) return res.status(400).json({ message: 'اختر المورد' });
    if (!branchId) return res.status(400).json({ message: 'اختر فرع المخزون' });
    if (!Array.isArray(lines) || lines.length === 0) {
        return res.status(400).json({ message: 'أضف سطرًا واحدًا على الأقل' });
    }
    for (const l of lines) {
        if (!l.variantId || !(Number(l.qty) > 0)) {
            return res.status(400).json({ message: 'كل سطر يحتاج صنفًا وكمية صحيحة' });
        }
        if (Number(l.unitCost) < 0) {
            return res.status(400).json({ message: 'تكلفة الوحدة غير صحيحة' });
        }
    }
    const total = round2(lines.reduce((s, l) => s + Number(l.qty) * Number(l.unitCost), 0));
    const transaction = new sql.Transaction();
    try {
        await transaction.begin();
        const supReq = new sql.Request(transaction);
        supReq.input('id', sql.Int, supplierId);
        const sup = await supReq.query('SELECT SupplierName FROM tbl_Supplier WHERE SupplierID = @id');
        if (sup.recordset.length === 0) throw Object.assign(new Error('المورد غير موجود'), { httpStatus: 404 });
        const supName = sup.recordset[0].SupplierName;

        const headReq = new sql.Request(transaction);
        headReq.input('supplierId', sql.Int, supplierId);
        headReq.input('branchId', sql.Int, branchId);
        headReq.input('date', sql.Date, date || null);
        headReq.input('total', sql.Decimal(18, 2), total);
        headReq.input('notes', sql.NVarChar, notes || null);
        headReq.input('byName', sql.NVarChar, byName || null);
        const head = await headReq.query(`
            INSERT INTO tbl_Purchase (SupplierID, BranchID, PurchaseDate, TotalAmount, Notes, CreatedBy)
            OUTPUT inserted.PurchaseID
            VALUES (@supplierId, @branchId, ISNULL(@date, CAST(GETDATE() AS DATE)), @total, @notes, @byName)
        `);
        const purchaseId = head.recordset[0].PurchaseID;
        for (const l of lines) {
            await stock.applyMovement(transaction, {
                variantId: Number(l.variantId), branchId: Number(branchId), type: 'purchase',
                qtyChange: Number(l.qty), unitCost: Number(l.unitCost),
                refType: 'purchase_doc', refId: purchaseId, byName,
                notes: `فاتورة شراء ${purchaseId} — ${supName}`,
            });
        }
        await transaction.commit();
        await auditLog('إضافة', 'tbl_Purchase', purchaseId, null, { supplierId, total });
        res.status(201).json({ success: true, purchaseId, totalAmount: total });
    } catch (err) {
        await transaction.rollback();
        res.status(err.httpStatus || 500).json({ message: err.httpStatus ? err.message : 'خطأ في حفظ فاتورة الشراء', error: err.message });
    }
};

exports.listPurchases = async (req, res) => {
    try {
        const { supplierId } = req.query;
        const r = new sql.Request();
        let where = '';
        if (supplierId) { r.input('supplierId', sql.Int, supplierId); where = 'WHERE p.SupplierID = @supplierId'; }
        const heads = await r.query(`
            SELECT p.PurchaseID, p.SupplierID, s.SupplierName, p.BranchID, p.PurchaseDate,
                   p.TotalAmount, p.Notes, p.CreatedBy, p.CreatedAt,
                   ISNULL(pay.Paid, 0) AS PaidAmount
            FROM tbl_Purchase p
            JOIN tbl_Supplier s ON s.SupplierID = p.SupplierID
            LEFT JOIN (SELECT PurchaseID, SUM(expenseAmount) AS Paid
                       FROM tbl_ExpensesDetalis WHERE PurchaseID IS NOT NULL
                       GROUP BY PurchaseID) pay ON pay.PurchaseID = p.PurchaseID
            ${where}
            ORDER BY p.PurchaseDate DESC, p.PurchaseID DESC
        `);
        const lines = await sql.query(`
            SELECT m.RefID AS PurchaseID, m.VariantID, v.VariantLabel, i.ItemName,
                   SUM(m.QtyChange) AS Qty, MAX(m.UnitCost) AS UnitCost
            FROM tbl_StockMovement m
            JOIN tbl_ItemVariant v ON v.VariantID = m.VariantID
            JOIN tbl_Item i ON i.ItemID = v.ItemID
            WHERE m.RefType = 'purchase_doc' AND m.MovementType = 'purchase'
            GROUP BY m.RefID, m.VariantID, v.VariantLabel, i.ItemName
        `);
        const byPurchase = {};
        for (const l of lines.recordset) {
            (byPurchase[l.PurchaseID] = byPurchase[l.PurchaseID] || []).push(l);
        }
        res.json(heads.recordset.map(h => ({
            ...h,
            Remaining: round2(Number(h.TotalAmount) - Number(h.PaidAmount)),
            lines: byPurchase[h.PurchaseID] || [],
        })));
    } catch (err) {
        res.status(500).json({ message: 'خطأ في جلب فواتير الشراء', error: err.message });
    }
};

// ───────────────────────────────────────────────
// 💵 دفعة لمورد — تنشئ مصروفًا حقيقيًا مرتبطًا بالمورد
// ───────────────────────────────────────────────
exports.paySupplier = async (req, res) => {
    const { amount, purchaseId, date, branchId, byName } = req.body;
    const supplierId = parseInt(req.params.id);
    if (!(Number(amount) > 0)) return res.status(400).json({ message: 'أدخل مبلغ الدفعة' });
    if (!branchId) return res.status(400).json({ message: 'اختر فرع الدفع' });
    const transaction = new sql.Transaction();
    try {
        await transaction.begin();
        const supReq = new sql.Request(transaction);
        supReq.input('id', sql.Int, supplierId);
        const sup = await supReq.query('SELECT SupplierName FROM tbl_Supplier WHERE SupplierID = @id');
        if (sup.recordset.length === 0) throw Object.assign(new Error('المورد غير موجود'), { httpStatus: 404 });
        const supName = sup.recordset[0].SupplierName;

        let kindRes = await new sql.Request(transaction).query(
            `SELECT TOP 1 ID FROM tbl_expenseKind WHERE expenseKind LIKE N'%مشتريات%' AND ID <> 8 ORDER BY ID`);
        if (kindRes.recordset.length === 0) {
            kindRes = await new sql.Request(transaction).query(
                'SELECT TOP 1 ID FROM tbl_expenseKind WHERE ID <> 8 ORDER BY ID');
        }
        const kindId = kindRes.recordset[0].ID;

        const headReq = new sql.Request(transaction);
        headReq.input('date', sql.DateTime, date ? new Date(date) : new Date());
        headReq.input('user', sql.NVarChar, byName || 'AppUser');
        const head = await headReq.query(`
            INSERT INTO tbl_expenses (expenseDate, Kind, userAdd, Addtime)
            OUTPUT inserted.ID
            VALUES (@date, N'اخرى', @user, GETDATE())
        `);
        const expenseId = head.recordset[0].ID;

        const detReq = new sql.Request(transaction);
        detReq.input('expId', sql.Int, expenseId);
        detReq.input('amount', sql.Decimal(18, 2), Number(amount));
        detReq.input('byan', sql.NVarChar, purchaseId ? `دفعة لمورد ${supName} — فاتورة ${purchaseId}` : `دفعة لمورد ${supName}`);
        detReq.input('kindId', sql.Int, kindId);
        detReq.input('branchId', sql.Int, branchId);
        detReq.input('supplierId', sql.Int, supplierId);
        detReq.input('purchaseId', sql.Int, purchaseId ? Number(purchaseId) : null);
        await detReq.query(`
            INSERT INTO tbl_ExpensesDetalis
            (IDExpense, expenseAmount, Byan, expenseKind, expenseBranchtxt, SupplierID, PurchaseID)
            VALUES (@expId, @amount, @byan, @kindId, @branchId, @supplierId, @purchaseId)
        `);
        await transaction.commit();
        await auditLog('دفعة', 'tbl_Supplier', supplierId, null, { amount, purchaseId: purchaseId || null, expenseId });
        res.status(201).json({ success: true, expenseId });
    } catch (err) {
        await transaction.rollback();
        res.status(err.httpStatus || 500).json({ message: err.httpStatus ? err.message : 'خطأ في تسجيل الدفعة', error: err.message });
    }
};

// ───────────────────────────────────────────────
// 📒 كشف حساب مورد: فواتير (+) ودفعات (−) مع رصيد جارٍ
// ───────────────────────────────────────────────
exports.supplierStatement = async (req, res) => {
    try {
        const supplierId = parseInt(req.params.id);
        const supReq = new sql.Request();
        supReq.input('id', sql.Int, supplierId);
        const sup = await supReq.query(
            'SELECT SupplierID, SupplierName, Phone, Notes, IsActive FROM tbl_Supplier WHERE SupplierID = @id');
        if (sup.recordset.length === 0) return res.status(404).json({ message: 'المورد غير موجود' });
        const purReq = new sql.Request();
        purReq.input('id', sql.Int, supplierId);
        const purchases = await purReq.query(`
            SELECT PurchaseID AS RefID, PurchaseDate AS RowDate, TotalAmount AS Amount, Notes
            FROM tbl_Purchase WHERE SupplierID = @id
        `);
        const payReq = new sql.Request();
        payReq.input('id', sql.Int, supplierId);
        const payments = await payReq.query(`
            SELECT d.IDExpense AS RefID, e.expenseDate AS RowDate, d.expenseAmount AS Amount,
                   d.Byan AS Notes, d.PurchaseID
            FROM tbl_ExpensesDetalis d
            JOIN tbl_expenses e ON e.ID = d.IDExpense
            WHERE d.SupplierID = @id
        `);
        const rows = [
            ...purchases.recordset.map(r => ({ ...r, Type: 'purchase', Signed: Number(r.Amount) })),
            ...payments.recordset.map(r => ({ ...r, Type: 'payment', Signed: -Number(r.Amount) })),
        ].sort((a, b) => {
            const da = new Date(a.RowDate).getTime(), db = new Date(b.RowDate).getTime();
            if (da !== db) return da - db;
            if (a.Type !== b.Type) return a.Type === 'purchase' ? -1 : 1;
            return a.RefID - b.RefID;
        });
        let balance = 0;
        for (const r of rows) { balance = round2(balance + r.Signed); r.Balance = balance; }
        const totalPurchases = round2(purchases.recordset.reduce((s, r) => s + Number(r.Amount), 0));
        const totalPaid = round2(payments.recordset.reduce((s, r) => s + Number(r.Amount), 0));
        res.json({
            success: true,
            supplier: sup.recordset[0],
            rows,
            totals: { totalPurchases, totalPaid, remaining: round2(totalPurchases - totalPaid) },
        });
    } catch (err) {
        res.status(500).json({ message: 'خطأ في جلب كشف الحساب', error: err.message });
    }
};

// ═══════════════════════════════════════════════════════════════
// 🧒 المرحلة 3: بيع الأصناف بالأجل — مستحقات الأطفال وسدادها
// ═══════════════════════════════════════════════════════════════
exports.listItemSales = async (req, res) => {
    try {
        const { childId, openOnly } = req.query;
        const r = new sql.Request();
        let where = 'WHERE 1 = 1';
        if (childId) { r.input('childId', sql.Int, childId); where += ' AND s.ChildID = @childId'; }
        const result = await r.query(`
            SELECT s.SaleID, s.ChildID, c.FullNameArabic AS ChildName,
                   s.VariantID, v.VariantLabel, i.ItemID, i.ItemName,
                   s.BranchID, s.Qty, s.UnitPrice, s.TotalAmount,
                   s.IsFree, s.CreatedBy, s.CreatedAt,
                   ISNULL(pay.Paid, 0) AS PaidAmount
            FROM tbl_ItemSale s
            JOIN tbl_Child c ON c.ID_Child = s.ChildID
            JOIN tbl_ItemVariant v ON v.VariantID = s.VariantID
            JOIN tbl_Item i ON i.ItemID = v.ItemID
            LEFT JOIN (SELECT SaleID, SUM(incomeAmount) AS Paid
                       FROM tbl_incomeDetalis WHERE SaleID IS NOT NULL
                       GROUP BY SaleID) pay ON pay.SaleID = s.SaleID
            ${where}
            ORDER BY s.SaleID DESC
        `);
        let sales = result.recordset.map(x => ({
            ...x, Remaining: round2(Number(x.TotalAmount) - Number(x.PaidAmount)),
        }));
        if (openOnly === '1' || openOnly === 'true') sales = sales.filter(x => x.Remaining > 0);
        res.json(sales);
    } catch (err) {
        res.status(500).json({ message: 'خطأ في جلب مبيعات الأصناف', error: err.message });
    }
};

// سداد باقي بيع صنف: إيراد مرتبط بالبيع دون أي حركة مخزون
exports.payItemSale = async (req, res) => {
    const saleId = parseInt(req.params.id);
    const { amount, userAdd, payDate, receiptNo, notes } = req.body;
    if (!(Number(amount) > 0)) return res.status(400).json({ message: 'أدخل مبلغ السداد' });
    const transaction = new sql.Transaction();
    try {
        await transaction.begin();
        const saleReq = new sql.Request(transaction);
        saleReq.input('id', sql.Int, saleId);
        const saleRes = await saleReq.query(`
            SELECT s.*, i.IncomeKindID, i.ItemName
            FROM tbl_ItemSale s
            JOIN tbl_ItemVariant v ON v.VariantID = s.VariantID
            JOIN tbl_Item i ON i.ItemID = v.ItemID
            WHERE s.SaleID = @id
        `);
        if (saleRes.recordset.length === 0) throw Object.assign(new Error('عملية البيع غير موجودة'), { httpStatus: 404 });
        const sale = saleRes.recordset[0];
        if (!sale.IncomeKindID) throw Object.assign(new Error('صنف هذا البيع غير مرتبط بنوع إيراد'), { httpStatus: 400 });

        const paidReq = new sql.Request(transaction);
        paidReq.input('saleId', sql.Int, saleId);
        const paidRes = await paidReq.query(
            'SELECT ISNULL(SUM(incomeAmount), 0) AS Paid FROM tbl_incomeDetalis WHERE SaleID = @saleId');
        const remaining = round2(Number(sale.TotalAmount) - Number(paidRes.recordset[0].Paid));
        if (Number(amount) > remaining + 0.001) {
            throw Object.assign(new Error(`المبلغ أكبر من الباقي المستحق (${remaining})`), { httpStatus: 400 });
        }

        const headReq = new sql.Request(transaction);
        headReq.input('incomeDate', sql.Date, payDate || null);
        headReq.input('userAdd', sql.VarChar, userAdd || 'AppUser');
        headReq.input('byan', sql.VarChar, notes || `سداد باقي ${sale.ItemName}`);
        const head = await headReq.query(`
            INSERT INTO tbl_income (incomeDate, incomeByan, userAdd, Addtime, IncomeDone)
            OUTPUT inserted.ID
            VALUES (ISNULL(@incomeDate, CAST(GETDATE() AS DATE)), @byan, @userAdd, GETDATE(), 0)
        `);
        const incomeId = head.recordset[0].ID;

        const detReq = new sql.Request(transaction);
        detReq.input('incID', sql.Int, incomeId);
        detReq.input('amount', sql.Decimal(10, 2), Number(amount));
        detReq.input('kind', sql.SmallInt, sale.IncomeKindID);
        detReq.input('branch', sql.SmallInt, sale.BranchID);
        detReq.input('child', sql.Int, sale.ChildID);
        detReq.input('receipt', sql.VarChar, receiptNo || null);
        detReq.input('notes', sql.VarChar, notes || `سداد باقي ${sale.ItemName}`);
        detReq.input('datePay', sql.Date, payDate || null);
        detReq.input('saleId', sql.Int, saleId);
        await detReq.query(`
            INSERT INTO tbl_incomeDetalis
            (IDincome, incomeAmount, incomeKind, incomBranchtxt, child_ID, incomeSessiontxt, ReceiptNumber, Notes, date_Pay, SaleID)
            VALUES (@incID, @amount, @kind, @branch, @child, NULL, @receipt, @notes, @datePay, @saleId)
        `);
        await transaction.commit();
        await auditLog('سداد', 'tbl_ItemSale', saleId, null, { amount, incomeId });
        res.status(201).json({
            success: true, incomeId,
            remaining: round2(remaining - Number(amount)),
        });
    } catch (err) {
        await transaction.rollback();
        res.status(err.httpStatus || 500).json({ message: err.httpStatus ? err.message : 'خطأ في تسجيل السداد', error: err.message });
    }
};
