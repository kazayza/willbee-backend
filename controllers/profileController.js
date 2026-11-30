const { sql } = require('../config/db');

// ═══════════════════════════════════════════════════════════════
// 👤 ملفي — شاشة الموظف الخاصة: بياناته هو فقط.
//    رصيد إجازاته، حضور شهره من سجلات البصمة، آخر مرتب
//    محسوب له من أرشيف المرتبات، مكافآت الشهر من الإشراف،
//    وسلفه وأقساطها من الإشراف أيضًا (السلفة وأقساطها بنود
//    إشراف في هذا النظام). قراءة فقط — لا تعديل من هنا.
// ═══════════════════════════════════════════════════════════════

const egyptNow = () =>
    new Date(new Date().toLocaleString('en-US', { timeZone: 'Africa/Cairo' }));

const pad = (n) => String(n).padStart(2, '0');
const fmt = (d) =>
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

exports.getMyProfile = async (req, res) => {
    try {
        const empId = parseInt(req.query.empId, 10);
        if (!empId) {
            return res
                .status(400)
                .json({ success: false, message: 'رقم الموظف مفقود' });
        }

        // ── بيانات الموظف ──────────────────────────────────────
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
        const emp = eRes.recordset[0];
        if (!emp) {
            return res
                .status(404)
                .json({ success: false, message: 'الموظف غير موجود' });
        }

        const now = egyptNow();
        const year = now.getFullYear();
        const month = now.getMonth() + 1;
        const todayStr = fmt(now);
        const monthStart = `${year}-${pad(month)}-01`;
        const monthEndDate = new Date(year, month, 0);
        const monthEnd = fmt(monthEndDate);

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

        // ── حضور الشهر من سجلات البصمة ─────────────────────────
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
        const cur = new Date(year, month - 1, 1, 12);
        while (cur <= now) {
            const dstr = fmt(cur);
            const log = logByDate[dstr];
            const isToday = dstr === todayStr;
            if (log && log.CheckInTime) {
                present++;
                if ((log.LateMinutes || 0) > 0) {
                    lateCount++;
                    lateMinutes += log.LateMinutes;
                }
            } else if (leaveByDate[dstr]) {
                if (!isOffDay(dstr, cur)) leaveDays++;
            } else if (!isToday && !isOffDay(dstr, cur) && !emp.ExemptFromAttendance) {
                absentDays++;
            }
            cur.setDate(cur.getDate() + 1);
        }

        // آخر سبعة أيام: حالة كل يوم
        const recent = [];
        for (let i = 0; i < 7; i++) {
            const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i, 12);
            const dstr = fmt(d);
            const log = logByDate[dstr];
            let kind;
            if (log && log.CheckInTime) kind = 'present';
            else if (leaveByDate[dstr]) kind = 'leave';
            else if (isOffDay(dstr, d)) kind = 'off';
            else if (dstr === todayStr) kind = 'today';
            else kind = 'absent';
            recent.push({
                date: dstr,
                kind,
                checkIn: log?.CheckInTime || null,
                checkOut: log?.CheckOutTime || null,
                lateMinutes: log?.LateMinutes || 0,
                leaveType: leaveByDate[dstr] || null,
            });
        }

        // ── آخر مرتب محسوب (أرشيف المرتبات) ────────────────────
        const pReq = new sql.Request();
        const pRes = await pReq.input('empId', sql.Int, empId).query(`
            SELECT TOP 1
                   MONTH(ex.expenseDate) AS M, YEAR(ex.expenseDate) AS Y,
                   ex.salaryDone,
                   d.salary AS BaseSalary, d.extraTime, d.badal, d.Reward,
                   d.penalty, d.busSub, d.qstSolfa, d.Solfa,
                   d.[absence's _Day] AS AbsenceDays, d.absence AS absenceAmount
            FROM tbl_ExpensesDetalis d
            INNER JOIN tbl_expenses ex ON ex.ID = d.IDExpense
            WHERE d.empolyee_ID = @empId AND ex.Kind = N'مرتبات'
            ORDER BY ex.expenseDate DESC
        `);
        let payslip = null;
        if (pRes.recordset.length > 0) {
            const p = pRes.recordset[0];
            const totalAdd =
                (p.BaseSalary || 0) + (p.extraTime || 0) + (p.badal || 0) + (p.Reward || 0);
            const totalSub =
                (p.penalty || 0) + (p.busSub || 0) + (p.absenceAmount || 0) + (p.qstSolfa || 0);
            payslip = {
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
                    month,
                    year,
                    present,
                    lateCount,
                    lateMinutes,
                    leaveDays,
                    absentDays,
                    recent,
                },
                payslip,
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
