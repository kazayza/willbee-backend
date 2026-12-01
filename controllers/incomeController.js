const { sql } = require('../config/db');
const stock = require('../utils/stock');
const { createAndPushNotification } = require('./notificationController');

// ═══════════════════════════════════════════════════════════════
// 🔔 إرسال إشعار للمديرين والمحاسبين
// ═══════════════════════════════════════════════════════════════
const notifyAdminsAndAccountants = async (title, message, type, relatedTo, relatedId) => {
    console.log('🔔 Starting notification...');
    console.log('📝 Title:', title);
    console.log('📝 Message:', message);
    
    try {
        const request = new sql.Request();
        
        const result = await request.query(`
            SELECT UserId FROM tbl_users 
            WHERE Role IN ('Admin', 'AccountantUser')
        `);

        console.log('👥 Users found:', result.recordset.length);
        console.log('👥 Users:', result.recordset);

        for (const user of result.recordset) {
            console.log('📤 Sending to user:', user.UserId);
            await createAndPushNotification(
                user.UserId,
                title,
                message,
                type,
                relatedTo,
                relatedId
            );
            console.log('✅ Sent to user:', user.UserId);
        }
        
        console.log('✅ All notifications sent!');
    } catch (err) {
        console.error('❌ Error in notifyAdminsAndAccountants:', err.message);
    }
};


// 1. عرض الإيرادات (مع اسم الطفل والفرع والنوع)
const getAllIncomes = async (req, res) => {
    try {
        const query = `
            SELECT 
                i.ID, 
                i.incomeDate, 
                c.FullNameArabic as ChildName, -- اسم الطفل
                k.incomeKind as KindName,      -- نوع الإيراد
                b.branchName,                  -- الفرع
                d.incomeAmount, 
                d.ReceiptNumber,               -- رقم الإيصال الورقي
                d.Notes,
                i.userAdd
            FROM tbl_income i
            INNER JOIN tbl_incomeDetalis d ON i.ID = d.IDincome
            LEFT JOIN tbl_Child c ON d.child_ID = c.ID_Child
            LEFT JOIN tbl_incomeKind k ON d.incomeKind = k.ID
            LEFT JOIN tbl_Branch b ON d.incomBranchtxt = b.IDbranch
            ORDER BY i.incomeDate DESC
        `;
        const result = await sql.query(query);
        res.status(200).json(result.recordset);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'خطأ في جلب الإيرادات', error: err.message });
    }
};

// جلب أنواع الإيرادات (مع المجموعة بتاعتها)
const getIncomeKinds = async (req, res) => {
    try {
        // ضيفنا kindGroup هنا 👇
        const result = await sql.query('SELECT ID, incomeKind, kindGroup FROM tbl_incomeKind ORDER BY kindGroup, incomeKind');
        res.status(200).json(result.recordset);
    } catch (err) {
        res.status(500).json({ message: 'Error fetching kinds', error: err.message });
    }
};

// 3. إضافة إيصال جديد (تحصيل) 💰
const addIncome = async (req, res) => {
    const { 
        amount, 
        notes, 
        date, 
        user, 
        kindId,   // نوع الإيراد
        branchId, // الفرع
        childId,  // الطفل (مهم جداً)
        receiptNo, // رقم الإيصال الورقي (اختياري)
        variantId, // 📦 متغير الصنف المباع (اختياري — لربط المخزون)
        qty        // 📦 الكمية المباعة
    } = req.body;
    let effectiveAmount = amount;
    let freeApplied = false;

    const transaction = new sql.Transaction();

    try {
        await transaction.begin();

        // 1️⃣ تسجيل رأس الإيصال
        const requestHead = new sql.Request(transaction);
        requestHead.input('date', sql.DateTime, date || new Date());
        requestHead.input('user', sql.VarChar, user || 'AppUser');
        requestHead.input('byan', sql.VarChar, notes || 'تحصيل نقدية');

        const headResult = await requestHead.query(`
            INSERT INTO tbl_income (incomeDate, incomeByan, userAdd, Addtime, IncomeDone)
            OUTPUT inserted.ID
            VALUES (@date, @byan, @user, GETDATE(), 0)
        `);

        const newIncomeID = headResult.recordset[0].ID;

        // 📦 ربط المخزون: التحقق من الصنف وقاعدة أول مرة مجانًا قبل التفاصيل
        let saleVariant = null;
        if (variantId && qty > 0) {
            saleVariant = await stock.getVariantItem(transaction, variantId);
            if (!saleVariant) throw Object.assign(new Error('متغير الصنف غير موجود'), { httpStatus: 400 });
            if (saleVariant.IncomeKindID !== kindId) {
                throw Object.assign(new Error(`الصنف «${saleVariant.ItemName}» غير مرتبط بنوع الإيراد المختار`), { httpStatus: 400 });
            }
            if (await stock.freeFirstEligible(transaction, saleVariant.ItemID, childId)) {
                effectiveAmount = 0;
                freeApplied = true;
            }
        }

        // 🧾 بيع صنف (قد يكون بالأجل): سجل بيع بإجمالي الثمن — والمدفوع هو مبلغ هذا الإيراد
        let saleId = null;
        let saleTotal = null;
        if (saleVariant) {
            const unitPriceReq = req.body.unitPrice;
            const effUnitPrice = unitPriceReq != null && !isNaN(unitPriceReq)
                ? Number(unitPriceReq)
                : (qty > 0 ? Number(amount) / qty : 0);
            saleTotal = freeApplied ? 0 : Math.round(effUnitPrice * qty * 100) / 100;
            if (!freeApplied && Number(amount) > saleTotal + 0.001) {
                throw Object.assign(new Error('المبلغ المدفوع أكبر من إجمالي ثمن البيع'), { httpStatus: 400 });
            }
            const saleReq = new sql.Request(transaction);
            saleReq.input('child', sql.Int, childId);
            saleReq.input('variant', sql.Int, variantId);
            saleReq.input('branch', sql.SmallInt, branchId);
            saleReq.input('qty', sql.Int, qty);
            saleReq.input('unitPrice', sql.Decimal(18, 2), effUnitPrice);
            saleReq.input('total', sql.Decimal(18, 2), saleTotal);
            saleReq.input('firstIncome', sql.Int, newIncomeID);
            saleReq.input('isFree', sql.Bit, freeApplied ? 1 : 0);
            saleReq.input('byName', sql.NVarChar, req.body.userAdd || req.body.user || null);
            const saleRes = await saleReq.query(`
                INSERT INTO tbl_ItemSale (ChildID, VariantID, BranchID, Qty, UnitPrice, TotalAmount, FirstIncomeID, IsFree, CreatedBy)
                OUTPUT inserted.SaleID
                VALUES (@child, @variant, @branch, @qty, @unitPrice, @total, @firstIncome, @isFree, @byName)
            `);
            saleId = saleRes.recordset[0].SaleID;
        }

        // 2️⃣ تسجيل التفاصيل (وربطها بالطفل)
        const requestDetail = new sql.Request(transaction);
        requestDetail.input('incID', sql.Int, newIncomeID);
        requestDetail.input('amount', sql.Decimal(10, 2), effectiveAmount);
        requestDetail.input('kind', sql.SmallInt, kindId);
        requestDetail.input('branch', sql.SmallInt, branchId);
        requestDetail.input('child', sql.Int, childId); // هنا الربط بالطفل
        requestDetail.input('receipt', sql.VarChar, receiptNo);
        requestDetail.input('notes', sql.VarChar, notes);
        requestDetail.input('num', sql.SmallInt, saleVariant ? qty : null);
        requestDetail.input('variant', sql.Int, saleVariant ? variantId : null);
        requestDetail.input('saleId', sql.Int, saleId);

        await requestDetail.query(`
            INSERT INTO tbl_incomeDetalis 
            (IDincome, incomeAmount, incomeKind, incomBranchtxt, child_ID, ReceiptNumber, Notes, Num, ItemVariantID, SaleID)
            VALUES 
            (@incID, @amount, @kind, @branch, @child, @receipt, @notes, @num, @variant, @saleId)
        `);

        // 📦 خصم المخزون (يرفض ما فوق المتاح ويلغي العملية كلها)
        if (saleVariant) {
            await stock.applySale(transaction, {
                incomeId: newIncomeID, variantId, branchId, qty,
                childId, byName: user, expectedKindId: kindId, free: freeApplied,
            });
        }

        await transaction.commit();
        res.status(201).json({ message: 'تم تحصيل المبلغ بنجاح ✅', id: newIncomeID, freeApplied, saleId, saleTotal, saleRemaining: saleTotal != null ? Math.round((saleTotal - Number(effectiveAmount)) * 100) / 100 : null });

    } catch (err) {
        await transaction.rollback();
        console.error(err);
        res.status(err.httpStatus || 500).json({ message: err.httpStatus ? err.message : 'فشلت عملية التحصيل', error: err.message });
    }
};

