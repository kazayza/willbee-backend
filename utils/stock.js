const { sql } = require('../config/db');

// ═══════════════════════════════════════════════════════════════
// 📦 وحدة المخزون المشتركة — تستخدمها الإيرادات (بيع) والمصروفات
//    (شراء) والتحويلات والتسويات. كل العمليات داخل معاملة المستدعي
//    (يمرّر tx) فتنجح كلها أو تتراجع كلها.
//    القاعدة: دفتر الحركات لا يُحذف ولا يُعدّل — التصحيح بحركة
//    معاكسة (sale_return / purchase_return)، والعكس Idempotent:
//    يُعكَس الصافي فقط، فتكراره لا يضاعف الأثر.
// ═══════════════════════════════════════════════════════════════

const EGYPT_TS =
    "GETUTCDATE() AT TIME ZONE 'UTC' AT TIME ZONE 'Egypt Standard Time'";

function req(tx) {
    // tx قد تكون null عند الفحص خارج معاملة (فحص أول مرة مجانًا)
    return tx ? new sql.Request(tx) : new sql.Request();
}

async function getVariantItem(tx, variantId) {
    const r = req(tx);
    r.input('v', sql.Int, variantId);
    const res = await r.query(`
        SELECT v.VariantID, v.VariantLabel, v.IsActive AS VariantActive,
               i.ItemID, i.ItemName, i.IncomeKindID, i.FreeFirstPerChild, i.IsActive AS ItemActive
        FROM tbl_ItemVariant v
        JOIN tbl_Item i ON i.ItemID = v.ItemID
        WHERE v.VariantID = @v
    `);
    return res.recordset[0] || null;
}

async function getBalance(tx, variantId, branchId) {
    const r = req(tx);
    r.input('v', sql.Int, variantId);
    r.input('b', sql.Int, branchId);
    const res = await r.query(`
        SELECT Qty, LastCost FROM tbl_StockBalance WHERE VariantID=@v AND BranchID=@b
    `);
    return res.recordset[0] || { Qty: 0, LastCost: 0 };
}

/// كتابة حركة + تحديث الرصيد (LastCost يُحدّث عند الدخول بتكلفة)
async function applyMovement(tx, m) {
    const r = req(tx);
    r.input('v', sql.Int, m.variantId);
    r.input('b', sql.Int, m.branchId);
    r.input('type', sql.VarChar, m.type);
    r.input('q', sql.Int, m.qtyChange);
    r.input('cost', sql.Decimal(18, 2), m.unitCost ?? null);
    r.input('rt', sql.VarChar, m.refType ?? null);
    r.input('rid', sql.Int, m.refId ?? null);
    r.input('child', sql.Int, m.childId ?? null);
    r.input('notes', sql.NVarChar, m.notes ?? null);
    r.input('by', sql.NVarChar, m.byName ?? null);
    await r.query(`
        INSERT INTO tbl_StockMovement
            (VariantID, BranchID, MovementType, QtyChange, UnitCost, RefType, RefID, ChildID, Notes, CreatedBy, CreatedAt)
        VALUES (@v, @b, @type, @q, @cost, @rt, @rid, @child, @notes, @by, ${EGYPT_TS})
    `);
    const u = req(tx);
    u.input('v', sql.Int, m.variantId);
    u.input('b', sql.Int, m.branchId);
    u.input('q', sql.Int, m.qtyChange);
    u.input('cost', sql.Decimal(18, 2), m.unitCost ?? null);
    await u.query(`
        MERGE tbl_StockBalance AS t
        USING (SELECT @v AS VariantID, @b AS BranchID) AS s
        ON t.VariantID = s.VariantID AND t.BranchID = s.BranchID
        WHEN MATCHED THEN UPDATE SET
            Qty = t.Qty + @q,
            LastCost = CASE WHEN @cost IS NOT NULL AND @q > 0 THEN @cost ELSE t.LastCost END
        WHEN NOT MATCHED THEN INSERT (VariantID, BranchID, Qty, LastCost)
            VALUES (@v, @b, @q, ISNULL(@cost, 0));
    `);
}

/// هل الطفل مؤهل لـ«أول مرة مجانًا» لهذا الصنف؟ (صافي مباع سابق = صفر)
async function freeFirstEligible(tx, itemId, childId) {
    if (!childId) return false;
    const item = await (async () => {
        const r = req(tx);
        r.input('i', sql.Int, itemId);
        const res = await r.query(`SELECT FreeFirstPerChild FROM tbl_Item WHERE ItemID=@i`);
        return res.recordset[0];
    })();
    if (!item || !item.FreeFirstPerChild) return false;
    const r = req(tx);
    r.input('i', sql.Int, itemId);
    r.input('c', sql.Int, childId);
    const res = await r.query(`
        SELECT ISNULL(SUM(m.QtyChange), 0) AS net
        FROM tbl_StockMovement m
        JOIN tbl_ItemVariant v ON v.VariantID = m.VariantID
        WHERE v.ItemID = @i AND m.ChildID = @c AND m.MovementType IN ('sale', 'sale_return')
    `);
    return (res.recordset[0].net || 0) === 0;
}

