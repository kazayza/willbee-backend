const { sql } = require('../config/db');
const admin = require('firebase-admin');

// ═══════════════════════════════════════════════════════════════
// 🌴 الإجازات وأرصدتها — المرحلة الثالثة (النصف الثاني)
//    الأنواع يديرها الأدمن، والرصيد لكل موظف وعام ونوع،
//    والطلب يعتمده مدير فرع الموظف أو الأدمن مع إشعار فوري،
//    والمدة تُحسب بأيام العمل فقط (تُستبعد راحة الفرع الأسبوعية
//    والعطلات الرسمية)، والمستخدم يزداد عند الاعتماد فقط.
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

const notifyUsers = async (users, title, message, type) => {
    try {
        const tokens = [];
        for (const u of users) {
            const ins = new sql.Request();
            ins.input('uid', sql.Int, u.UserId);
            ins.input('title', sql.NVarChar, title);
            ins.input('msg', sql.NVarChar, message);
            ins.input('type', sql.NVarChar, type || 'Leave');
            await ins.query(`
                INSERT INTO tbl_Notifications
                (UserID, Title, Message, NotificationType, IsRead, CreatedAt, IsDeleted)
                VALUES (@uid, @title, @msg, @type, 0, ${EGYPT_TS}, 0)
            `);
            if (u.fcm_token) tokens.push(u.fcm_token);
        }
        if (tokens.length > 0) {
            try {
                await admin.messaging().sendEachForMulticast({
                    notification: { title, body: message },
                    tokens,
                });
            } catch (e) {
                console.error('FCM send failed:', e.message);
            }
        }
    } catch (e) {
        console.error('notifyUsers failed:', e.message);
    }
};

// قاعدة الاعتماد: الأدمن لكل الفروع، ومدير الفرع لفرعه فقط
const approversForBranch = async (branchId) => {
    const r = new sql.Request();
    const res = await r
        .input('branchId', sql.SmallInt, branchId || -1)
        .query(`
            SELECT u.UserId, u.fcm_token
            FROM tbl_users u
            LEFT JOIN tbl_empolyee e ON e.ID = u.EmpID
            WHERE ISNULL(u.IsActive, 1) = 1
              AND (u.Role IN ('Admin', 'admin')
                   OR (u.Role IN ('Manager', 'مدير')
                       AND e.BranchID = @branchId))
        `);
    return res.recordset;
};

const resolveViewerScope = async (viewerUserId) => {
    const uid = parseInt(viewerUserId, 10);
    if (!uid) return null;
    const r = new sql.Request();
    const res = await r
        .input('uid', sql.Int, uid)
        .query(`
            SELECT u.Role, e.BranchID
            FROM tbl_users u
            LEFT JOIN tbl_empolyee e ON e.ID = u.EmpID
            WHERE u.UserId = @uid AND ISNULL(u.IsActive, 1) = 1
        `);
    if (res.recordset.length === 0) return null;
    const row = res.recordset[0];
    if (row.Role === 'Admin' || row.Role === 'admin') return { all: true };
    if (row.Role === 'Manager' || row.Role === 'مدير') {
        return { all: false, branchId: row.BranchID ?? -1 };
    }
    return { all: false, branchId: -1 };
};

const userForEmployee = async (empId) => {
    const r = new sql.Request();
    const res = await r
        .input('empId', sql.Int, empId)
        .query(`
            SELECT UserId, fcm_token FROM tbl_users
            WHERE EmpID = @empId AND ISNULL(IsActive, 1) = 1
        `);
    return res.recordset;
};

const loadEmployee = async (empId) => {
    const r = new sql.Request();
    const res = await r
        .input('empId', sql.Int, empId)
        .query(`
            SELECT e.ID, e.empName, e.BranchID, b.branchName, b.WeeklyOffDays
            FROM tbl_empolyee e
            LEFT JOIN tbl_Branch b ON b.IDbranch = e.BranchID
            WHERE e.ID = @empId
        `);
    return res.recordset[0] || null;
};

// إنشاء صفوف رصيد العام للموظف لكل الأنواع النشطة إن لم توجد
const ensureEmployeeBalances = async (empId, year) => {
    const r = new sql.Request();
    await r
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
};