// ═══════════════════════════════════════════════════════════════
// 4. تحصيل اشتراك دراسة (مع تحديث القسط لو موجود)
// ═══════════════════════════════════════════════════════════════
const addSubscriptionPayment = async (req, res) => {
    const { 
        amount,          // المبلغ المدفوع
        childId,         // الطفل
        branchId,        // الفرع
        kindId,          // نوع الإيراد (6 = اشتراك دراسة)
        sessionId,       // العام المالي ⭐ مهم جداً
        receiptNo,       // رقم الإيصال الورقي
        notes,           // ملاحظات
        installmentId,   // ID القسط (لو بيدفع قسط) - اختياري
        userAdd,         // مين ضاف (من الموبايل)
        addTime,         // توقيت الإضافة (من الموبايل)
        payDate          // تاريخ الدفع (من الموبايل)
    } = req.body;

    if (!amount || isNaN(amount) || Number(amount) <= 0) {
        return res.status(400).json({ success: false, message: 'مبلغ غير صحيح' });
    }

    const transaction = new sql.Transaction();

    try {
        await transaction.begin();

        // 1️⃣ تسجيل رأس الإيصال في tbl_income
        const requestHead = new sql.Request(transaction);
        requestHead.input('incomeDate', sql.Date, payDate);
        requestHead.input('userAdd', sql.VarChar, userAdd);
        requestHead.input('addTime', sql.DateTime, addTime);
        requestHead.input('byan', sql.VarChar, notes || 'تحصيل اشتراك دراسة');

        const headResult = await requestHead.query(`
            INSERT INTO tbl_income (incomeDate, incomeByan, userAdd, Addtime, IncomeDone)
            OUTPUT inserted.ID
            VALUES (@incomeDate, @byan, @userAdd, @addTime, 0)
        `);

        const newIncomeID = headResult.recordset[0].ID;

        // 2️⃣ تسجيل التفاصيل في tbl_incomeDetalis (مع incomeSessiontxt)
        const requestDetail = new sql.Request(transaction);
        requestDetail.input('incID', sql.Int, newIncomeID);
        requestDetail.input('amount', sql.Decimal(10, 2), amount);
        requestDetail.input('kind', sql.SmallInt, kindId || 6);
        requestDetail.input('branch', sql.SmallInt, branchId);
        requestDetail.input('child', sql.Int, childId);
        requestDetail.input('session', sql.SmallInt, sessionId);  // ⭐ العام المالي
        requestDetail.input('receipt', sql.VarChar, receiptNo);
        requestDetail.input('notes', sql.VarChar, notes);
        requestDetail.input('datePay', sql.Date, payDate );

        await requestDetail.query(`
            INSERT INTO tbl_incomeDetalis 
            (IDincome, incomeAmount, incomeKind, incomBranchtxt, child_ID, incomeSessiontxt, ReceiptNumber, Notes, date_Pay)
            VALUES 
            (@incID, @amount, @kind, @branch, @child, @session, @receipt, @notes, @datePay)
        `);

        // 3️⃣ تحديث القسط (لو موجود installmentId)
        if (installmentId) {
            // أولاً: نجيب بيانات القسط
            const requestGetInst = new sql.Request(transaction);
            requestGetInst.input('instId', sql.Int, installmentId);
            
            const instResult = await requestGetInst.query(`
                SELECT PaymentID, amountPyment FROM tbl_PaymentsChild WHERE ID = @instId
            `);

            if (instResult.recordset.length > 0) {
                const installment = instResult.recordset[0];
                const installmentAmount = parseFloat(installment.amountPyment || 0);
                const financeId = installment.PaymentID;

                // نحسب إجمالي المدفوع للطفل في العام المالي ده
                const requestTotalPaid = new sql.Request(transaction);
                requestTotalPaid.input('childId', sql.Int, childId);
                requestTotalPaid.input('kindId', sql.SmallInt, kindId || 6);
                requestTotalPaid.input('sessionId', sql.SmallInt, sessionId);  // ⭐ فلترة بالعام

                const totalPaidResult = await requestTotalPaid.query(`
                    SELECT ISNULL(SUM(incomeAmount), 0) as totalPaid
                    FROM tbl_incomeDetalis
                    WHERE child_ID = @childId 
                      AND incomeKind = @kindId
                      AND incomeSessiontxt = @sessionId
                `);

                const totalPaid = parseFloat(totalPaidResult.recordset[0].totalPaid || 0);

                // إجمالي الالتزام التراكمي حتى هذا القسط (كل الأقساط حتى ترتيبه
                // سواء كانت معلّمة مدفوعة أم لا)
                const requestInstTotal = new sql.Request(transaction);
                requestInstTotal.input('financeId', sql.Int, financeId);
                requestInstTotal.input('instId', sql.Int, installmentId);

                const instTotalResult = await requestInstTotal.query(`
                    SELECT ISNULL(SUM(amountPyment), 0) as totalRequired
                    FROM tbl_PaymentsChild 
                    WHERE PaymentID = @financeId 
                      AND ID <= @instId
                `);

                const totalRequired = parseFloat(instTotalResult.recordset[0].totalRequired || 0);

                // يُغلق القسط حين يغطي إجمالي المدفوع الالتزام التراكمي حتى
                // ترتيبه، وتُغلق معه كل الأقساط السابقة المغطاة بالمدفوع
                if (totalRequired > 0 && totalPaid >= totalRequired) {
                    const requestUpdateInst = new sql.Request(transaction);
                    requestUpdateInst.input('financeId', sql.Int, financeId);
                    requestUpdateInst.input('instId', sql.Int, installmentId);
                    requestUpdateInst.input('useredit', sql.VarChar, userAdd);
                    requestUpdateInst.input('editTime', sql.DateTime, addTime);
                    requestUpdateInst.input('notes', sql.VarChar, notes);

                    await requestUpdateInst.query(`
                        UPDATE tbl_PaymentsChild 
                        SET PaymentDone = 1,
                            useredit = @useredit,
                            editTime = @editTime,
                            PaymentNotes = @notes
                        WHERE PaymentID = @financeId
                          AND ID <= @instId
                          AND PaymentDone = 0
                    `);
                }
            }
        }

        await transaction.commit();
        // 🔍 جلب اسم الطفل للإشعار
        let childName = 'طفل';
        try {
            const childRequest = new sql.Request();
            childRequest.input('childId', sql.Int, childId);
            const childResult = await childRequest.query(`
                SELECT FullNameArabic FROM tbl_Child WHERE ID_Child = @childId
            `);
            childName = childResult.recordset[0]?.FullNameArabic || 'طفل';
        } catch (e) {
            console.log('Could not get child name');
        }
        // ✅ إرسال إشعار للمديرين والمحاسبين
await notifyAdminsAndAccountants(
    '💰 إيراد جديد',
    `تم تحصيل ${amount} ج.م من ${childName || 'طفل'} بواسطة ${userAdd}`,
    'Income',
    'income',
    newIncomeID
);
        res.status(201).json({ 
            success: true,
            message: 'تم تحصيل المبلغ بنجاح ✅', 
            id: newIncomeID,
            freeApplied
        });

    } catch (err) {
        await transaction.rollback();
        console.error(err);
        res.status(err.httpStatus || 500).json({ 
            success: false,
            message: err.httpStatus ? err.message : 'فشلت عملية التحصيل', 
            error: err.message 
        });
    }
};