/// بيع: خصم من مخزون الفرع مع رفض ما فوق المتاح. يرمي خطأ httpStatus=400 عند الرفض.
async function applySale(tx, { incomeId, variantId, branchId, qty, childId, byName, expectedKindId, free }) {
    const vi = await getVariantItem(tx, variantId);
    if (!vi) throw Object.assign(new Error('متغير الصنف غير موجود'), { httpStatus: 400 });
    if (!vi.ItemActive || !vi.VariantActive) {
        throw Object.assign(new Error(`الصنف «${vi.ItemName}» أو متغيره معطّل — لا يمكن بيعه`), { httpStatus: 400 });
    }
    if (expectedKindId != null && vi.IncomeKindID !== expectedKindId) {
        throw Object.assign(new Error(`الصنف «${vi.ItemName}» غير مرتبط بنوع الإيراد المختار`), { httpStatus: 400 });
    }
    const bal = await getBalance(tx, variantId, branchId);
    if (bal.Qty < qty) {
        throw Object.assign(
            new Error(`المخزون لا يكفي: المتاح من «${vi.ItemName} — ${vi.VariantLabel}» في هذا الفرع ${bal.Qty} والمطلوب ${qty}`),
            { httpStatus: 400 });
    }
    await applyMovement(tx, {
        variantId, branchId, type: 'sale', qtyChange: -qty,
        refType: 'income', refId: incomeId, childId: childId ?? null,
        notes: free ? 'أول مرة مجانًا' : null, byName,
    });
    return vi;
}

/// شراء: إدخال للمخزن بسعر تكلفة الوحدة
async function applyPurchase(tx, { expenseId, variantId, branchId, qty, unitCost, byName }) {
    const vi = await getVariantItem(tx, variantId);
    if (!vi) throw Object.assign(new Error('متغير الصنف غير موجود'), { httpStatus: 400 });
    await applyMovement(tx, {
        variantId, branchId, type: 'purchase', qtyChange: qty,
        unitCost: unitCost ?? null, refType: 'expense', refId: expenseId, byName,
    });
    return vi;
}

/// عكس أثر مستند (إيراد/مصروف) بالكامل — بحركات معاكسة للصافي فقط
async function reverseRef(tx, { refType, refId, byName }) {
    const r = req(tx);
    r.input('rt', sql.VarChar, refType);
    r.input('rid', sql.Int, refId);
    const res = await r.query(`
        SELECT VariantID, BranchID,
               SUM(CASE WHEN MovementType IN ('sale','purchase') THEN QtyChange ELSE 0 END) AS mainQty,
               SUM(CASE WHEN MovementType IN ('sale_return','purchase_return') THEN QtyChange ELSE 0 END) AS revQty,
               MAX(CASE WHEN MovementType IN ('sale','purchase') THEN ChildID END) AS childId
        FROM tbl_StockMovement
        WHERE RefType = @rt AND RefID = @rid
          AND MovementType IN ('sale','sale_return','purchase','purchase_return')
        GROUP BY VariantID, BranchID
    `);
    for (const row of res.recordset) {
        const net = (row.mainQty || 0) + (row.revQty || 0);
        if (net === 0) continue;
        const isSale = (row.mainQty || 0) < 0 || (row.mainQty === 0 && net < 0);
        await applyMovement(tx, {
            variantId: row.VariantID, branchId: row.BranchID,
            type: isSale ? 'sale_return' : 'purchase_return',
            qtyChange: -net, refType, refId,
            childId: row.childId ?? null,
            notes: 'عكس أثر تعديل أو حذف المستند', byName,
        });
    }
}

/// الحركات الصافية لمستند (بعد العكوس) — لوضع «الحفاظ» عند تعديل لا يذكر المخزون
async function getRefMovements(tx, refType, refId) {
    const r = req(tx);
    r.input('rt', sql.VarChar, refType);
    r.input('rid', sql.Int, refId);
    const res = await r.query(`
        SELECT VariantID, BranchID,
               SUM(QtyChange) AS netQty,
               MAX(CASE WHEN MovementType = 'purchase' THEN UnitCost END) AS unitCost,
               MAX(ChildID) AS childId
        FROM tbl_StockMovement
        WHERE RefType = @rt AND RefID = @rid
          AND MovementType IN ('sale', 'sale_return', 'purchase', 'purchase_return')
        GROUP BY VariantID, BranchID
        HAVING SUM(QtyChange) <> 0
    `);
    return res.recordset;
}

module.exports = { getVariantItem, getBalance, applyMovement, freeFirstEligible, applySale, applyPurchase, reverseRef, getRefMovements, EGYPT_TS };
