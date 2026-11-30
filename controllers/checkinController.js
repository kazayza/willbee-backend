const { sql } = require('../config/db');
const admin = require('firebase-admin');

// ═══════════════════════════════════════════════════════════════
// 🕐 الحضور والانصراف بالبصمة من الهاتف — المرحلة الثانية
//    البصمة تتم على هاتف الموظف نفسه ولا تغادره أبدًا؛ الخادم
//    يستقبل طلب التسجيل بعد نجاح البصمة ويتحقق من: حق التسجيل،
//    ربط الجهاز، والموقع داخل نطاق الفرع — ثم يحسب التأخير
//    والانصراف المبكر بتوقيت مصر من إعدادات الفرع.
//    إعدادات مواعيد العمل والعطلات الرسمية يدخلها الأدمن فقط.
// ═══════════════════════════════════════════════════════════════

// الآن بتوقيت مصر (خادم Vercel يعمل UTC، فنحوّل صراحة)
const egyptNow = () =>
    new Date(new Date().toLocaleString('en-US', { timeZone: 'Africa/Cairo' }));

const pad = (n) => String(n).padStart(2, '0');
const dateStr = (d) =>
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const timeStr = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

// 'HH:mm' → دقائق من منتصف الليل
const toMinutes = (hhmm) => {
    if (!hhmm) return null;
    const [h, m] = String(hhmm).split(':').map(Number);
    return h * 60 + (m || 0);
};

// المسافة بين نقطتين بالمتر (Haversine)
const distanceMeters = (lat1, lon1, lat2, lon2) => {
    const R = 6371000;
    const dLat = ((lat2 - lat1) * Math.PI) / 180;
    const dLon = ((lon2 - lon1) * Math.PI) / 180;
    const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos((lat1 * Math.PI) / 180) *
            Math.cos((lat2 * Math.PI) / 180) *
            Math.sin(dLon / 2) *
            Math.sin(dLon / 2);
    return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
};

// نوع اليوم لتاريخ معيّن: عطلة رسمية / إجازة أسبوعية / يوم عمل
const resolveDayKind = async (request, branchRow, dateObj, dateString) => {
    const hol = await request
        .input('holidayDate', sql.Date, dateString)
        .query(
            `SELECT HolidayName FROM tbl_OfficialHoliday WHERE HolidayDate = @holidayDate`
        );
    if (hol.recordset.length > 0) {
        return { kind: 'holiday', name: hol.recordset[0].HolidayName };
    }
    const offDays = String(branchRow?.WeeklyOffDays || '')
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s !== '');
    if (offDays.includes(String(dateObj.getDay()))) {
        return { kind: 'weekly_off', name: 'إجازة أسبوعية' };
    }
    return { kind: 'work', name: 'يوم عمل' };
};

// جلب الموظف مع إعدادات فرعه
const loadEmployeeWithBranch = async (empId) => {
    const request = new sql.Request();
    const res = await request
        .input('empId', sql.Int, empId)
        .query(`
            SELECT e.ID, e.empName, e.BranchID,
                   e.CanMobileCheckin, e.ExemptFromLocation,
                   e.ExemptFromAttendance, e.BoundDeviceId,
                   b.branchName,
                   b.Latitude, b.Longitude, b.CheckinRadiusMeters,
                   CONVERT(varchar(5), b.WorkStart, 108) AS WorkStart,
                   CONVERT(varchar(5), b.WorkEnd, 108) AS WorkEnd,
                   b.GraceMinutes, b.WeeklyOffDays
            FROM tbl_empolyee e
            LEFT JOIN tbl_Branch b ON b.IDbranch = e.BranchID
            WHERE e.ID = @empId
        `);
    return res.recordset[0] || null;
};

// التحققات المشتركة قبل أي تسجيل من الهاتف
const validateMobileAttempt = (emp, deviceId) => {
    if (emp.ExemptFromAttendance) {
        return 'هذا الموظف معفى من تسجيل الحضور والانصراف';
    }
    if (!emp.CanMobileCheckin) {
        return 'التسجيل من الهاتف غير مفعّل لهذا الموظف — راجع الإدارة';
    }
    if (!deviceId) return 'تعذر التعرف على هذا الهاتف';
    if (emp.BoundDeviceId && emp.BoundDeviceId !== deviceId) {
        return 'هذا ليس الهاتف المسجل لك — راجع الإدارة لإعادة تعيين الهاتف';
    }
    return null;
};

// مطابقة الموقع بأي فرع من فروع الحضانة (قرار المالك 2026-11-30):
// يكفي أن يكون الموظف داخل نطاق أي فرع مضبوطة إحداثياته، ويُحسب
// حضوره بمواعيد الفرع الذي بصم منه فعلًا ويُسجَّل اسمه في سجل اليوم.
const matchAnyBranch = async (lat, lng) => {
    const r = new sql.Request();
    const res = await r.query(`
        SELECT IDbranch, branchName, Latitude, Longitude,
               CheckinRadiusMeters,
               CONVERT(varchar(5), WorkStart, 108) AS WorkStart,
               CONVERT(varchar(5), WorkEnd, 108) AS WorkEnd,
               GraceMinutes, WeeklyOffDays
        FROM tbl_Branch
        WHERE Latitude IS NOT NULL AND Longitude IS NOT NULL
    `);
    let matched = null;
    let nearest = null;
    for (const b of res.recordset) {
        const dist = distanceMeters(
            Number(lat),
            Number(lng),
            Number(b.Latitude),
            Number(b.Longitude)
        );
        const radius = b.CheckinRadiusMeters || 150;
        if (!nearest || dist < nearest.dist) nearest = { branch: b, dist };
        if (dist <= radius && (!matched || dist < matched.dist)) {
            matched = { branch: b, dist };
        }
    }
    return {
        matched: matched ? matched.branch : null,
        nearest: nearest ? nearest.branch : null,
        nearestDist: nearest ? nearest.dist : null,
    };
};