// ═══════════════════════════════════════════════════════════════
// 5. جلب بيانات اشتراك طفل مع الأقساط والمدفوعات (دراسة أو باص)
// ═══════════════════════════════════════════════════════════════
const getChildSubscriptionDetails = async (req, res) => {
    const { childId, sessionId, type } = req.params;

    // تحديد النوع بناءً على type
    const subscriptionMap = {
        study: { kindSubscrip: 'اشتراك الدراسة السنوى', kindId: 6 },
        bus:   { kindSubscrip: 'اشتراك الباص',          kindId: 7 }
    };

    const subType = subscriptionMap[type] || subscriptionMap['study'];

    try {
        const request = new sql.Request();
        request.input('childId', sql.Int, childId);
        request.input('sessionId', sql.SmallInt, sessionId);
        request.input('kindSubscrip', sql.NVarChar, subType.kindSubscrip);

        // 1️⃣ بيانات الاشتراك من tbl_FinanceChild
        const financeResult = await request.query(`
            SELECT 
                f.ID as financeId,
                f.Child_Id,
                f.Kind_subscrip,
                f.amountBase,
                f.discount,
                f.amount_Sub,
                f.SessionID,
                f.BusLine,
                bl.[BusLine] as BusLineName,
                s.Sessions as SessionName,
                c.FullNameArabic as ChildName,
                c.Branch
            FROM tbl_FinanceChild f
            LEFT JOIN tbl_Sessions s ON f.SessionID = s.IDSession
            LEFT JOIN tbl_Child c ON f.Child_Id = c.ID_Child
            LEFT JOIN tbl_BusLines bl ON f.BusLine = bl.ID
            WHERE f.Child_Id = @childId 
              AND f.SessionID = @sessionId
              AND f.Kind_subscrip = @kindSubscrip
        `);

        if (financeResult.recordset.length === 0) {
            return res.status(404).json({ 
                success: false,
                message: 'لا يوجد اشتراك لهذا الطفل في هذا العام' 
            });
        }

        const finance = financeResult.recordset[0];

        // 2️⃣ الأقساط من tbl_PaymentsChild
        const requestInstallments = new sql.Request();
        requestInstallments.input('financeId', sql.Int, finance.financeId);

        const installmentsResult = await requestInstallments.query(`
            SELECT 
                ID,
                PaymentID,
                MonthPayment,
                amountPyment,
                PaymentDone,
                PaymentNotes
            FROM tbl_PaymentsChild 
            WHERE PaymentID = @financeId
            ORDER BY MonthPayment ASC
        `);

        // 3️⃣ حساب المدفوع من tbl_incomeDetalis (مرتبط بالعام المالي)
        const requestPaid = new sql.Request();
        requestPaid.input('childId', sql.Int, childId);
        requestPaid.input('kindId', sql.SmallInt, subType.kindId);
        requestPaid.input('sessionId', sql.SmallInt, sessionId);

        const paidResult = await requestPaid.query(`
            SELECT ISNULL(SUM(d.incomeAmount), 0) as totalPaid
            FROM tbl_incomeDetalis d
            WHERE d.child_ID = @childId 
              AND d.incomeKind = @kindId
              AND d.incomeSessiontxt = @sessionId
        `);

        const totalPaid = parseFloat(paidResult.recordset[0].totalPaid || 0);
        const totalAmount = parseFloat(finance.amount_Sub || 0);
        const remaining = totalAmount - totalPaid;

        res.status(200).json({
            success: true,
            data: {
                finance: finance,
                installments: installmentsResult.recordset,
                summary: {
                    totalAmount: totalAmount,
                    totalPaid: totalPaid,
                    remaining: remaining > 0 ? remaining : 0
                }
            }
        });

    } catch (err) {
        console.error(err);
        res.status(500).json({ 
            success: false,
            message: 'خطأ في جلب البيانات', 
            error: err.message 
        });
    }
};

