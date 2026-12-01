const { sql } = require('../config/db');

// دالة جلب إحصائيات الصفحة الرئيسية
const getHomeStats = async (req, res) => {
    try {
        const request = new sql.Request();

        // 1️⃣ عدد الأطفال (Active فقط)
        const childrenQuery = `SELECT COUNT(*) AS count FROM tbl_Child WHERE Status = 1`; // 1 = Active

        // 2️⃣ عدد الموظفين (Active فقط)
        const employeesQuery = `SELECT COUNT(*) AS count FROM tbl_empolyee WHERE empstatus = 1`;

        // 3️⃣ إجمالي إيرادات الشهر الحالي
        const incomeQuery = `
            SELECT SUM(incomeAmount) AS total 
            FROM tbl_incomeDetalis d
            INNER JOIN tbl_income i ON d.IDincome = i.ID
            WHERE MONTH(i.incomeDate) = MONTH(GETDATE()) 
            AND YEAR(i.incomeDate) = YEAR(GETDATE())
        `;

        // 4️⃣ إجمالي مصروفات الشهر الحالي
        const expenseQuery = `
            SELECT SUM(expenseAmount) AS total 
            FROM tbl_ExpensesDetalis d
            INNER JOIN tbl_expenses e ON d.IDExpense = e.ID
            WHERE MONTH(e.expenseDate) = MONTH(GETDATE()) 
            AND YEAR(e.expenseDate) = YEAR(GETDATE())
        `;

        // 5️⃣ إيرادات الشهر الماضي (نطاق تاريخي صحيح عبر حدود السنة)
        const prevIncomeQuery = `
            SELECT SUM(incomeAmount) AS total
            FROM tbl_incomeDetalis d
            INNER JOIN tbl_income i ON d.IDincome = i.ID
            WHERE i.incomeDate >= DATEADD(MONTH, DATEDIFF(MONTH, 0, GETDATE()) - 1, 0)
            AND i.incomeDate < DATEADD(MONTH, DATEDIFF(MONTH, 0, GETDATE()), 0)
        `;

        // 6️⃣ مصروفات الشهر الماضي
        const prevExpenseQuery = `
            SELECT SUM(expenseAmount) AS total
            FROM tbl_ExpensesDetalis d
            INNER JOIN tbl_expenses e ON d.IDExpense = e.ID
            WHERE e.expenseDate >= DATEADD(MONTH, DATEDIFF(MONTH, 0, GETDATE()) - 1, 0)
            AND e.expenseDate < DATEADD(MONTH, DATEDIFF(MONTH, 0, GETDATE()), 0)
        `;

        // 7️⃣ أطفال جُدد سُجّلوا هذا الشهر
        const newChildrenQuery = `
            SELECT COUNT(*) AS count FROM tbl_Child
            WHERE Addtime >= DATEADD(MONTH, DATEDIFF(MONTH, 0, GETDATE()), 0)
        `;

        // 8️⃣ قيمة المخزون الحالية (الكمية × آخر تكلفة شراء — نفس تعريف شاشة المخزون)
        const stockValueQuery = `
            SELECT ISNULL(SUM(Qty * LastCost), 0) AS total,
                   ISNULL(SUM(Qty), 0) AS qty
            FROM tbl_StockBalance
        `;

        // 9️⃣ أصناف قاربت النفاد أو نفدت (مخزونها الكلي عند حد التنبيه أو أقل، وسُجلت لها حركة من قبل)
        const stockAlertQuery = `
            SELECT COUNT(*) AS count FROM (
                SELECT v.VariantID
                FROM tbl_ItemVariant v
                JOIN tbl_Item i ON i.ItemID = v.ItemID AND i.IsActive = 1
                LEFT JOIN tbl_StockBalance b ON b.VariantID = v.VariantID
                WHERE v.IsActive = 1
                GROUP BY v.VariantID, i.MinAlert
                HAVING ISNULL(SUM(b.Qty), 0) <= ISNULL(i.MinAlert, 0)
                   AND EXISTS (SELECT 1 FROM tbl_StockBalance b2 WHERE b2.VariantID = v.VariantID)
            ) t
        `;

        // تنفيذ الاستعلامات (ممكن ندمجهم بس كده أوضح للكود)
        const [childRes, empRes, incRes, expRes, prevIncRes, prevExpRes, newChildRes, stockRes, alertRes] = await Promise.all([
            sql.query(childrenQuery),
            sql.query(employeesQuery),
            sql.query(incomeQuery),
            sql.query(expenseQuery),
            sql.query(prevIncomeQuery),
            sql.query(prevExpenseQuery),
            sql.query(newChildrenQuery),
            sql.query(stockValueQuery),
            sql.query(stockAlertQuery)
        ]);

        // تجميع النتائج في شكل JSON بسيط
        const stats = {
            childrenCount: childRes.recordset[0].count || 0,
            employeesCount: empRes.recordset[0].count || 0,
            monthlyIncome: incRes.recordset[0].total || 0,
            monthlyExpense: expRes.recordset[0].total || 0,
            netProfit: (incRes.recordset[0].total || 0) - (expRes.recordset[0].total || 0), // صافي الربح
            prevMonthlyIncome: prevIncRes.recordset[0].total || 0,
            prevMonthlyExpense: prevExpRes.recordset[0].total || 0,
            newChildrenThisMonth: newChildRes.recordset[0].count || 0,
            stockValue: stockRes.recordset[0].total || 0,
            stockTotalQty: stockRes.recordset[0].qty || 0,
            stockAlertCount: alertRes.recordset[0].count || 0
        };

        res.status(200).json(stats);

    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Error fetching stats', error: err.message });
    }
};

module.exports = {
    getHomeStats
};