// التحقق من الموقع: داخل نطاق أي فرع (إلا المعفيين من الموقع)
// تُرجع { error } عند الرفض أو { matched } عند القبول
const validateLocationAny = async (emp, lat, lng) => {
    if (emp.ExemptFromLocation) return { matched: null };
    if (lat == null || lng == null) {
        return { error: 'تعذر تحديد موقعك — فعّل خدمة الموقع وحاول مجددًا' };
    }
    const m = await matchAnyBranch(lat, lng);
    if (!m.matched) {
        if (m.nearest) {
            return {
                error: `أنت خارج نطاق كل الفروع — أقرب فرع «${m.nearest.branchName}» على بعد ${m.nearestDist} متر`,
            };
        }
        return { error: 'لم تُضبط إحداثيات أي فرع بعد — راجع الإدارة' };
    }
    return { matched: m.matched };
};

// إعدادات الفرع الفعّالة لحساب التأخير ونوع اليوم: مواعيد الفرع
// الذي بصم منه الموظف إن وُجد، وإلا مواعيد فرعه الأصلي
const effectiveSettings = (emp, matched) =>
    matched
        ? {
              ...emp,
              WorkStart: matched.WorkStart,
              WorkEnd: matched.WorkEnd,
              GraceMinutes: matched.GraceMinutes,
              WeeklyOffDays: matched.WeeklyOffDays,
          }
        : emp;

// تسجيل فرع البصمة الفعلي في سجل اليوم — بأفضل جهد: غياب العمود
// (قبل تشغيل SQL) لا يُفشل التسجيل نفسه أبدًا
const recordCheckinBranch = async (empId, today, branchId, onlyIfEmpty) => {
    if (!branchId) return;
    try {
        const r = new sql.Request();
        await r
            .input('b', sql.SmallInt, branchId)
            .input('e', sql.Int, empId)
            .input('d', sql.Date, today)
            .query(`
                UPDATE tbl_AttendanceLog
                SET CheckinBranchID = @b
                WHERE EmpID = @e AND LogDate = @d
                  ${onlyIfEmpty ? 'AND CheckinBranchID IS NULL' : ''}
            `);
    } catch (e) {
        console.error('recordCheckinBranch failed:', e.message);
    }
};


// ───────────────────────────────────────────────────────────────
// 📋 كتابة سجل المراجعة — خطؤها لا يُفشل العملية أبدًا
// ───────────────────────────────────────────────────────────────
const EGYPT_TS = "GETUTCDATE() AT TIME ZONE 'UTC' AT TIME ZONE 'Egypt Standard Time'";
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