// ═══════════════════════════════════════════════════════════════
// 6. تحصيل إيراد عام (كورسات، أنشطة، مبيعات)
// ═══════════════════════════════════════════════════════════════
const addGeneralIncome = async (req, res) => {
    const { 
        amount,
        childId,
        branchId,
        kindId,
        sessionId,
        receiptNo,
        notes,
        userAdd,
        addTime,
        payDate,
        variantId, // 📦 متغير الصنف المباع (اختياري)
        qty        // 📦 الكمية
    } = req.body;
    let effectiveAmount = amount;
    let freeApplied = false;

    // في بيع صنف بالأجل قد يكون «المدفوع الآن» صفرًا (دين كامل) — يُقبل مع متغير صنف فقط
    if (amount === undefined || amount === null || isNaN(amount) || Number(amount) < 0 ||
        (!(variantId && qty > 0) && Number(amount) <= 0)) {
        return res.status(400).json({ success: false, message: 'مبلغ غير صحيح' });
    }

    const transaction = new sql.Transaction();

    try {
        await transaction.begin();

        // 1️⃣ تسجيل رأس الإيصال في tbl_income
        const requestHead = new sql.Request(transaction);
        requestHead.input('incomeDate', sql.Date, payDate);
        requestHead.input('userAdd', sql.VarChar, userAdd);
        requestHead.input('addTime', sql.DateTime, addTime);
        requestHead.input('byan', sql.VarChar, notes || 'تحصيل إيراد');

        const headResult = await requestHead.query(`
            INSERT INTO tbl_income (incomeDate, incomeByan, userAdd, Addtime, IncomeDone)
            OUTPUT inserted.ID
            VALUES (@incomeDate, @byan, @userAdd, @addTime, 0)
        `);

        const newIncomeID = headResult.recordset[0].ID;

        // 📦 ربط المخزون: التحقق وقاعدة أول مرة مجانًا
        let saleVariant = null;
        if (variantId && qty > 0) {
            saleVariant = await stock.getVariantItem(transaction, variantId);
            if (!saleVariant) throw Object.assign(new Error('متغير الصنف غير موجود'), { httpStatus: 400 });
            if (saleVariant.IncomeKindID !== kindId) {
                throw Object.assign(new Error(`الصنف «${saleVariant.ItemName}» غير مرتبط بنوع الإيراد المختار`), { httpStatus: 400 });
            }
            if (await stock.freeFirstEligible(transaction, saleVariant.ItemID, childId)) {
                effectiveAmount = 0;
                freeApplied = true;
            }
        }

        // 🧾 بيع صنف (قد يكون بالأجل): سجل بيع بإجمالي الثمن — والمدفوع هو مبلغ هذا الإيراد
        let saleId = null;
        let saleTotal = null;
        if (saleVariant) {
            const unitPriceReq = req.body.unitPrice;
            const effUnitPrice = unitPriceReq != null && !isNaN(unitPriceReq)
                ? Number(unitPriceReq)
                : (qty > 0 ? Number(amount) / qty : 0);
            saleTotal = freeApplied ? 0 : Math.round(effUnitPrice * qty * 100) / 100;
            if (!freeApplied && Number(amount) > saleTotal + 0.001) {
                throw Object.assign(new Error('المبلغ المدفوع أكبر من إجمالي ثمن البيع'), { httpStatus: 400 });
            }
            const saleReq = new sql.Request(transaction);
            saleReq.input('child', sql.Int, childId);
            saleReq.input('variant', sql.Int, variantId);
            saleReq.input('branch', sql.SmallInt, branchId);
            saleReq.input('qty', sql.Int, qty);
            saleReq.input('unitPrice', sql.Decimal(18, 2), effUnitPrice);
            saleReq.input('total', sql.Decimal(18, 2), saleTotal);
            saleReq.input('firstIncome', sql.Int, newIncomeID);
            saleReq.input('isFree', sql.Bit, freeApplied ? 1 : 0);
            saleReq.input('byName', sql.NVarChar, req.body.userAdd || req.body.user || null);
            const saleRes = await saleReq.query(`
                INSERT INTO tbl_ItemSale (ChildID, VariantID, BranchID, Qty, UnitPrice, TotalAmount, FirstIncomeID, IsFree, CreatedBy)
                OUTPUT inserted.SaleID
                VALUES (@child, @variant, @branch, @qty, @unitPrice, @total, @firstIncome, @isFree, @byName)
            `);
            saleId = saleRes.recordset[0].SaleID;
        }

        // 2️⃣ تسجيل التفاصيل في tbl_incomeDetalis
        const requestDetail = new sql.Request(transaction);
        requestDetail.input('incID', sql.Int, newIncomeID);
        requestDetail.input('amount', sql.Decimal(10, 2), effectiveAmount);
        requestDetail.input('kind', sql.SmallInt, kindId);
        requestDetail.input('branch', sql.SmallInt, branchId);
        requestDetail.input('child', sql.Int, childId);
        requestDetail.input('session', sql.SmallInt, sessionId);
        requestDetail.input('receipt', sql.VarChar, receiptNo);
        requestDetail.input('notes', sql.VarChar, notes);
        requestDetail.input('datePay', sql.Date, payDate);
        requestDetail.input('num', sql.SmallInt, saleVariant ? qty : null);
        requestDetail.input('variant', sql.Int, saleVariant ? variantId : null);
        requestDetail.input('saleId', sql.Int, saleId);

        await requestDetail.query(`
            INSERT INTO tbl_incomeDetalis 
            (IDincome, incomeAmount, incomeKind, incomBranchtxt, child_ID, incomeSessiontxt, ReceiptNumber, Notes, date_Pay, Num, ItemVariantID, SaleID)
            VALUES 
            (@incID, @amount, @kind, @branch, @child, @session, @receipt, @notes, @datePay, @num, @variant, @saleId)
        `);

        // 📦 خصم المخزون
        if (saleVariant) {
            await stock.applySale(transaction, {
                incomeId: newIncomeID, variantId, branchId, qty,
                childId, byName: userAdd, expectedKindId: kindId, free: freeApplied,
            });
        }

        await transaction.commit();
        // 🔍 جلب اسم الطفل للإشعار
let childName = 'طفل';
try {
    const childRequest = new sql.Request();
    childRequest.input('childId', sql.Int, childId);
    const childResult = await childRequest.query(`
        SELECT FullNameArabic FROM tbl_Child WHERE ID_Child = @childId
    `);
    childName = childResult.recordset[0]?.FullNameArabic || 'طفل';
} catch (e) {
    console.log('Could not get child name');
}

// ✅ إرسال إشعار
await notifyAdminsAndAccountants(
    '💰 إيراد جديد',
    `تم تحصيل ${amount} ج.م من "${childName}" بواسطة ${userAdd}`,
    'Income',
    'income',
    newIncomeID
);
        res.status(201).json({ 
            success: true,
            message: 'تم تحصيل المبلغ بنجاح ✅', 
            id: newIncomeID,
            freeApplied, saleId, saleTotal,
            saleRemaining: saleTotal != null ? Math.round((saleTotal - Number(effectiveAmount)) * 100) / 100 : null
        });

    } catch (err) {
        await transaction.rollback();
        console.error(err);
        res.status(err.httpStatus || 500).json({ 
            success: false,
            message: err.httpStatus ? err.message : 'فشلت عملية التحصيل', 
            error: err.message 
        });
    }
};

