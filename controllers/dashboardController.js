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

        // تنفيذ الاستعلامات (ممكن ندمجهم بس كده أوضح للكود)
        const [childRes, empRes, incRes, expRes, prevIncRes, prevExpRes, newChildRes] = await Promise.all([
            sql.query(childrenQuery),
            sql.query(employeesQuery),
            sql.query(incomeQuery),
            sql.query(expenseQuery),
            sql.query(prevIncomeQuery),
            sql.query(prevExpenseQuery),
            sql.query(newChildrenQuery)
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
            newChildrenThisMonth: newChildRes.recordset[0].count || 0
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