const { sql } = require('../config/db');

// ═══════════════════════════════════════════════════════════════
// 👤 ملفي — شاشة الموظف الخاصة: بياناته هو فقط.
//    رصيد إجازاته، حضوره من سجلات البصمة (الشهر الحالي أو أي
//    شهر)، مرتبه المعتمد الأخير وتاريخ مرتباته المعتمدة،
//    مكافآت الشهر، وسلفه وأقساطها. المرتب المسودة (غير
//    المراجعة) لا يظهر أبدًا — يظهر المعتمد فقط، مع إشارة
//    «قيد المراجعة» إن وُجدت مسودة أحدث. قراءة فقط.
// ═══════════════════════════════════════════════════════════════

const egyptNow = () =>
    new Date(new Date().toLocaleString('en-US', { timeZone: 'Africa/Cairo' }));

const pad = (n) => String(n).padStart(2, '0');
const fmt = (d) =>
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

async function loadEmployee(empId) {
    const eReq = new sql.Request();
    const eRes = await eReq.input('empId', sql.Int, empId).query(`
        SELECT e.ID, e.empName, e.job,
               CONVERT(varchar(10), e.jobdate, 23) AS HireDate,
               e.BranchID, b.branchName, b.WeeklyOffDays,
               e.ExemptFromAttendance
        FROM tbl_empolyee e
        LEFT JOIN tbl_Branch b ON b.IDbranch = e.BranchID
        WHERE e.ID = @empId
    `);
    return eRes.recordset[0] || null;
}

// حضور شهر كامل: إحصاءات + حالة كل يوم حتى اليوم (للأشهر
// الماضية: الشهر كله). الأنواع: present/leave/off/absent/today
async function computeAttendance(emp, empId, year, month) {
    const now = egyptNow();
    const todayStr = fmt(now);
    const monthStart = `${year}-${pad(month)}-01`;
    const monthEnd = fmt(new Date(year, month, 0));

    const lReq = new sql.Request();
    const lRes = await lReq
        .input('empId', sql.Int, empId)
        .input('from', sql.Date, monthStart)
        .input('to', sql.Date, monthEnd)
        .query(`
            SELECT CONVERT(varchar(10), LogDate, 23) AS LogDate,
                   CONVERT(varchar(5), CheckInTime, 108) AS CheckInTime,
                   CONVERT(varchar(5), CheckOutTime, 108) AS CheckOutTime,
                   LateMinutes, EarlyLeaveMinutes, Method
            FROM tbl_AttendanceLog
            WHERE EmpID = @empId AND LogDate BETWEEN @from AND @to
        `);
    const logByDate = {};
    for (const r of lRes.recordset) logByDate[r.LogDate] = r;

    const hReq = new sql.Request();
    const hRes = await hReq
        .input('from', sql.Date, monthStart)
        .input('to', sql.Date, monthEnd)
        .query(`
            SELECT CONVERT(varchar(10), HolidayDate, 23) AS HolidayDate
            FROM tbl_OfficialHoliday
            WHERE HolidayDate BETWEEN @from AND @to
        `);
    const holidays = new Set(hRes.recordset.map((h) => h.HolidayDate));

    const lvReq = new sql.Request();
    const lvRes = await lvReq
        .input('empId', sql.Int, empId)
        .input('from', sql.Date, monthStart)
        .input('to', sql.Date, monthEnd)
        .query(`
            SELECT CONVERT(varchar(10), StartDate, 23) AS StartDate,
                   CONVERT(varchar(10), EndDate, 23) AS EndDate,
                   t.TypeName
            FROM tbl_LeaveRequest lr
            JOIN tbl_LeaveType t ON t.LeaveTypeID = lr.LeaveTypeID
            WHERE lr.EmpID = @empId AND lr.Status = 'approved'
              AND lr.StartDate <= @to AND lr.EndDate >= @from
        `);
    const leaveByDate = {};
    for (const lv of lvRes.recordset) {
        const cur = new Date(`${lv.StartDate}T12:00:00`);
        const last = new Date(`${lv.EndDate}T12:00:00`);
        while (cur <= last) {
            leaveByDate[fmt(cur)] = lv.TypeName;
            cur.setDate(cur.getDate() + 1);
        }
    }

    const offDays = String(emp.WeeklyOffDays || '')
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s !== '');
    const isOffDay = (dstr, d) =>
        offDays.includes(String(d.getDay())) || holidays.has(dstr);

    let present = 0;
    let lateCount = 0;
    let lateMinutes = 0;
    let leaveDays = 0;
    let absentDays = 0;
    const days = [];
    const lastDay = new Date(year, month, 0).getDate();
    for (let day = 1; day <= lastDay; day++) {
        const d = new Date(year, month - 1, day, 12);
        if (fmt(d) > todayStr) break; // لا أيام مستقبلية
        const dstr = fmt(d);
        const log = logByDate[dstr];
        const isToday = dstr === todayStr;
        let kind;
        if (log && log.CheckInTime) {
            kind = 'present';
            present++;
            if ((log.LateMinutes || 0) > 0) {
                lateCount++;
                lateMinutes += log.LateMinutes;
            }
        } else if (leaveByDate[dstr]) {
            kind = 'leave';
            if (!isOffDay(dstr, d)) leaveDays++;
        } else if (isOffDay(dstr, d)) {
            kind = 'off';
        } else if (isToday) {
            kind = 'today';
        } else {
            kind = 'absent';
            if (!emp.ExemptFromAttendance) absentDays++;
        }
        days.push({
            date: dstr,
            kind,
            checkIn: log?.CheckInTime || null,
            checkOut: log?.CheckOutTime || null,
            lateMinutes: log?.LateMinutes || 0,
            leaveType: leaveByDate[dstr] || null,
        });
    }
    return { month, year, present, lateCount, lateMinutes, leaveDays, absentDays, days };
}