// ───────────────────────────────────────────────────────────────
// 🔔 إشعار داخل التطبيق + دفع FCM لمستخدمين بعينهم
// ───────────────────────────────────────────────────────────────
const notifyUsers = async (users, title, message, type) => {
    try {
        const tokens = [];
        for (const u of users) {
            const ins = new sql.Request();
            ins.input('uid', sql.Int, u.UserId);
            ins.input('title', sql.NVarChar, title);
            ins.input('msg', sql.NVarChar, message);
            ins.input('type', sql.NVarChar, type || 'Attendance');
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

// قاعدة الاعتماد: الأدمن لكل الفروع، ومدير الفرع لفرعه فقط.
// مدير الفرع = مستخدم دوره مدير وموظفه المرتبط يعمل في هذا الفرع.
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

// نطاق رؤية مستخدم من هويته: الأدمن يرى الكل، والمدير فرعه،
// وغيرهما لا شيء. هوية غير معروفة ترجع null (لا رؤية).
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

const PERM_TYPE_LABELS = {
    late_morning: 'تأخير صباحي',
    early_leave: 'انصراف مبكر',
    temp_exit: 'خروج مؤقت',
};

// ───────────────────────────────────────────────────────────────
// ⚙️ إعدادات الفروع (الأدمن)
// ───────────────────────────────────────────────────────────────
exports.getBranchesSettings = async (req, res) => {
    try {
        const request = new sql.Request();
        const result = await request.query(`
            SELECT IDbranch, branchName, Latitude, Longitude,
                   CheckinRadiusMeters,
                   CONVERT(varchar(5), WorkStart, 108) AS WorkStart,
                   CONVERT(varchar(5), WorkEnd, 108) AS WorkEnd,
                   GraceMinutes, WeeklyOffDays
            FROM tbl_Branch
            ORDER BY IDbranch
        `);
        res.json({ success: true, data: result.recordset });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

exports.updateBranchSettings = async (req, res) => {
    try {
        const branchId = parseInt(req.params.id, 10);
        const {
            latitude,
            longitude,
            radiusMeters,
            workStart,
            workEnd,
            graceMinutes,
            weeklyOffDays,
        } = req.body || {};

        const lat = latitude === null || latitude === '' ? null : Number(latitude);
        const lng = longitude === null || longitude === '' ? null : Number(longitude);
        if (lat !== null && (Number.isNaN(lat) || lat < -90 || lat > 90)) {
            return res
                .status(400)
                .json({ success: false, message: 'خط العرض غير صحيح' });
        }
        if (lng !== null && (Number.isNaN(lng) || lng < -180 || lng > 180)) {
            return res
                .status(400)
                .json({ success: false, message: 'خط الطول غير صحيح' });
        }
        const hhmm = /^\d{1,2}:\d{2}$/;
        if (workStart && !hhmm.test(workStart)) {
            return res
                .status(400)
                .json({ success: false, message: 'صيغة وقت الحضور غير صحيحة' });
        }
        if (workEnd && !hhmm.test(workEnd)) {
            return res
                .status(400)
                .json({ success: false, message: 'صيغة وقت الانصراف غير صحيحة' });
        }

        const request = new sql.Request();
        await request
            .input('branchId', sql.SmallInt, branchId)
            .input('lat', sql.Decimal(10, 7), lat)
            .input('lng', sql.Decimal(10, 7), lng)
            .input('radius', sql.Int, Math.max(20, parseInt(radiusMeters, 10) || 150))
            .input('workStart', sql.VarChar(5), workStart || null)
            .input('workEnd', sql.VarChar(5), workEnd || null)
            .input('grace', sql.Int, Math.max(0, parseInt(graceMinutes, 10) || 0))
            .input('offDays', sql.VarChar(20), weeklyOffDays || '')
            .query(`
                UPDATE tbl_Branch
                SET Latitude = @lat, Longitude = @lng,
                    CheckinRadiusMeters = @radius,
                    WorkStart = CAST(@workStart AS time),
                    WorkEnd = CAST(@workEnd AS time),
                    GraceMinutes = @grace, WeeklyOffDays = @offDays
                WHERE IDbranch = @branchId
            `);
        await auditLog('Update', 'tbl_Branch', branchId, null, {
            _editor: (req.body && req.body.byName) || null,
            branchId, latitude: lat, longitude: lng,
            radiusMeters: Math.max(20, parseInt(radiusMeters, 10) || 150),
            workStart: workStart || null, workEnd: workEnd || null,
            graceMinutes: Math.max(0, parseInt(graceMinutes, 10) || 0),
            weeklyOffDays: weeklyOffDays || '',
        });
        res.json({ success: true, message: 'تم حفظ إعدادات الفرع' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

// ───────────────────────────────────────────────────────────────
// 🎉 العطلات الرسمية (الأدمن)
// ───────────────────────────────────────────────────────────────
exports.getHolidays = async (req, res) => {
    try {
        const request = new sql.Request();
        const result = await request.query(`
            SELECT HolidayID,
                   CONVERT(varchar(10), HolidayDate, 23) AS HolidayDate,
                   HolidayName
            FROM tbl_OfficialHoliday
            ORDER BY HolidayDate DESC
        `);
        res.json({ success: true, data: result.recordset });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

exports.addHoliday = async (req, res) => {
    try {
        const { date, name } = req.body || {};
        if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
            return res
                .status(400)
                .json({ success: false, message: 'أدخل تاريخ العطلة أولًا' });
        }
        if (!name || !String(name).trim()) {
            return res
                .status(400)
                .json({ success: false, message: 'أدخل اسم العطلة' });
        }
        const request = new sql.Request();
        await request
            .input('date', sql.Date, date)
            .input('name', sql.NVarChar(100), String(name).trim())
            .query(
                `INSERT INTO tbl_OfficialHoliday (HolidayDate, HolidayName) VALUES (@date, @name)`
            );
        await auditLog('Add', 'tbl_OfficialHoliday', null, null, {
            _editor: (req.body && req.body.byName) || null,
            HolidayDate: date, HolidayName: String(name).trim(),
        });
        res.json({ success: true, message: 'تمت إضافة العطلة' });
    } catch (err) {
        if (err.number === 2627 || err.number === 2601) {
            return res.status(409).json({
                success: false,
                message: 'توجد عطلة مسجلة في هذا التاريخ بالفعل',
            });
        }
        res.status(500).json({ success: false, message: err.message });
    }
};

exports.deleteHoliday = async (req, res) => {
    try {
        const hid = parseInt(req.params.id, 10);
        const snapReq = new sql.Request();
        const snap = await snapReq
            .input('id', sql.Int, hid)
            .query(`
                SELECT CONVERT(varchar(10), HolidayDate, 23) AS HolidayDate, HolidayName
                FROM tbl_OfficialHoliday WHERE HolidayID = @id
            `);
        const request = new sql.Request();
        await request
            .input('id', sql.Int, hid)
            .query(`DELETE FROM tbl_OfficialHoliday WHERE HolidayID = @id`);
        await auditLog('Delete', 'tbl_OfficialHoliday', hid,
            snap.recordset[0] || null,
            { _editor: (req.query && req.query.byName) || null });
        res.json({ success: true, message: 'تم حذف العطلة' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

// ───────────────────────────────────────────────────────────────
// 📍 حالة اليوم لموظف — ما تعرضه شاشة التسجيل عند فتحها
// ───────────────────────────────────────────────────────────────
exports.getStatus = async (req, res) => {
    try {
        const empId = parseInt(req.query.empId, 10);
        const deviceId = req.query.deviceId || null;
        if (!empId) {
            return res
                .status(400)
                .json({ success: false, message: 'رقم الموظف مفقود' });
        }
        const emp = await loadEmployeeWithBranch(empId);
        if (!emp) {
            return res
                .status(404)
                .json({ success: false, message: 'الموظف غير موجود' });
        }

        const now = egyptNow();
        const today = dateStr(now);
        const day = await resolveDayKind(new sql.Request(), emp, now, today);

        const logReq = new sql.Request();
        const logRes = await logReq
            .input('empId', sql.Int, empId)
            .input('today', sql.Date, today)
            .query(`
                SELECT CONVERT(varchar(5), l.CheckInTime, 108) AS CheckInTime,
                       CONVERT(varchar(5), l.CheckOutTime, 108) AS CheckOutTime,
                       l.LateMinutes, l.EarlyLeaveMinutes, l.Method,
                       cb.branchName AS CheckinBranchName
                FROM tbl_AttendanceLog l
                LEFT JOIN tbl_Branch cb ON cb.IDbranch = l.CheckinBranchID
                LEFT JOIN (
                    SELECT lr.EmpID, lt.TypeName
                    FROM tbl_LeaveRequest lr
                    JOIN tbl_LeaveType lt ON lt.LeaveTypeID = lr.LeaveTypeID
                    WHERE lr.Status = 'approved'
                      AND @date BETWEEN lr.StartDate AND lr.EndDate
                ) lv ON lv.EmpID = e.ID
                WHERE l.EmpID = @empId AND l.LogDate = @today
            `);

        res.json({
            success: true,
            data: {
                employee: {
                    id: emp.ID,
                    name: emp.empName,
                    branchId: emp.BranchID,
                    branchName: emp.branchName || 'بدون فرع',
                    canMobileCheckin: !!emp.CanMobileCheckin,
                    exemptFromLocation: !!emp.ExemptFromLocation,
                    exemptFromAttendance: !!emp.ExemptFromAttendance,
                    deviceBound: !!emp.BoundDeviceId,
                    deviceMatches: emp.BoundDeviceId
                        ? emp.BoundDeviceId === deviceId
                        : null,
                },
                branch: {
                    hasLocation: emp.Latitude != null && emp.Longitude != null,
                    radius: emp.CheckinRadiusMeters || 150,
                    workStart: emp.WorkStart,
                    workEnd: emp.WorkEnd,
                    graceMinutes: emp.GraceMinutes || 0,
                },
                dayKind: day.kind,
                dayKindName: day.name,
                today: logRes.recordset[0] || null,
                serverTime: timeStr(now),
            },
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

// ───────────────────────────────────────────────────────────────
// ✅ تسجيل الحضور
// ───────────────────────────────────────────────────────────────
exports.checkIn = async (req, res) => {
    try {
        const { empId, deviceId, lat, lng } = req.body || {};
        const emp = await loadEmployeeWithBranch(parseInt(empId, 10));
        if (!emp) {
            return res
                .status(404)
                .json({ success: false, message: 'الموظف غير موجود' });
        }

        const invalid = validateMobileAttempt(emp, deviceId);
        if (invalid) {
            return res.status(403).json({ success: false, message: invalid });
        }
        // ربط الجهاز عند أول تسجيل ناجح
        if (!emp.BoundDeviceId) {
            const bindReq = new sql.Request();
            await bindReq
                .input('deviceId', sql.VarChar(100), deviceId)
                .input('empId', sql.Int, emp.ID)
                .query(
                    `UPDATE tbl_empolyee SET BoundDeviceId = @deviceId WHERE ID = @empId`
                );
        }
        const loc = await validateLocationAny(emp, lat, lng);
        if (loc.error) {
            return res.status(403).json({ success: false, message: loc.error });
        }
        const eff = effectiveSettings(emp, loc.matched);

        const now = egyptNow();
        const today = dateStr(now);
        const day = await resolveDayKind(new sql.Request(), eff, now, today);

        // هل سجل اليوم من قبل؟
        const existReq = new sql.Request();
        const exist = await existReq
            .input('empId', sql.Int, emp.ID)
            .input('today', sql.Date, today)
            .query(`
                SELECT LogID, CheckInTime FROM tbl_AttendanceLog
                WHERE EmpID = @empId AND LogDate = @today
            `);
        if (exist.recordset.length > 0 && exist.recordset[0].CheckInTime) {
            return res.status(409).json({
                success: false,
                message: 'سجلت حضورك اليوم بالفعل',
            });
        }

        // حساب التأخير بمواعيد الفرع الذي بصم منه:
        // بعد وقت الحضور + السماح يبدأ العدّ من وقت الحضور
        let late = 0;
        const startMin = toMinutes(eff.WorkStart);
        if (startMin !== null) {
            const nowMin = now.getHours() * 60 + now.getMinutes();
            if (nowMin > startMin + (eff.GraceMinutes || 0)) {
                late = nowMin - startMin;
            }
        }

        const insertReq = new sql.Request();
        if (exist.recordset.length > 0) {
            await insertReq
                .input('logId', sql.Int, exist.recordset[0].LogID)
                .input('now', sql.DateTime, now)
                .input('lat', sql.Decimal(10, 7), lat ?? null)
                .input('lng', sql.Decimal(10, 7), lng ?? null)
                .input('late', sql.Int, late)
                .input('dayKind', sql.VarChar(15), day.kind)
                .query(`
                    UPDATE tbl_AttendanceLog
                    SET CheckInTime = @now, CheckInLat = @lat, CheckInLng = @lng,
                        LateMinutes = @late, DayKind = @dayKind, Method = 'mobile'
                    WHERE LogID = @logId
                `);
        } else {
            await insertReq
                .input('empId', sql.Int, emp.ID)
                .input('today', sql.Date, today)
                .input('now', sql.DateTime, now)
                .input('lat', sql.Decimal(10, 7), lat ?? null)
                .input('lng', sql.Decimal(10, 7), lng ?? null)
                .input('late', sql.Int, late)
                .input('dayKind', sql.VarChar(15), day.kind)
                .query(`
                    INSERT INTO tbl_AttendanceLog
                        (EmpID, LogDate, CheckInTime, CheckInLat, CheckInLng,
                         Method, LateMinutes, DayKind)
                    VALUES (@empId, @today, @now, @lat, @lng,
                            'mobile', @late, @dayKind)
                `);
        }

        await recordCheckinBranch(
            emp.ID,
            today,
            loc.matched ? loc.matched.IDbranch : null,
            false
        );
        const fromBranch =
            loc.matched && loc.matched.IDbranch !== emp.BranchID
                ? ` من فرع ${loc.matched.branchName}`
                : '';
        res.json({
            success: true,
            message:
                late > 0
                    ? `تم تسجيل حضورك الساعة ${timeStr(now)}${fromBranch} — متأخر ${late} دقيقة`
                    : `تم تسجيل حضورك الساعة ${timeStr(now)}${fromBranch}`,
            data: {
                checkInTime: timeStr(now),
                lateMinutes: late,
                branchName: loc.matched ? loc.matched.branchName : null,
            },
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

// ───────────────────────────────────────────────────────────────
// 🚪 تسجيل الانصراف
// ───────────────────────────────────────────────────────────────
exports.checkOut = async (req, res) => {
    try {
        const { empId, deviceId, lat, lng } = req.body || {};
        const emp = await loadEmployeeWithBranch(parseInt(empId, 10));
        if (!emp) {
            return res
                .status(404)
                .json({ success: false, message: 'الموظف غير موجود' });
        }
        const invalid = validateMobileAttempt(emp, deviceId);
        if (invalid) {
            return res.status(403).json({ success: false, message: invalid });
        }
        const loc = await validateLocationAny(emp, lat, lng);
        if (loc.error) {
            return res.status(403).json({ success: false, message: loc.error });
        }
        const eff = effectiveSettings(emp, loc.matched);

        const now = egyptNow();
        const today = dateStr(now);

        const existReq = new sql.Request();
        const exist = await existReq
            .input('empId', sql.Int, emp.ID)
            .input('today', sql.Date, today)
            .query(`
                SELECT LogID, CheckInTime, CheckOutTime FROM tbl_AttendanceLog
                WHERE EmpID = @empId AND LogDate = @today
            `);
        const row = exist.recordset[0];
        if (!row || !row.CheckInTime) {
            return res.status(409).json({
                success: false,
                message: 'لم تسجل حضورًا اليوم بعد',
            });
        }
        if (row.CheckOutTime) {
            return res.status(409).json({
                success: false,
                message: 'سجلت انصرافك اليوم بالفعل',
            });
        }

        let early = 0;
        const endMin = toMinutes(eff.WorkEnd);
        if (endMin !== null) {
            const nowMin = now.getHours() * 60 + now.getMinutes();
            if (nowMin < endMin) early = endMin - nowMin;
        }

        const updReq = new sql.Request();
        await updReq
            .input('logId', sql.Int, row.LogID)
            .input('now', sql.DateTime, now)
            .input('lat', sql.Decimal(10, 7), lat ?? null)
            .input('lng', sql.Decimal(10, 7), lng ?? null)
            .input('early', sql.Int, early)
            .query(`
                UPDATE tbl_AttendanceLog
                SET CheckOutTime = @now, CheckOutLat = @lat, CheckOutLng = @lng,
                    EarlyLeaveMinutes = @early
                WHERE LogID = @logId
            `);

        await recordCheckinBranch(
            emp.ID,
            today,
            loc.matched ? loc.matched.IDbranch : null,
            true
        );
        res.json({
            success: true,
            message:
                early > 0
                    ? `تم تسجيل انصرافك الساعة ${timeStr(now)} — انصراف مبكر ${early} دقيقة`
                    : `تم تسجيل انصرافك الساعة ${timeStr(now)}`,
            data: {
                checkOutTime: timeStr(now),
                earlyLeaveMinutes: early,
                branchName: loc.matched ? loc.matched.branchName : null,
            },
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

// ───────────────────────────────────────────────────────────────
// ✍️ تسجيل يدوي من المدير — بسبب إلزامي
// ───────────────────────────────────────────────────────────────
exports.manualEntry = async (req, res) => {
    try {
        const { empId, date, checkIn, checkOut, reason, byName } = req.body || {};
        if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
            return res
                .status(400)
                .json({ success: false, message: 'أدخل تاريخًا صحيحًا' });
        }
        if (!checkIn && !checkOut) {
            return res.status(400).json({
                success: false,
                message: 'أدخل وقت الحضور أو الانصراف على الأقل',
            });
        }
        if (!reason || !String(reason).trim()) {
            return res.status(400).json({
                success: false,
                message: 'سبب التسجيل اليدوي إلزامي',
            });
        }
        const hhmm = /^\d{1,2}:\d{2}$/;
        if (checkIn && !hhmm.test(checkIn)) {
            return res
                .status(400)
                .json({ success: false, message: 'صيغة وقت الحضور غير صحيحة' });
        }
        if (checkOut && !hhmm.test(checkOut)) {
            return res
                .status(400)
                .json({ success: false, message: 'صيغة وقت الانصراف غير صحيحة' });
        }

        const emp = await loadEmployeeWithBranch(parseInt(empId, 10));
        if (!emp) {
            return res
                .status(404)
                .json({ success: false, message: 'الموظف غير موجود' });
        }

        const [y, m, d] = date.split('-').map(Number);
        const dateObj = new Date(y, m - 1, d);
        const day = await resolveDayKind(new sql.Request(), emp, dateObj, date);

        let late = null;
        const startMin = toMinutes(emp.WorkStart);
        if (checkIn && startMin !== null) {
            const inMin = toMinutes(checkIn);
            late = inMin > startMin + (emp.GraceMinutes || 0) ? inMin - startMin : 0;
        }
        let early = null;
        const endMin = toMinutes(emp.WorkEnd);
        if (checkOut && endMin !== null) {
            const outMin = toMinutes(checkOut);
            early = outMin < endMin ? endMin - outMin : 0;
        }

        const inDateTime = checkIn ? `${date} ${checkIn}:00` : null;
        const outDateTime = checkOut ? `${date} ${checkOut}:00` : null;

        const existReq = new sql.Request();
        const exist = await existReq
            .input('empId', sql.Int, emp.ID)
            .input('date', sql.Date, date)
            .query(`
                SELECT LogID FROM tbl_AttendanceLog
                WHERE EmpID = @empId AND LogDate = @date
            `);

        const writeReq = new sql.Request();
        writeReq
            .input('empId', sql.Int, emp.ID)
            .input('date', sql.Date, date)
            .input('inDt', sql.DateTime, inDateTime ? new Date(inDateTime.replace(' ', 'T')) : null)
            .input('outDt', sql.DateTime, outDateTime ? new Date(outDateTime.replace(' ', 'T')) : null)
            .input('byName', sql.NVarChar(100), byName || '')
            .input('reason', sql.NVarChar(255), String(reason).trim())
            .input('late', sql.Int, late)
            .input('early', sql.Int, early)
            .input('dayKind', sql.VarChar(15), day.kind);

        if (exist.recordset.length > 0) {
            writeReq.input('logId', sql.Int, exist.recordset[0].LogID);
            await writeReq.query(`
                UPDATE tbl_AttendanceLog
                SET CheckInTime = COALESCE(@inDt, CheckInTime),
                    CheckOutTime = COALESCE(@outDt, CheckOutTime),
                    Method = 'manual', ManualBy = @byName,
                    ManualReason = @reason,
                    LateMinutes = COALESCE(@late, LateMinutes),
                    EarlyLeaveMinutes = COALESCE(@early, EarlyLeaveMinutes),
                    DayKind = @dayKind
                WHERE LogID = @logId
            `);
        } else {
            await writeReq.query(`
                INSERT INTO tbl_AttendanceLog
                    (EmpID, LogDate, CheckInTime, CheckOutTime, Method,
                     ManualBy, ManualReason, LateMinutes, EarlyLeaveMinutes,
                     DayKind)
                VALUES (@empId, @date, @inDt, @outDt, 'manual',
                        @byName, @reason, @late, @early, @dayKind)
            `);
        }
        await auditLog(
            exist.recordset.length > 0 ? 'Update' : 'Add',
            'tbl_AttendanceLog',
            exist.recordset.length > 0 ? exist.recordset[0].LogID : null,
            null,
            {
                _editor: byName || null,
                EmpID: emp.ID, empName: emp.empName, LogDate: date,
                CheckInTime: checkIn || null, CheckOutTime: checkOut || null,
                ManualReason: String(reason).trim(), Method: 'manual',
            }
        );
        res.json({ success: true, message: 'تم حفظ التسجيل اليدوي' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

// ───────────────────────────────────────────────────────────────
// 📅 عرض يوم كامل لفرع — للمدير
// ───────────────────────────────────────────────────────────────
exports.getDay = async (req, res) => {
    try {
        const branchId = parseInt(req.query.branchId, 10);
        const date = req.query.date;
        if (!branchId || !date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
            return res.status(400).json({
                success: false,
                message: 'أدخل الفرع والتاريخ',
            });
        }

        const branchReq = new sql.Request();
        const branchRes = await branchReq
            .input('branchId', sql.SmallInt, branchId)
            .query(`
                SELECT IDbranch, branchName, WeeklyOffDays,
                       CONVERT(varchar(5), WorkStart, 108) AS WorkStart,
                       CONVERT(varchar(5), WorkEnd, 108) AS WorkEnd
                FROM tbl_Branch WHERE IDbranch = @branchId
            `);
        const branch = branchRes.recordset[0];
        if (!branch) {
            return res
                .status(404)
                .json({ success: false, message: 'الفرع غير موجود' });
        }

        const [y, m, d] = date.split('-').map(Number);
        const day = await resolveDayKind(
            new sql.Request(),
            branch,
            new Date(y, m - 1, d),
            date
        );

        const request = new sql.Request();
        const result = await request
            .input('branchId', sql.SmallInt, branchId)
            .input('date', sql.Date, date)
            .query(`
                SELECT e.ID AS EmpID, e.empName, e.job,
                       e.ExemptFromAttendance,
                       CONVERT(varchar(5), l.CheckInTime, 108) AS CheckInTime,
                       CONVERT(varchar(5), l.CheckOutTime, 108) AS CheckOutTime,
                       l.LateMinutes, l.EarlyLeaveMinutes, l.Method,
                       l.ManualReason, p.PermType AS ApprovedPermission,
                       cb.branchName AS CheckinBranchName,
                       lv.TypeName AS ApprovedLeave
                FROM tbl_empolyee e
                LEFT JOIN tbl_AttendanceLog l
                       ON l.EmpID = e.ID AND l.LogDate = @date
                LEFT JOIN tbl_Branch cb ON cb.IDbranch = l.CheckinBranchID
                LEFT JOIN tbl_PermissionRequest p
                       ON p.EmpID = e.ID AND p.RequestDate = @date
                      AND p.Status = 'approved'
                WHERE e.BranchID = @branchId AND ISNULL(e.empstatus, 1) = 1
                ORDER BY e.empName
            `);

        const rows = result.recordset;
        const summary = {
            total: rows.length,
            present: rows.filter((r) => r.CheckInTime).length,
            checkedOut: rows.filter((r) => r.CheckOutTime).length,
            absent: rows.filter(
                (r) =>
                    !r.CheckInTime && !r.ExemptFromAttendance && !r.ApprovedLeave
            ).length,
            onLeave: rows.filter((r) => r.ApprovedLeave).length,
            exempt: rows.filter((r) => r.ExemptFromAttendance).length,
            late: rows.filter((r) => (r.LateMinutes || 0) > 0).length,
        };

        res.json({
            success: true,
            data: {
                branchName: branch.branchName,
                workStart: branch.WorkStart,
                workEnd: branch.WorkEnd,
                dayKind: day.kind,
                dayKindName: day.name,
                rows,
                summary,
            },
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

// ───────────────────────────────────────────────────────────────
// 🔑 حقوق الحضور لموظف (الأدمن)
// ───────────────────────────────────────────────────────────────
exports.updateRights = async (req, res) => {
    try {
        const empId = parseInt(req.params.id, 10);
        const {
            canMobileCheckin,
            exemptFromLocation,
            exemptFromAttendance,
            resetDevice,
        } = req.body || {};

        const request = new sql.Request();
        await request
            .input('empId', sql.Int, empId)
            .input('can', sql.Bit, canMobileCheckin ? 1 : 0)
            .input('exLoc', sql.Bit, exemptFromLocation ? 1 : 0)
            .input('exAtt', sql.Bit, exemptFromAttendance ? 1 : 0)
            .input('reset', sql.Bit, resetDevice ? 1 : 0)
            .query(`
                UPDATE tbl_empolyee
                SET CanMobileCheckin = @can,
                    ExemptFromLocation = @exLoc,
                    ExemptFromAttendance = @exAtt,
                    BoundDeviceId = CASE WHEN @reset = 1 THEN NULL
                                         ELSE BoundDeviceId END
                WHERE ID = @empId
            `);
        await auditLog('Update', 'tbl_empolyee', empId, null, {
            _editor: (req.body && req.body.byName) || null,
            CanMobileCheckin: !!canMobileCheckin,
            ExemptFromLocation: !!exemptFromLocation,
            ExemptFromAttendance: !!exemptFromAttendance,
            DeviceReset: !!resetDevice,
            _section: 'حقوق الحضور',
        });
        res.json({ success: true, message: 'تم حفظ حقوق الحضور' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

exports.getRights = async (req, res) => {
    try {
        const request = new sql.Request();
        const result = await request
            .input('empId', sql.Int, parseInt(req.params.id, 10))
            .query(`
                SELECT CanMobileCheckin, ExemptFromLocation,
                       ExemptFromAttendance,
                       CASE WHEN BoundDeviceId IS NULL THEN 0 ELSE 1 END AS DeviceBound
                FROM tbl_empolyee WHERE ID = @empId
            `);
        if (result.recordset.length === 0) {
            return res
                .status(404)
                .json({ success: false, message: 'الموظف غير موجود' });
        }
        res.json({ success: true, data: result.recordset[0] });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

// ───────────────────────────────────────────────────────────────
// 🙋 طلبات الأذونات — الموظف يطلب، والمدير يعتمد أو يرفض
//    الأنواع: تأخير صباحي / انصراف مبكر / خروج مؤقت.
//    الإذن المعتمد يُحفظ ليُعفي صاحبه عند ربط المرتبات لاحقًا.
// ───────────────────────────────────────────────────────────────
exports.createPermission = async (req, res) => {
    try {
        const { empId, date, type, fromTime, toTime, minutes, reason } =
            req.body || {};
        if (!PERM_TYPE_LABELS[type]) {
            return res
                .status(400)
                .json({ success: false, message: 'نوع الإذن غير صحيح' });
        }
        if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
            return res
                .status(400)
                .json({ success: false, message: 'أدخل تاريخ الإذن' });
        }
        if (!reason || !String(reason).trim()) {
            return res
                .status(400)
                .json({ success: false, message: 'سبب الإذن إلزامي' });
        }
        const emp = await loadEmployeeWithBranch(parseInt(empId, 10));
        if (!emp) {
            return res
                .status(404)
                .json({ success: false, message: 'الموظف غير موجود' });
        }
        const hhmm = /^\d{1,2}:\d{2}$/;
        const insReq = new sql.Request();
        const ins = await insReq
            .input('empId', sql.Int, emp.ID)
            .input('date', sql.Date, date)
            .input('type', sql.VarChar(20), type)
            .input('from', sql.VarChar(5), fromTime && hhmm.test(fromTime) ? fromTime : null)
            .input('to', sql.VarChar(5), toTime && hhmm.test(toTime) ? toTime : null)
            .input('minutes', sql.Int, minutes ? parseInt(minutes, 10) : null)
            .input('reason', sql.NVarChar(255), String(reason).trim())
            .query(`
                INSERT INTO tbl_PermissionRequest
                    (EmpID, RequestDate, PermType, FromTime, ToTime, Minutes, Reason)
                VALUES (@empId, @date, @type, @from, @to, @minutes, @reason);
                SELECT CAST(SCOPE_IDENTITY() AS int) AS NewID;
            `);
        const newId = ins.recordset[0]?.NewID ?? null;

        await auditLog('Add', 'tbl_PermissionRequest', newId, null, {
            _editor: emp.empName,
            EmpID: emp.ID, RequestDate: date,
            PermType: PERM_TYPE_LABELS[type], Reason: String(reason).trim(),
        });

        const approvers = await approversForBranch(emp.BranchID);
        await notifyUsers(
            approvers,
            'طلب إذن جديد',
            `${emp.empName} طلب إذن ${PERM_TYPE_LABELS[type]} بتاريخ ${date}`,
            'PermissionRequest'
        );

        res.json({ success: true, message: 'تم إرسال طلب الإذن إلى مديرك' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

exports.listMyPermissions = async (req, res) => {
    try {
        const empId = parseInt(req.query.empId, 10);
        if (!empId) {
            return res
                .status(400)
                .json({ success: false, message: 'رقم الموظف مفقود' });
        }
        const request = new sql.Request();
        const result = await request
            .input('empId', sql.Int, empId)
            .query(`
                SELECT TOP 50 RequestID,
                       CONVERT(varchar(10), RequestDate, 23) AS RequestDate,
                       PermType, FromTime, ToTime, Minutes, Reason,
                       Status, DecidedBy,
                       CONVERT(varchar(16), DecidedAt, 120) AS DecidedAt
                FROM tbl_PermissionRequest
                WHERE EmpID = @empId
                ORDER BY RequestID DESC
            `);
        res.json({ success: true, data: result.recordset });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

exports.listPermissions = async (req, res) => {
    try {
        const status = (req.query.status || 'pending').toString();
        // نطاق المشاهد: بلا هوية (نسخة تطبيق قديمة) الكل كما كان،
        // وبالهوية: الأدمن الكل ومدير الفرع فرعه فقط
        let scopeAll = 1;
        let scopeBranch = -1;
        if (req.query.viewerUserId) {
            const scope = await resolveViewerScope(req.query.viewerUserId);
            if (!scope) return res.json({ success: true, data: [] });
            scopeAll = scope.all ? 1 : 0;
            scopeBranch = scope.branchId ?? -1;
        }
        const request = new sql.Request();
        request.input('status', sql.VarChar(10), status);
        request.input('scopeAll', sql.Bit, scopeAll);
        request.input('scopeBranch', sql.SmallInt, scopeBranch);
        const result = await request.query(`
            SELECT TOP 100 p.RequestID,
                   CONVERT(varchar(10), p.RequestDate, 23) AS RequestDate,
                   p.PermType, p.FromTime, p.ToTime, p.Minutes, p.Reason,
                   p.Status, p.DecidedBy,
                   p.EmpID, e.empName, b.branchName
            FROM tbl_PermissionRequest p
            INNER JOIN tbl_empolyee e ON e.ID = p.EmpID
            LEFT JOIN tbl_Branch b ON b.IDbranch = e.BranchID
            WHERE (@status = 'all' OR p.Status = @status)
              AND (@scopeAll = 1 OR e.BranchID = @scopeBranch)
            ORDER BY CASE WHEN p.Status = 'pending' THEN 0 ELSE 1 END,
                     p.RequestID DESC
        `);
        res.json({ success: true, data: result.recordset });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

exports.decidePermission = async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const { status, byName, deciderUserId } = req.body || {};
        if (status !== 'approved' && status !== 'rejected') {
            return res
                .status(400)
                .json({ success: false, message: 'قرار غير صحيح' });
        }
        // الطلب وفرع صاحبه أولًا: للتحقق من النطاق قبل أي قرار
        const lookReq = new sql.Request();
        const look = await lookReq
            .input('id', sql.Int, id)
            .query(`
                SELECT p.EmpID, p.PermType, p.Status,
                       CONVERT(varchar(10), p.RequestDate, 23) AS RequestDate,
                       e.empName, e.BranchID
                FROM tbl_PermissionRequest p
                INNER JOIN tbl_empolyee e ON e.ID = p.EmpID
                WHERE p.RequestID = @id;
            `);
        const info = look.recordset[0];
        if (!info) {
            return res
                .status(404)
                .json({ success: false, message: 'الطلب غير موجود' });
        }
        if (info.Status !== 'pending') {
            return res.status(409).json({
                success: false,
                message: 'تم البت في هذا الطلب من قبل',
            });
        }
        // الاعتماد لمدير فرع الطالب أو الأدمن فقط
        if (deciderUserId) {
            const scope = await resolveViewerScope(deciderUserId);
            if (!scope || (!scope.all && scope.branchId !== info.BranchID)) {
                return res.status(403).json({
                    success: false,
                    message:
                        'هذا الطلب يخص فرعًا آخر — الاعتماد لمدير فرعه أو الأدمن',
                });
            }
        }
        const updReq = new sql.Request();
        const upd = await updReq
            .input('id', sql.Int, id)
            .input('status', sql.VarChar(10), status)
            .input('byName', sql.NVarChar(100), byName || '')
            .query(`
                UPDATE tbl_PermissionRequest
                SET Status = @status, DecidedBy = @byName,
                    DecidedAt = ${EGYPT_TS}
                WHERE RequestID = @id AND Status = 'pending';
            `);
        const updatedCount = (upd.rowsAffected && upd.rowsAffected[0]) || 0;
        if (updatedCount === 0) {
            return res.status(409).json({
                success: false,
                message: 'تم البت في هذا الطلب من قبل',
            });
        }

        await auditLog('Update', 'tbl_PermissionRequest', id, null, {
            _editor: byName || null,
            EmpID: info.EmpID, empName: info.empName,
            PermType: PERM_TYPE_LABELS[info.PermType] || info.PermType,
            RequestDate: info.RequestDate,
            Decision: status === 'approved' ? 'معتمد' : 'مرفوض',
        });

        const empUsers = await userForEmployee(info.EmpID);
        await notifyUsers(
            empUsers,
            status === 'approved' ? 'تم اعتماد إذنك' : 'تم رفض إذنك',
            `إذن ${PERM_TYPE_LABELS[info.PermType] || ''} بتاريخ ${info.RequestDate} — ${status === 'approved' ? 'تم اعتماده' : 'تم رفضه'} بواسطة ${byName || 'الإدارة'}`,
            'PermissionDecision'
        );

        res.json({
            success: true,
            message: status === 'approved' ? 'تم اعتماد الإذن' : 'تم رفض الإذن',
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};