const balanceRow = async (empId, year, leaveTypeId) => {
    const r = new sql.Request();
    const res = await r
        .input('empId', sql.Int, empId)
        .input('year', sql.Int, year)
        .input('typeId', sql.Int, leaveTypeId)
        .query(`
            SELECT BalanceID, Entitled, CarriedOver, UsedDays
            FROM tbl_LeaveBalance
            WHERE EmpID = @empId AND Year = @year AND LeaveTypeID = @typeId
        `);
    return res.recordset[0] || null;
};

// أيام العمل بين تاريخين: تُستبعد الراحة الأسبوعية لفرع الموظف
// (أرقام الأيام: الأحد 0 … السبت 6) والعطلات الرسمية
const workingDays = async (weeklyOffDays, startDate, endDate) => {
    const holReq = new sql.Request();
    const hol = await holReq
        .input('from', sql.Date, startDate)
        .input('to', sql.Date, endDate)
        .query(`
            SELECT CONVERT(varchar(10), HolidayDate, 23) AS HolidayDate
            FROM tbl_OfficialHoliday
            WHERE HolidayDate BETWEEN @from AND @to
        `);
    const holidays = new Set(hol.recordset.map((h) => h.HolidayDate));
    const offDays = String(weeklyOffDays || '')
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s !== '');
    const fmt = (d) =>
        `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    let count = 0;
    const cur = new Date(`${startDate}T12:00:00`);
    const last = new Date(`${endDate}T12:00:00`);
    while (cur <= last) {
        if (!offDays.includes(String(cur.getDay())) && !holidays.has(fmt(cur))) {
            count++;
        }
        cur.setDate(cur.getDate() + 1);
    }
    return count;
};

const dateOk = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));

// ───────────────────────────────────────────────────────────────
// 🏷️ أنواع الإجازات
// ───────────────────────────────────────────────────────────────
exports.getTypes = async (req, res) => {
    try {
        const r = new sql.Request();
        const result = await r.query(`
            SELECT LeaveTypeID, TypeName, IsPaid, DefaultDays, MaxCarryOver, IsActive
            FROM tbl_LeaveType ORDER BY LeaveTypeID
        `);
        res.json({ success: true, data: result.recordset });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

exports.createType = async (req, res) => {
    try {
        const { typeName, isPaid, defaultDays, maxCarryOver, byName } =
            req.body || {};
        if (!typeName || !String(typeName).trim()) {
            return res
                .status(400)
                .json({ success: false, message: 'اسم النوع مطلوب' });
        }
        const r = new sql.Request();
        const result = await r
            .input('name', sql.NVarChar(50), String(typeName).trim())
            .input('paid', sql.Bit, isPaid ? 1 : 0)
            .input('def', sql.Int, parseInt(defaultDays, 10) || 0)
            .input('carry', sql.Int, parseInt(maxCarryOver, 10) || 0)
            .query(`
                INSERT INTO tbl_LeaveType (TypeName, IsPaid, DefaultDays, MaxCarryOver)
                VALUES (@name, @paid, @def, @carry);
                SELECT CAST(SCOPE_IDENTITY() AS int) AS NewID;
            `);
        const newId = result.recordset[0].NewID;
        await auditLog('Add', 'tbl_LeaveType', newId, null, {
            TypeName: String(typeName).trim(),
            IsPaid: !!isPaid,
            DefaultDays: parseInt(defaultDays, 10) || 0,
            MaxCarryOver: parseInt(maxCarryOver, 10) || 0,
            _editor: byName || null,
        });
        res.json({ success: true, message: 'تمت إضافة النوع', data: { id: newId } });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

exports.updateType = async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const { typeName, isPaid, defaultDays, maxCarryOver, isActive, byName } =
            req.body || {};
        if (!typeName || !String(typeName).trim()) {
            return res
                .status(400)
                .json({ success: false, message: 'اسم النوع مطلوب' });
        }
        const r = new sql.Request();
        await r
            .input('id', sql.Int, id)
            .input('name', sql.NVarChar(50), String(typeName).trim())
            .input('paid', sql.Bit, isPaid ? 1 : 0)
            .input('def', sql.Int, parseInt(defaultDays, 10) || 0)
            .input('carry', sql.Int, parseInt(maxCarryOver, 10) || 0)
            .input('active', sql.Bit, isActive === false ? 0 : 1)
            .query(`
                UPDATE tbl_LeaveType
                SET TypeName = @name, IsPaid = @paid, DefaultDays = @def,
                    MaxCarryOver = @carry, IsActive = @active
                WHERE LeaveTypeID = @id
            `);
        await auditLog('Update', 'tbl_LeaveType', id, null, {
            TypeName: String(typeName).trim(),
            IsPaid: !!isPaid,
            DefaultDays: parseInt(defaultDays, 10) || 0,
            MaxCarryOver: parseInt(maxCarryOver, 10) || 0,
            IsActive: isActive !== false,
            _editor: byName || null,
        });
        res.json({ success: true, message: 'تم حفظ النوع' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

// ───────────────────────────────────────────────────────────────
// 💰 الأرصدة
// ───────────────────────────────────────────────────────────────
exports.myBalances = async (req, res) => {
    try {
        const empId = parseInt(req.query.empId, 10);
        const year = parseInt(req.query.year, 10) || new Date().getFullYear();
        if (!empId) {
            return res
                .status(400)
                .json({ success: false, message: 'رقم الموظف مفقود' });
        }
        await ensureEmployeeBalances(empId, year);
        const r = new sql.Request();
        const result = await r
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
        res.json({ success: true, data: result.recordset });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

exports.allBalances = async (req, res) => {
    try {
        const year = parseInt(req.query.year, 10) || new Date().getFullYear();
        const branchId = parseInt(req.query.branchId, 10) || null;
        // إنشاء أرصدة العام لكل الموظفين النشطين دفعة واحدة
        const init = new sql.Request();
        await init.input('year', sql.Int, year).query(`
            INSERT INTO tbl_LeaveBalance (EmpID, Year, LeaveTypeID, Entitled, CarriedOver, UsedDays)
            SELECT e.ID, @year, t.LeaveTypeID, t.DefaultDays, 0, 0
            FROM tbl_empolyee e
            CROSS JOIN tbl_LeaveType t
            WHERE ISNULL(e.empstatus, 1) = 1 AND t.IsActive = 1
              AND NOT EXISTS (
                  SELECT 1 FROM tbl_LeaveBalance b
                  WHERE b.EmpID = e.ID AND b.Year = @year
                    AND b.LeaveTypeID = t.LeaveTypeID)
        `);
        const r = new sql.Request();
        r.input('year', sql.Int, year);
        r.input('branchId', sql.SmallInt, branchId || -1);
        const result = await r.query(`
            SELECT e.ID AS EmpID, e.empName, e.BranchID, br.branchName,
                   b.LeaveTypeID, t.TypeName, t.IsPaid,
                   b.Entitled, b.CarriedOver, b.UsedDays,
                   (b.Entitled + b.CarriedOver - b.UsedDays) AS Remaining
            FROM tbl_LeaveBalance b
            JOIN tbl_empolyee e ON e.ID = b.EmpID
            LEFT JOIN tbl_Branch br ON br.IDbranch = e.BranchID
            JOIN tbl_LeaveType t ON t.LeaveTypeID = b.LeaveTypeID
            WHERE b.Year = @year AND t.IsActive = 1
              AND ISNULL(e.empstatus, 1) = 1
              AND (@branchId = -1 OR e.BranchID = @branchId)
            ORDER BY e.empName, b.LeaveTypeID
        `);
        res.json({ success: true, data: result.recordset });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

exports.adjustBalance = async (req, res) => {
    try {
        const { empId, year, leaveTypeId, entitled, carriedOver, byName } =
            req.body || {};
        const y = parseInt(year, 10);
        if (!empId || !y || !leaveTypeId) {
            return res
                .status(400)
                .json({ success: false, message: 'بيانات الرصيد ناقصة' });
        }
        await ensureEmployeeBalances(parseInt(empId, 10), y);
        const before = await balanceRow(
            parseInt(empId, 10),
            y,
            parseInt(leaveTypeId, 10)
        );
        const r = new sql.Request();
        await r
            .input('empId', sql.Int, parseInt(empId, 10))
            .input('year', sql.Int, y)
            .input('typeId', sql.Int, parseInt(leaveTypeId, 10))
            .input('ent', sql.Int, parseInt(entitled, 10) || 0)
            .input('car', sql.Int, parseInt(carriedOver, 10) || 0)
            .query(`
                UPDATE tbl_LeaveBalance
                SET Entitled = @ent, CarriedOver = @car
                WHERE EmpID = @empId AND Year = @year AND LeaveTypeID = @typeId
            `);
        await auditLog('Update', 'tbl_LeaveBalance', before?.BalanceID ?? null,
            before
                ? { Entitled: before.Entitled, CarriedOver: before.CarriedOver }
                : null,
            {
                EmpID: parseInt(empId, 10),
                Year: y,
                LeaveTypeID: parseInt(leaveTypeId, 10),
                Entitled: parseInt(entitled, 10) || 0,
                CarriedOver: parseInt(carriedOver, 10) || 0,
                _editor: byName || null,
            });
        res.json({ success: true, message: 'تم تعديل الرصيد' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

// ترحيل متبقي عام إلى العام التالي بحد كل نوع الأقصى.
// اختياريًا: لموظفين محددين فقط (empIds)، وبشرط حد أدنى لمدة
// الخدمة (minServiceMonths): من لم يكملها يُنشأ رصيده الجديد
// بالمستحق فقط ومرحّل صفر — ومن لا تاريخ تعيين له يُرحَّل له.
exports.rollover = async (req, res) => {
    try {
        const body = req.body || {};
        const fromYear = parseInt(body.fromYear, 10);
        const byName = body.byName;
        const minMonths = Math.max(0, parseInt(body.minServiceMonths, 10) || 0);
        const empIds = Array.isArray(body.empIds)
            ? body.empIds.map((x) => parseInt(x, 10)).filter((x) => x > 0)
            : [];
        if (!fromYear) {
            return res
                .status(400)
                .json({ success: false, message: 'حدد عام الترحيل منه' });
        }
        const toYear = fromYear + 1;
        const empFilter =
            empIds.length > 0
                ? `AND b.EmpID IN (${empIds.join(',')})`
                : '';

        // عدّ المستبعدين بشرط الخدمة قبل التنفيذ (للإبلاغ الشفاف)
        let skippedByTenure = 0;
        if (minMonths > 0) {
            const cReq = new sql.Request();
            const cRes = await cReq
                .input('fromYear', sql.Int, fromYear)
                .input('toYear', sql.Int, toYear)
                .input('minMonths', sql.Int, minMonths)
                .query(`
                    SELECT COUNT(*) AS Cnt
                    FROM tbl_LeaveBalance b
                    JOIN tbl_LeaveType t ON t.LeaveTypeID = b.LeaveTypeID
                    JOIN tbl_empolyee e ON e.ID = b.EmpID
                    WHERE b.Year = @fromYear AND t.IsActive = 1
                      AND t.MaxCarryOver > 0
                      AND (b.Entitled + b.CarriedOver - b.UsedDays) > 0
                      AND e.jobdate IS NOT NULL
                      AND e.jobdate > DATEADD(month, -@minMonths, DATEFROMPARTS(@toYear, 1, 1))
                      ${empFilter}
                      AND NOT EXISTS (
                          SELECT 1 FROM tbl_LeaveBalance n
                          WHERE n.EmpID = b.EmpID AND n.Year = @toYear
                            AND n.LeaveTypeID = b.LeaveTypeID)
                `);
            skippedByTenure = cRes.recordset[0]?.Cnt || 0;
        }

        const r = new sql.Request();
        const result = await r
            .input('fromYear', sql.Int, fromYear)
            .input('toYear', sql.Int, toYear)
            .input('minMonths', sql.Int, minMonths)
            .query(`
                INSERT INTO tbl_LeaveBalance (EmpID, Year, LeaveTypeID, Entitled, CarriedOver, UsedDays)
                SELECT b.EmpID, @toYear, b.LeaveTypeID, t.DefaultDays,
                       CASE
                           WHEN @minMonths > 0 AND e.jobdate IS NOT NULL
                                AND e.jobdate > DATEADD(month, -@minMonths, DATEFROMPARTS(@toYear, 1, 1))
                               THEN 0
                           WHEN (b.Entitled + b.CarriedOver - b.UsedDays) < 0 THEN 0
                           WHEN (b.Entitled + b.CarriedOver - b.UsedDays) > t.MaxCarryOver
                               THEN t.MaxCarryOver
                           ELSE (b.Entitled + b.CarriedOver - b.UsedDays)
                       END,
                       0
                FROM tbl_LeaveBalance b
                JOIN tbl_LeaveType t ON t.LeaveTypeID = b.LeaveTypeID
                JOIN tbl_empolyee e ON e.ID = b.EmpID
                WHERE b.Year = @fromYear AND t.IsActive = 1
                  ${empFilter}
                  AND NOT EXISTS (
                      SELECT 1 FROM tbl_LeaveBalance n
                      WHERE n.EmpID = b.EmpID AND n.Year = @toYear
                        AND n.LeaveTypeID = b.LeaveTypeID)
            `);
        const created = result.rowsAffected[0] || 0;
        await auditLog('Update', 'tbl_LeaveBalance', null, null, {
            _action: 'ترحيل أرصدة الإجازات',
            FromYear: fromYear,
            ToYear: toYear,
            CreatedRows: created,
            MinServiceMonths: minMonths,
            SelectedOnly: empIds.length > 0,
            SkippedByTenure: skippedByTenure,
            _editor: byName || null,
        });
        res.json({
            success: true,
            message:
                created > 0
                    ? `تم ترحيل الأرصدة إلى عام ${toYear} (${created} رصيدًا)` +
                      (skippedByTenure > 0
                          ? ` — واستُبعد ${skippedByTenure} رصيدًا من الترحيل لعدم اكتمال مدة الخدمة (أُنشئ بالمستحق فقط)`
                          : '')
                    : `أرصدة عام ${toYear} موجودة من قبل — لم يُرحَّل شيء جديد`,
            data: { toYear, created, skippedByTenure },
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

// ───────────────────────────────────────────────────────────────
// 📝 طلبات الإجازات
// ───────────────────────────────────────────────────────────────
exports.createRequest = async (req, res) => {
    try {
        const { empId, leaveTypeId, startDate, endDate, reason } = req.body || {};
        if (!empId || !leaveTypeId || !dateOk(startDate) || !dateOk(endDate)) {
            return res.status(400).json({
                success: false,
                message: 'أكمل نوع الإجازة وتاريخي البداية والنهاية',
            });
        }
        if (endDate < startDate) {
            return res.status(400).json({
                success: false,
                message: 'تاريخ النهاية قبل تاريخ البداية',
            });
        }
        if (!reason || !String(reason).trim()) {
            return res
                .status(400)
                .json({ success: false, message: 'سبب الإجازة مطلوب' });
        }
        const emp = await loadEmployee(parseInt(empId, 10));
        if (!emp) {
            return res
                .status(404)
                .json({ success: false, message: 'الموظف غير موجود' });
        }
        const tReq = new sql.Request();
        const tRes = await tReq
            .input('id', sql.Int, parseInt(leaveTypeId, 10))
            .query(`
                SELECT LeaveTypeID, TypeName, IsActive FROM tbl_LeaveType
                WHERE LeaveTypeID = @id
            `);
        const type = tRes.recordset[0];
        if (!type || !type.IsActive) {
            return res
                .status(400)
                .json({ success: false, message: 'نوع الإجازة غير متاح' });
        }

        const days = await workingDays(emp.WeeklyOffDays, startDate, endDate);
        if (days === 0) {
            return res.status(400).json({
                success: false,
                message:
                    'الفترة المختارة كلها أيام راحة أسبوعية أو عطلات رسمية — لا توجد فيها أيام عمل',
            });
        }

        // تداخل مع طلب معلق أو معتمد
        const oReq = new sql.Request();
        const overlap = await oReq
            .input('empId', sql.Int, emp.ID)
            .input('from', sql.Date, startDate)
            .input('to', sql.Date, endDate)
            .query(`
                SELECT RequestID FROM tbl_LeaveRequest
                WHERE EmpID = @empId AND Status IN ('pending', 'approved')
                  AND StartDate <= @to AND EndDate >= @from
            `);
        if (overlap.recordset.length > 0) {
            return res.status(409).json({
                success: false,
                message: 'لديك طلب إجازة آخر يتداخل مع هذه الفترة',
            });
        }

        // كفاية الرصيد في عام البداية
        const year = parseInt(startDate.slice(0, 4), 10);
        await ensureEmployeeBalances(emp.ID, year);
        const bal = await balanceRow(emp.ID, year, type.LeaveTypeID);
        const remaining = bal
            ? bal.Entitled + bal.CarriedOver - bal.UsedDays
            : 0;
        if (days > remaining) {
            return res.status(400).json({
                success: false,
                message: `رصيدك المتبقي من «${type.TypeName}» هو ${remaining} يوم — والمطلوب ${days} أيام عمل`,
            });
        }

        const ins = new sql.Request();
        const insRes = await ins
            .input('empId', sql.Int, emp.ID)
            .input('typeId', sql.Int, type.LeaveTypeID)
            .input('from', sql.Date, startDate)
            .input('to', sql.Date, endDate)
            .input('days', sql.Int, days)
            .input('reason', sql.NVarChar(255), String(reason).trim())
            .query(`
                INSERT INTO tbl_LeaveRequest
                    (EmpID, LeaveTypeID, StartDate, EndDate, DaysCount, Reason)
                VALUES (@empId, @typeId, @from, @to, @days, @reason);
                SELECT CAST(SCOPE_IDENTITY() AS int) AS NewID;
            `);
        const newId = insRes.recordset[0].NewID;
        await auditLog('Add', 'tbl_LeaveRequest', newId, null, {
            EmpID: emp.ID,
            EmpName: emp.empName,
            TypeName: type.TypeName,
            StartDate: startDate,
            EndDate: endDate,
            DaysCount: days,
            _editor: emp.empName,
        });
        const approvers = await approversForBranch(emp.BranchID);
        await notifyUsers(
            approvers,
            'طلب إجازة جديد',
            `${emp.empName} طلب ${type.TypeName} من ${startDate} إلى ${endDate} (${days} أيام عمل)`,
            'Leave'
        );
        res.json({
            success: true,
            message: `تم إرسال طلب الإجازة — المدة المحسوبة ${days} أيام عمل`,
            data: { id: newId, daysCount: days },
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

exports.myRequests = async (req, res) => {
    try {
        const empId = parseInt(req.query.empId, 10);
        if (!empId) {
            return res
                .status(400)
                .json({ success: false, message: 'رقم الموظف مفقود' });
        }
        const r = new sql.Request();
        const result = await r.input('empId', sql.Int, empId).query(`
            SELECT TOP 50 lr.RequestID, lr.LeaveTypeID, t.TypeName, t.IsPaid,
                   CONVERT(varchar(10), lr.StartDate, 23) AS StartDate,
                   CONVERT(varchar(10), lr.EndDate, 23) AS EndDate,
                   lr.DaysCount, lr.Reason, lr.Status, lr.DecidedBy,
                   CONVERT(varchar(16), lr.DecidedAt, 120) AS DecidedAt
            FROM tbl_LeaveRequest lr
            JOIN tbl_LeaveType t ON t.LeaveTypeID = lr.LeaveTypeID
            WHERE lr.EmpID = @empId
            ORDER BY lr.RequestID DESC
        `);
        res.json({ success: true, data: result.recordset });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

exports.listRequests = async (req, res) => {
    try {
        const status = (req.query.status || 'pending').toString();
        let scopeAll = 1;
        let scopeBranch = -1;
        if (req.query.viewerUserId) {
            const scope = await resolveViewerScope(req.query.viewerUserId);
            if (!scope) return res.json({ success: true, data: [] });
            scopeAll = scope.all ? 1 : 0;
            scopeBranch = scope.branchId ?? -1;
        }
        const r = new sql.Request();
        const result = await r
            .input('status', sql.VarChar(10), status)
            .input('scopeAll', sql.Int, scopeAll)
            .input('scopeBranch', sql.Int, scopeBranch)
            .query(`
                SELECT lr.RequestID, lr.EmpID, e.empName, e.BranchID,
                       b.branchName, lr.LeaveTypeID, t.TypeName, t.IsPaid,
                       CONVERT(varchar(10), lr.StartDate, 23) AS StartDate,
                       CONVERT(varchar(10), lr.EndDate, 23) AS EndDate,
                       lr.DaysCount, lr.Reason, lr.Status, lr.DecidedBy
                FROM tbl_LeaveRequest lr
                JOIN tbl_empolyee e ON e.ID = lr.EmpID
                LEFT JOIN tbl_Branch b ON b.IDbranch = e.BranchID
                JOIN tbl_LeaveType t ON t.LeaveTypeID = lr.LeaveTypeID
                WHERE (@status = 'all' OR lr.Status = @status)
                  AND (@scopeAll = 1 OR e.BranchID = @scopeBranch)
                ORDER BY CASE WHEN lr.Status = 'pending' THEN 0 ELSE 1 END,
                         lr.StartDate
            `);
        res.json({ success: true, data: result.recordset });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

exports.decideRequest = async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const { status, byName, deciderUserId } = req.body || {};
        if (status !== 'approved' && status !== 'rejected') {
            return res
                .status(400)
                .json({ success: false, message: 'قرار غير صحيح' });
        }
        const look = new sql.Request();
        const found = await look.input('id', sql.Int, id).query(`
            SELECT lr.RequestID, lr.EmpID, lr.LeaveTypeID, lr.Status,
                   lr.DaysCount,
                   CONVERT(varchar(10), lr.StartDate, 23) AS StartDate,
                   CONVERT(varchar(10), lr.EndDate, 23) AS EndDate,
                   e.empName, e.BranchID, t.TypeName
            FROM tbl_LeaveRequest lr
            JOIN tbl_empolyee e ON e.ID = lr.EmpID
            JOIN tbl_LeaveType t ON t.LeaveTypeID = lr.LeaveTypeID
            WHERE lr.RequestID = @id
        `);
        const row = found.recordset[0];
        if (!row) {
            return res
                .status(404)
                .json({ success: false, message: 'الطلب غير موجود' });
        }
        if (row.Status !== 'pending') {
            return res.status(409).json({
                success: false,
                message: 'تم البت في هذا الطلب من قبل',
            });
        }
        if (deciderUserId) {
            const scope = await resolveViewerScope(deciderUserId);
            if (!scope || (!scope.all && scope.branchId !== row.BranchID)) {
                return res.status(403).json({
                    success: false,
                    message:
                        'هذا الطلب يخص فرعًا آخر — الاعتماد لمدير فرعه أو الأدمن',
                });
            }
        }
        const upd = new sql.Request();
        const updRes = await upd
            .input('id', sql.Int, id)
            .input('status', sql.VarChar(10), status)
            .input('by', sql.NVarChar(100), byName || '')
            .query(`
                UPDATE tbl_LeaveRequest
                SET Status = @status, DecidedBy = @by, DecidedAt = ${EGYPT_TS}
                WHERE RequestID = @id AND Status = 'pending'
            `);
        if (!updRes.rowsAffected[0]) {
            return res.status(409).json({
                success: false,
                message: 'تم البت في هذا الطلب من قبل',
            });
        }
        if (status === 'approved') {
            const year = parseInt(String(row.StartDate).slice(0, 4), 10);
            await ensureEmployeeBalances(row.EmpID, year);
            const bUpd = new sql.Request();
            await bUpd
                .input('empId', sql.Int, row.EmpID)
                .input('year', sql.Int, year)
                .input('typeId', sql.Int, row.LeaveTypeID)
                .input('days', sql.Int, row.DaysCount)
                .query(`
                    UPDATE tbl_LeaveBalance
                    SET UsedDays = UsedDays + @days
                    WHERE EmpID = @empId AND Year = @year AND LeaveTypeID = @typeId
                `);
        }
        await auditLog('Update', 'tbl_LeaveRequest', id,
            { Status: 'pending' },
            {
                Status: status,
                Decision: status === 'approved' ? 'معتمد' : 'مرفوض',
                EmpName: row.empName,
                TypeName: row.TypeName,
                DaysCount: row.DaysCount,
                _editor: byName || null,
            });
        const empUsers = await userForEmployee(row.EmpID);
        await notifyUsers(
            empUsers,
            status === 'approved' ? 'تم اعتماد إجازتك' : 'تم رفض إجازتك',
            `${row.TypeName} من ${row.StartDate} إلى ${row.EndDate} (${row.DaysCount} أيام عمل) — القرار بواسطة ${byName || 'الإدارة'}`,
            'Leave'
        );
        res.json({
            success: true,
            message: status === 'approved' ? 'تم اعتماد الإجازة' : 'تم رفض الإجازة',
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

exports.cancelRequest = async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const empId = parseInt((req.body || {}).empId, 10);
        if (!empId) {
            return res
                .status(400)
                .json({ success: false, message: 'رقم الموظف مفقود' });
        }
        const upd = new sql.Request();
        const updRes = await upd
            .input('id', sql.Int, id)
            .input('empId', sql.Int, empId)
            .query(`
                UPDATE tbl_LeaveRequest SET Status = 'cancelled'
                WHERE RequestID = @id AND EmpID = @empId AND Status = 'pending'
            `);
        if (!updRes.rowsAffected[0]) {
            return res.status(409).json({
                success: false,
                message: 'لا يمكن إلغاء هذا الطلب — ربما تم البت فيه',
            });
        }
        await auditLog('Update', 'tbl_LeaveRequest', id,
            { Status: 'pending' },
            { Status: 'cancelled', Decision: 'ألغاه الموظف' });
        res.json({ success: true, message: 'تم إلغاء الطلب' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};