function payslipOf(p) {
    const totalAdd =
        (p.BaseSalary || 0) + (p.extraTime || 0) + (p.badal || 0) + (p.Reward || 0);
    const totalSub =
        (p.penalty || 0) + (p.busSub || 0) + (p.absenceAmount || 0) + (p.qstSolfa || 0);
    return {
        month: p.M,
        year: p.Y,
        approved: !!p.salaryDone,
        baseSalary: p.BaseSalary || 0,
        extraTime: p.extraTime || 0,
        badal: p.badal || 0,
        reward: p.Reward || 0,
        penalty: p.penalty || 0,
        busSub: p.busSub || 0,
        absenceDays: p.AbsenceDays || 0,
        absenceAmount: p.absenceAmount || 0,
        qstSolfa: p.qstSolfa || 0,
        solfa: p.Solfa || 0,
        net: parseFloat((totalAdd - totalSub).toFixed(2)),
    };
}

const PAYSLIP_COLUMNS = `
    MONTH(ex.expenseDate) AS M, YEAR(ex.expenseDate) AS Y,
    ex.salaryDone,
    d.salary AS BaseSalary, d.extraTime, d.badal, d.Reward,
    d.penalty, d.busSub, d.qstSolfa, d.Solfa,
    d.[absence's _Day] AS AbsenceDays, d.absence AS absenceAmount
`;