// ═══════════════════════════════════════════════════════════════
// 6-ب. فحص تكرار رقم الإيصال الورقي (تنبيه قبل التحصيل لا منع)
// ═══════════════════════════════════════════════════════════════
const checkReceiptNumber = async (req, res) => {
    const { receiptNo } = req.query;
    if (!receiptNo || !receiptNo.toString().trim()) {
        return res.json({ exists: false });
    }
    try {
        const request = new sql.Request();
        request.input('receipt', sql.VarChar, receiptNo.toString().trim());
        const result = await request.query(`
            SELECT TOP 1 d.date_Pay, c.FullNameArabic
            FROM tbl_incomeDetalis d
            LEFT JOIN tbl_Child c ON c.ID_Child = d.child_ID
            WHERE d.ReceiptNumber = @receipt
            ORDER BY d.ID DESC
        `);
        if (result.recordset.length === 0) return res.json({ exists: false });
        const row = result.recordset[0];
        return res.json({
            exists: true,
            datePay: row.date_Pay,
            childName: row.FullNameArabic || ''
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Error checking receipt', error: err.message });
    }
};

// ═══════════════════════════════════════════════════════════════
// 10. إيرادات بانتظار المراجعة (IncomeDone = 0) مع فلاتر بحث
// ═══════════════════════════════════════════════════════════════
const getPendingReviewIncomes = async (req, res) => {
    const { q, receiptNo, fromDate, toDate, branchId, kindId } = req.query;
    try {
        const normalize = (t) => (t || '')
            .toString()
            .toLowerCase()
            .replace(/[ً-ٰٟ]/g, '')
            .replace(/[أإآٱ]/g, 'ا')
            .replace(/ؤ/g, 'و')
            .replace(/ئ/g, 'ي')
            .replace(/ة/g, 'ه')
            .replace(/ى/g, 'ي')
            .trim();
        const norm = (col) => `REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(${col}, N'أ', N'ا'), N'إ', N'ا'), N'آ', N'ا'), N'ٱ', N'ا'), N'ة', N'ه'), N'ى', N'ي'), N'ؤ', N'و'), N'ئ', N'ي')`;

        const request = new sql.Request();
        request.input('q', sql.NVarChar, q ? `%${normalize(q)}%` : null);
        request.input('receipt', sql.VarChar, receiptNo || null);
        request.input('fromDate', sql.Date, fromDate || null);
        request.input('toDate', sql.Date, toDate || null);
        request.input('branchId', sql.SmallInt, branchId ? parseInt(branchId) : null);
        request.input('kindId', sql.SmallInt, kindId ? parseInt(kindId) : null);

        const result = await request.query(`
            SELECT i.ID AS id, i.incomeDate, i.userAdd, i.Addtime,
                   d.incomeAmount AS amount, d.child_ID AS childId,
                   c.FullNameArabic AS childName,
                   d.incomeKind AS kindId, k.incomeKind AS kindName,
                   d.incomBranchtxt AS branchId, b.branchName AS branchName,
                   d.incomeSessiontxt AS sessionId,
                   d.ReceiptNumber AS receiptNo, d.Notes AS notes
            FROM tbl_income i
            OUTER APPLY (
                SELECT TOP 1 * FROM tbl_incomeDetalis dd
                WHERE dd.IDincome = i.ID ORDER BY dd.ID
            ) d
            LEFT JOIN tbl_Child c ON c.ID_Child = d.child_ID
            LEFT JOIN tbl_incomeKind k ON k.ID = d.incomeKind
            LEFT JOIN tbl_Branch b ON b.IDbranch = d.incomBranchtxt
            WHERE ISNULL(i.IncomeDone, 0) = 0
              AND (@q IS NULL OR ${norm('c.FullNameArabic')} LIKE @q)
              AND (@receipt IS NULL OR d.ReceiptNumber = @receipt)
              AND (@fromDate IS NULL OR i.incomeDate >= @fromDate)
              AND (@toDate IS NULL OR i.incomeDate < DATEADD(day, 1, @toDate))
              AND (@branchId IS NULL OR d.incomBranchtxt = @branchId)
              AND (@kindId IS NULL OR d.incomeKind = @kindId)
            ORDER BY i.ID DESC
        `);
        res.json(result.recordset);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Error fetching pending incomes', error: err.message });
    }
};

// ═══════════════════════════════════════════════════════════════
// 11. اعتماد مراجعة إيراد واحد (done=1) أو إعادته للانتظار (done=0)
// ═══════════════════════════════════════════════════════════════
const reviewIncome = async (req, res) => {
    const { id } = req.params;
    const done = req.body && req.body.done === 0 ? 0 : 1;
    try {
        const request = new sql.Request();
        request.input('id', sql.Int, id);
        request.input('done', sql.Bit, done);
        await request.query(`UPDATE tbl_income SET IncomeDone = @done WHERE ID = @id`);
        res.json({ success: true, message: done ? 'تمت المراجعة' : 'أُعيد إلى الانتظار' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Error reviewing income', error: err.message });
    }
};

// ═══════════════════════════════════════════════════════════════
// 12. مراجعة جماعية لقائمة معرّفات
// ═══════════════════════════════════════════════════════════════
const reviewIncomesBulk = async (req, res) => {
    const ids = (req.body && Array.isArray(req.body.ids) ? req.body.ids : [])
        .map((x) => parseInt(x))
        .filter((x) => Number.isInteger(x) && x > 0);
    if (ids.length === 0) {
        return res.status(400).json({ success: false, message: 'لا توجد عناصر للمراجعة' });
    }
    try {
        const request = new sql.Request();
        const result = await request.query(
            `UPDATE tbl_income SET IncomeDone = 1 WHERE ID IN (${ids.join(',')})`
        );
        res.json({ success: true, count: ids.length, message: 'تمت مراجعة الكل' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Error bulk reviewing', error: err.message });
    }
};

// ═══════════════════════════════════════════════════════════════
// 7. جلب إيراد واحد بالـ ID
// ═══════════════════════════════════════════════════════════════
const getIncomeById = async (req, res) => {
    const { id } = req.params;

    try {
        const request = new sql.Request();
        request.input('id', sql.Int, id);

        const result = await request.query(`
            SELECT 
                i.ID, 
                i.incomeDate, 
                i.incomeByan,
                i.userAdd,
                i.Addtime,
                i.useredit,
                i.editTime,
                c.ID_Child,
                c.FullNameArabic as ChildName,
                k.ID as KindId,
                k.incomeKind as KindName,
                k.kindGroup,
                b.IDbranch as BranchId,
                b.branchName,
                d.ID as DetailId,
                d.Num,
                d.ItemVariantID,
                d.SaleID,
                d.incomeAmount, 
                d.ReceiptNumber,
                d.Notes,
                d.date_Pay,
                d.incomeSessiontxt,
                s.Sessions as SessionName
            FROM tbl_income i
            INNER JOIN tbl_incomeDetalis d ON i.ID = d.IDincome
            LEFT JOIN tbl_Child c ON d.child_ID = c.ID_Child
            LEFT JOIN tbl_incomeKind k ON d.incomeKind = k.ID
            LEFT JOIN tbl_Branch b ON d.incomBranchtxt = b.IDbranch
            LEFT JOIN tbl_Sessions s ON d.incomeSessiontxt = s.IDSession
            WHERE i.ID = @id
        `);

        if (result.recordset.length > 0) {
            res.status(200).json({ success: true, data: result.recordset[0] });
        } else {
            res.status(404).json({ success: false, message: 'الإيراد غير موجود' });
        }
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'خطأ في جلب البيانات', error: err.message });
    }
};

// ═══════════════════════════════════════════════════════════════
// 8. تعديل إيراد
// ═══════════════════════════════════════════════════════════════
const updateIncome = async (req, res) => {
    const { id } = req.params;
    const {
        amount,
        childId,
        branchId,
        kindId,
        sessionId,
        receiptNo,
        notes,
        payDate,
        useredit,
        editTime,
        variantId, // 📦 متغير الصنف (اختياري)
        qty,       // 📦 الكمية
        unitPrice  // 🧾 سعر وحدة البيع (اختياري — لإعادة حساب إجمالي البيع الآجل)
    } = req.body;
    let effectiveAmount = amount;
    let freeApplied = false;

    const transaction = new sql.Transaction();

    try {
        await transaction.begin();

        // 🧾 ربط البيع الآجل إن وُجد (دفعة أولى أو دفعة لاحقة)
        let saleLink = null;
        let saleOtherPaid = 0;
        {
            const slReq = new sql.Request(transaction);
            slReq.input('id', sql.Int, parseInt(id));
            const slRes = await slReq.query(`
                SELECT d.SaleID, s.FirstIncomeID, s.TotalAmount, s.UnitPrice
                FROM tbl_incomeDetalis d
                LEFT JOIN tbl_ItemSale s ON s.SaleID = d.SaleID
                WHERE d.IDincome = @id AND d.SaleID IS NOT NULL
            `);
            if (slRes.recordset.length > 0) {
                saleLink = slRes.recordset[0];
                const opReq = new sql.Request(transaction);
                opReq.input('saleId', sql.Int, saleLink.SaleID);
                opReq.input('id', sql.Int, parseInt(id));
                const opRes = await opReq.query(`
                    SELECT ISNULL(SUM(incomeAmount), 0) AS Paid FROM tbl_incomeDetalis
                    WHERE SaleID = @saleId AND IDincome <> @id
                `);
                saleOtherPaid = Number(opRes.recordset[0].Paid);
            }
        }
        const saleIsFirst = saleLink && saleLink.FirstIncomeID === parseInt(id);

        // 📦 وضع الحفاظ: تعديل لا يذكر المخزون (شاشة المراجعة) يبقي أثر البيع كما هو
        const hasStockFields = variantId !== undefined;
        let preservedSale = null;
        if (!hasStockFields) {
            const rows = await stock.getRefMovements(transaction, 'income', parseInt(id));
            preservedSale = rows.find(r => r.netQty < 0) || null;
        }

        // 📦 عكس أثر المخزون القديم أولًا (حركات معاكسة للصافي)
        await stock.reverseRef(transaction, { refType: 'income', refId: parseInt(id), byName: useredit });

        // 📦 التحقق من البيع الجديد وقاعدة أول مرة مجانًا (بعد العكس)
        let saleVariant = null;
        let effVariantId = null;
        let effQty = null;
        if (hasStockFields && variantId && qty > 0) {
            saleVariant = await stock.getVariantItem(transaction, variantId);
            if (!saleVariant) throw Object.assign(new Error('متغير الصنف غير موجود'), { httpStatus: 400 });
            if (saleVariant.IncomeKindID !== kindId) {
                throw Object.assign(new Error(`الصنف «${saleVariant.ItemName}» غير مرتبط بنوع الإيراد المختار`), { httpStatus: 400 });
            }
            if (await stock.freeFirstEligible(transaction, saleVariant.ItemID, childId)) {
                effectiveAmount = 0;
                freeApplied = true;
            }
            effVariantId = variantId;
            effQty = qty;
        } else if (!hasStockFields && preservedSale) {
            // إعادة تطبيق نفس البيع إن بقي النوع مرتبطًا — وإلا يُفك الربط ويعود الرصيد
            const vi = await stock.getVariantItem(transaction, preservedSale.VariantID);
            if (vi && vi.IncomeKindID === kindId) {
                saleVariant = vi;
                effVariantId = preservedSale.VariantID;
                effQty = Math.abs(preservedSale.netQty);
            }
        }

        // 1️⃣ تحديث رأس الإيصال
        const requestHead = new sql.Request(transaction);
        requestHead.input('id', sql.Int, id);
        requestHead.input('incomeDate', sql.Date, payDate);
        requestHead.input('byan', sql.VarChar, notes);
        requestHead.input('useredit', sql.VarChar, useredit);
        requestHead.input('editTime', sql.DateTime, editTime);

        await requestHead.query(`
            UPDATE tbl_income 
            SET incomeDate = @incomeDate,
                incomeByan = @byan,
                useredit = @useredit,
                editTime = @editTime,
                IncomeDone = 0
            WHERE ID = @id
        `);

        // 2️⃣ تحديث التفاصيل
        const requestDetail = new sql.Request(transaction);
        requestDetail.input('incId', sql.Int, id);
        requestDetail.input('amount', sql.Decimal(10, 2), effectiveAmount);
        requestDetail.input('kind', sql.SmallInt, kindId);
        requestDetail.input('branch', sql.SmallInt, branchId);
        requestDetail.input('child', sql.Int, childId);
        requestDetail.input('session', sql.SmallInt, sessionId);
        requestDetail.input('receipt', sql.VarChar, receiptNo);
        requestDetail.input('notes', sql.VarChar, notes);
        requestDetail.input('datePay', sql.Date, payDate);
        requestDetail.input('num', sql.SmallInt, saleVariant ? effQty : null);
        requestDetail.input('variant', sql.Int, saleVariant ? effVariantId : null);

        await requestDetail.query(`
            UPDATE tbl_incomeDetalis 
            SET incomeAmount = @amount,
                incomeKind = @kind,
                incomBranchtxt = @branch,
                child_ID = @child,
                incomeSessiontxt = @session,
                ReceiptNumber = @receipt,
                Notes = @notes,
                date_Pay = @datePay,
                Num = @num,
                ItemVariantID = @variant
            WHERE IDincome = @incId
        `);

        // 📦 تطبيق خصم المخزون الجديد
        if (saleVariant) {
            await stock.applySale(transaction, {
                incomeId: parseInt(id), variantId: effVariantId, branchId, qty: effQty,
                childId, byName: useredit, expectedKindId: kindId, free: freeApplied,
            });
        }

        // 🧾 مزامنة سجل البيع الآجل مع التعديل
        if (saleLink) {
            if (!saleIsFirst) {
                if (Number(effectiveAmount) + saleOtherPaid > Number(saleLink.TotalAmount) + 0.001) {
                    throw Object.assign(new Error('إجمالي دفعات البيع يتجاوز ثمنه الكلي'), { httpStatus: 400 });
                }
            } else if (!saleVariant) {
                if (saleOtherPaid > 0) {
                    throw Object.assign(new Error('لهذا البيع دفعات لاحقة — احذفها أولًا قبل فك ارتباط البيع'), { httpStatus: 400 });
                }
                const delSaleReq = new sql.Request(transaction);
                delSaleReq.input('saleId', sql.Int, saleLink.SaleID);
                await delSaleReq.query('DELETE FROM tbl_ItemSale WHERE SaleID = @saleId');
            } else {
                const newTotal = freeApplied ? 0
                    : (unitPrice != null && !isNaN(unitPrice)
                        ? Math.round(Number(unitPrice) * effQty * 100) / 100
                        : Number(saleLink.TotalAmount));
                if (newTotal < saleOtherPaid + Number(effectiveAmount) - 0.001) {
                    throw Object.assign(new Error('ثمن البيع الجديد أقل من المدفوع فعليًا'), { httpStatus: 400 });
                }
                const upSaleReq = new sql.Request(transaction);
                upSaleReq.input('saleId', sql.Int, saleLink.SaleID);
                upSaleReq.input('variant', sql.Int, effVariantId);
                upSaleReq.input('qty', sql.Int, effQty);
                upSaleReq.input('unitPrice', sql.Decimal(18, 2), unitPrice != null && !isNaN(unitPrice) ? Number(unitPrice) : saleLink.UnitPrice);
                upSaleReq.input('total', sql.Decimal(18, 2), newTotal);
                upSaleReq.input('isFree', sql.Bit, freeApplied ? 1 : 0);
                await upSaleReq.query(`
                    UPDATE tbl_ItemSale SET VariantID = @variant, Qty = @qty,
                           UnitPrice = @unitPrice, TotalAmount = @total, IsFree = @isFree
                    WHERE SaleID = @saleId
                `);
            }
        }

        await transaction.commit();
         // 🔍 جلب اسم الطفل للإشعار
        let childName = 'طفل';
        try {
            const childRequest = new sql.Request();
            childRequest.input('childId', sql.Int, childId);
            const childResult = await childRequest.query(`
                SELECT FullNameArabic FROM tbl_Child WHERE ID_Child = @childId
            `);
            childName = childResult.recordset[0]?.FullNameArabic || 'طفل';
        } catch (e) {
            console.log('Could not get child name');
        }
        // ✅ إرسال إشعار للمديرين والمحاسبين
await notifyAdminsAndAccountants(
    '✏️ تعديل إيراد',
    `تم تعديل إيراد رقم #${id} بواسطة ${useredit}`,
    'Income',
    'income',
    parseInt(id)
);
        res.status(200).json({ success: true, message: 'تم تعديل الإيراد بنجاح ✅', freeApplied });

    } catch (err) {
        await transaction.rollback();
        console.error(err);
        res.status(err.httpStatus || 500).json({ success: false, message: err.httpStatus ? err.message : 'فشل تعديل الإيراد', error: err.message });
    }
};

// ═══════════════════════════════════════════════════════════════
// 9. حذف إيراد
// ═══════════════════════════════════════════════════════════════
const deleteIncome = async (req, res) => {
    const { id } = req.params;

    const transaction = new sql.Transaction();

    try {
        await transaction.begin();

        // 🧾 إن كان هذا الإيراد دفعة أولى لبيع آجل وله دفعات لاحقة يُرفض الحذف
        let deleteSaleId = null;
        {
            const slReq = new sql.Request(transaction);
            slReq.input('id', sql.Int, parseInt(id));
            const slRes = await slReq.query(`
                SELECT d.SaleID, s.FirstIncomeID FROM tbl_incomeDetalis d
                LEFT JOIN tbl_ItemSale s ON s.SaleID = d.SaleID
                WHERE d.IDincome = @id AND d.SaleID IS NOT NULL
            `);
            if (slRes.recordset.length > 0 && slRes.recordset[0].FirstIncomeID === parseInt(id)) {
                const cntReq = new sql.Request(transaction);
                cntReq.input('saleId', sql.Int, slRes.recordset[0].SaleID);
                cntReq.input('id', sql.Int, parseInt(id));
                const cntRes = await cntReq.query(`
                    SELECT COUNT(*) AS Cnt FROM tbl_incomeDetalis
                    WHERE SaleID = @saleId AND IDincome <> @id
                `);
                if (cntRes.recordset[0].Cnt > 0) {
                    throw Object.assign(new Error('لهذا البيع دفعات لاحقة — احذفها أولًا ثم احذف البيع'), { httpStatus: 400 });
                }
                deleteSaleId = slRes.recordset[0].SaleID;
            }
        }

        // 📦 عكس أثر المخزون قبل الحذف (يعود الرصيد كما كان)
        await stock.reverseRef(transaction, { refType: 'income', refId: parseInt(id), byName: 'حذف إيراد' });

        // 🔍 جلب بيانات الإيراد قبل الحذف (للإشعار)
        const getDataRequest = new sql.Request(transaction);
        getDataRequest.input('id', sql.Int, id);
        const incomeData = await getDataRequest.query(`
            SELECT d.child_ID, d.incomeAmount, c.FullNameArabic
            FROM tbl_incomeDetalis d
            LEFT JOIN tbl_Child c ON d.child_ID = c.ID_Child
            WHERE d.IDincome = @id
        `);
        
        const childName = incomeData.recordset[0]?.FullNameArabic || 'طفل';
        const amount = incomeData.recordset[0]?.incomeAmount || 0;

        // 1️⃣ حذف التفاصيل أولاً
        const requestDetail = new sql.Request(transaction);
        requestDetail.input('id', sql.Int, id);
        await requestDetail.query('DELETE FROM tbl_incomeDetalis WHERE IDincome = @id');

        // 2️⃣ حذف رأس الإيصال
        const requestHead = new sql.Request(transaction);
        requestHead.input('id', sql.Int, id);
        const result = await requestHead.query('DELETE FROM tbl_income WHERE ID = @id');

        // 🧾 حذف سجل البيع الآجل نفسه (دفعته الأولى حُذفت ولا دفعات أخرى)
        if (deleteSaleId) {
            const delSaleReq = new sql.Request(transaction);
            delSaleReq.input('saleId', sql.Int, deleteSaleId);
            await delSaleReq.query('DELETE FROM tbl_ItemSale WHERE SaleID = @saleId');
        }

        await transaction.commit();

       if (result.rowsAffected[0] > 0) {
            // ✅ إرسال إشعار للمديرين فقط
            const adminRequest = new sql.Request();
            const admins = await adminRequest.query(`
                SELECT UserId FROM tbl_users WHERE Role = 'Admin'
            `);

            for (const admin of admins.recordset) {
                await createAndPushNotification(
                    admin.UserId,
                    '🗑️ حذف إيراد',
                    `تم حذف إيراد "${childName}" بمبلغ ${amount} ج.م`,
                    'Income',
                    'income',
                    parseInt(id)
                );
            }

            res.status(200).json({ success: true, message: 'تم حذف الإيراد بنجاح 🗑️' });
        } else {
            res.status(404).json({ success: false, message: 'الإيراد غير موجود' });
        }

    } catch (err) {
        await transaction.rollback();
        console.error(err);
        res.status(err.httpStatus || 500).json({ success: false, message: err.httpStatus ? err.message : 'فشل حذف الإيراد', error: err.message });
    }
};

// ═══════════════════════════════════════════════════════════════
// 10. فلترة الإيرادات - معدّل ✅
// ═══════════════════════════════════════════════════════════════
const filterIncomes = async (req, res) => {
    const { sessionId, branchId, kindId, childId, fromDate, toDate } = req.query;

    try {
        let query = `
            SELECT 
                i.ID, 
                i.incomeDate, 
                d.child_ID as ID_Child,
                c.FullNameArabic as ChildName,
                d.incomeKind as KindId,
                k.incomeKind as KindName,
                k.kindGroup,
                d.incomBranchtxt as BranchId,
                b.branchName,
                d.incomeSessiontxt,
                d.incomeAmount, 
                d.ReceiptNumber,
                d.Notes,
                d.date_Pay,
                s.Sessions as SessionName,
                i.userAdd,
                i.Addtime,
                i.useredit,
                i.editTime
            FROM tbl_income i
            INNER JOIN tbl_incomeDetalis d ON i.ID = d.IDincome
            LEFT JOIN tbl_Child c ON d.child_ID = c.ID_Child
            LEFT JOIN tbl_incomeKind k ON d.incomeKind = k.ID
            LEFT JOIN tbl_Branch b ON d.incomBranchtxt = b.IDbranch
            LEFT JOIN tbl_Sessions s ON d.incomeSessiontxt = s.IDSession
            WHERE 1=1
        `;

        const request = new sql.Request();

        if (sessionId) {
            query += ' AND d.incomeSessiontxt = @sessionId';
            request.input('sessionId', sql.SmallInt, sessionId);
        }
        if (branchId) {
            query += ' AND d.incomBranchtxt = @branchId';
            request.input('branchId', sql.SmallInt, branchId);
        }
        if (kindId) {
            query += ' AND d.incomeKind = @kindId';
            request.input('kindId', sql.SmallInt, kindId);
        }
        if (childId) {
            query += ' AND d.child_ID = @childId';
            request.input('childId', sql.Int, childId);
        }
        if (fromDate) {
            query += ' AND i.incomeDate >= @fromDate';
            request.input('fromDate', sql.Date, fromDate);
        }
        if (toDate) {
            query += ' AND i.incomeDate <= @toDate';
            request.input('toDate', sql.Date, toDate);
        }

        query += ' ORDER BY i.incomeDate DESC';

        const result = await request.query(query);
        res.status(200).json(result.recordset);

    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'خطأ في جلب الإيرادات', error: err.message });
    }
};



module.exports = {
    getAllIncomes,
    getIncomeKinds,
    addIncome,
    addSubscriptionPayment,      
    getChildSubscriptionDetails,
    addGeneralIncome,
    checkReceiptNumber,
    getPendingReviewIncomes,
    reviewIncome,
    reviewIncomesBulk,
    getIncomeById,
    updateIncome,
    deleteIncome,
    filterIncomes
};