exports.getMyProfile = async (req, res) => {
    try {
        const empId = parseInt(req.query.empId, 10);
        if (!empId) {
            return res
                .status(400)
                .json({ success: false, message: 'رقم الموظف مفقود' });
        }
        const emp = await loadEmployee(empId);
        if (!emp) {
            return res
                .status(404)
                .json({ success: false, message: 'الموظف غير موجود' });
        }

        const now = egyptNow();
        const year = now.getFullYear();
        const month = now.getMonth() + 1;
        const todayStr = fmt(now);

        // ── أرصدة إجازات العام (تُنشأ عند الحاجة) ──────────────
        const init = new sql.Request();
        await init
            .input('empId', sql.Int, empId)
            .input('year', sql.Int, year)
            .query(`
                INSERT INTO tbl_LeaveBalance (EmpID, Year, LeaveTypeID, Entitled, CarriedOver, UsedDays)
                SELECT @empId, @year, t.LeaveTypeID, t.DefaultDays, 0, 0
                FROM tbl_LeaveType t
                WHERE t.IsActive = 1
                  AND NOT EXISTS (
                      SELECT 1 FROM tbl_LeaveBalance b
                      WHERE b.EmpID = @empId AND b.Year = @year
                        AND b.LeaveTypeID = t.LeaveTypeID)
            `);
        const bReq = new sql.Request();
        const bRes = await bReq
            .input('empId', sql.Int, empId)
            .input('year', sql.Int, year)
            .query(`
                SELECT b.LeaveTypeID, t.TypeName, t.IsPaid,
                       b.Entitled, b.CarriedOver, b.UsedDays,
                       (b.Entitled + b.CarriedOver - b.UsedDays) AS Remaining
                FROM tbl_LeaveBalance b
                JOIN tbl_LeaveType t ON t.LeaveTypeID = b.LeaveTypeID
                WHERE b.EmpID = @empId AND b.Year = @year AND t.IsActive = 1
                ORDER BY b.LeaveTypeID
            `);

        // ── حضور الشهر الحالي ──────────────────────────────────
        const att = await computeAttendance(emp, empId, year, month);
        const recent = att.days.slice(-7).reverse();

        // ── المرتبات: المعتمد فقط يظهر ─────────────────────────
        // أحدث صف على الإطلاق: إن كان مسودة فالمرتب قيد المراجعة
        const lastReq = new sql.Request();
        const lastRes = await lastReq.input('empId', sql.Int, empId).query(`
            SELECT TOP 1 ex.salaryDone
            FROM tbl_ExpensesDetalis d
            INNER JOIN tbl_expenses ex ON ex.ID = d.IDExpense
            WHERE d.empolyee_ID = @empId AND ex.Kind = N'مرتبات'
            ORDER BY ex.expenseDate DESC
        `);
        const payslipPending =
            lastRes.recordset.length > 0 && !lastRes.recordset[0].salaryDone;

        const pReq = new sql.Request();
        const pRes = await pReq.input('empId', sql.Int, empId).query(`
            SELECT TOP 1 ${PAYSLIP_COLUMNS}
            FROM tbl_ExpensesDetalis d
            INNER JOIN tbl_expenses ex ON ex.ID = d.IDExpense
            WHERE d.empolyee_ID = @empId AND ex.Kind = N'مرتبات'
              AND ex.salaryDone = 1
            ORDER BY ex.expenseDate DESC
        `);
        const payslip = pRes.recordset.length > 0 ? payslipOf(pRes.recordset[0]) : null;

        // تاريخ المرتبات المعتمدة (للمقارنة وزر «عرض الكل»)
        const hReq2 = new sql.Request();
        const hRes2 = await hReq2.input('empId', sql.Int, empId).query(`
            SELECT TOP 24 ${PAYSLIP_COLUMNS}
            FROM tbl_ExpensesDetalis d
            INNER JOIN tbl_expenses ex ON ex.ID = d.IDExpense
            WHERE d.empolyee_ID = @empId AND ex.Kind = N'مرتبات'
              AND ex.salaryDone = 1
            ORDER BY ex.expenseDate DESC
        `);
        const payslips = hRes2.recordset.map((r) => {
            const full = payslipOf(r);
            return {
                month: full.month,
                year: full.year,
                net: full.net,
                baseSalary: full.baseSalary,
            };
        });

        // ── مكافآت وإضافات الشهر الحالي (من الإشراف) ───────────
        const rReq = new sql.Request();
        const rRes = await rReq
            .input('empId', sql.Int, empId)
            .input('month', sql.Int, month)
            .input('year', sql.Int, year)
            .query(`
                SELECT
                    ISNULL(SUM(CASE WHEN KindPenalty = N'مكافاه' THEN amountPenalty ELSE 0 END), 0) AS Reward,
                    ISNULL(SUM(CASE WHEN KindPenalty = N'اضافى' THEN amountPenalty ELSE 0 END), 0) AS ExtraTime,
                    ISNULL(SUM(CASE WHEN KindPenalty = N'بدل' THEN amountPenalty ELSE 0 END), 0) AS Badal
                FROM tbl_eshraf
                WHERE empolyeeID = @empId
                  AND MONTH(datePenalty) = @month AND YEAR(datePenalty) = @year
            `);
        const rewards = rRes.recordset[0] || { Reward: 0, ExtraTime: 0, Badal: 0 };

        // ── السلف وأقساطها (من الإشراف) ────────────────────────
        const sReq = new sql.Request();
        const sRes = await sReq
            .input('empId', sql.Int, empId)
            .input('today', sql.Date, todayStr)
            .query(`
                SELECT
                    ISNULL(SUM(CASE WHEN KindPenalty = N'سلفه' THEN amountPenalty ELSE 0 END), 0) AS TotalLoans,
                    ISNULL(SUM(CASE WHEN KindPenalty = N'قسط سلفه' THEN amountPenalty ELSE 0 END), 0) AS TotalInstallments,
                    ISNULL(SUM(CASE WHEN KindPenalty = N'قسط سلفه' AND datePenalty <= @today THEN amountPenalty ELSE 0 END), 0) AS DueInstallments
                FROM tbl_eshraf
                WHERE empolyeeID = @empId
                  AND KindPenalty IN (N'سلفه', N'قسط سلفه')
            `);
        const ln = sRes.recordset[0] || {};
        const loans = {
            totalLoans: ln.TotalLoans || 0,
            totalInstallments: ln.TotalInstallments || 0,
            dueInstallments: ln.DueInstallments || 0,
            remainingInstallments:
                (ln.TotalInstallments || 0) - (ln.DueInstallments || 0),
        };

        res.json({
            success: true,
            data: {
                employee: {
                    empName: emp.empName,
                    job: emp.job,
                    branchName: emp.branchName,
                    hireDate: emp.HireDate,
                    exemptFromAttendance: !!emp.ExemptFromAttendance,
                },
                balances: bRes.recordset,
                attendance: {
                    month: att.month,
                    year: att.year,
                    present: att.present,
                    lateCount: att.lateCount,
                    lateMinutes: att.lateMinutes,
                    leaveDays: att.leaveDays,
                    absentDays: att.absentDays,
                    recent,
                },
                payslip,
                payslipPending,
                payslips,
                rewardsThisMonth: {
                    reward: rewards.Reward || 0,
                    extraTime: rewards.ExtraTime || 0,
                    badal: rewards.Badal || 0,
                },
                loans,
            },
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

// حضور شهر بعينه — لشاشة «سجل حضوري الكامل»
exports.getMyAttendance = async (req, res) => {
    try {
        const empId = parseInt(req.query.empId, 10);
        const year = parseInt(req.query.year, 10);
        const month = parseInt(req.query.month, 10);
        if (!empId || !year || !month || month < 1 || month > 12) {
            return res
                .status(400)
                .json({ success: false, message: 'بيانات الشهر ناقصة' });
        }
        const emp = await loadEmployee(empId);
        if (!emp) {
            return res
                .status(404)
                .json({ success: false, message: 'الموظف غير موجود' });
        }
        const att = await computeAttendance(emp, empId, year, month);
        res.json({ success: true, data: att });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};
