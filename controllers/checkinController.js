const { sql } = require('../config/db');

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

// التحقق من الموقع داخل نطاق الفرع (إلا المعفيين من الموقع)
const validateLocation = (emp, lat, lng) => {
    if (emp.ExemptFromLocation) return null;
    if (lat == null || lng == null) {
        return 'تعذر تحديد موقعك — فعّل خدمة الموقع وحاول مجددًا';
    }
    if (emp.Latitude == null || emp.Longitude == null) {
        return 'لم تُضبط إحداثيات هذا الفرع بعد — راجع الإدارة';
    }
    const dist = distanceMeters(
        Number(lat),
        Number(lng),
        Number(emp.Latitude),
        Number(emp.Longitude)
    );
    const radius = emp.CheckinRadiusMeters || 150;
    if (dist > radius) {
        return `أنت خارج نطاق الفرع — أنت على بعد ${dist} متر، والنطاق المسموح ${radius} متر`;
    }
    return null;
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
        const request = new sql.Request();
        await request
            .input('id', sql.Int, parseInt(req.params.id, 10))
            .query(`DELETE FROM tbl_OfficialHoliday WHERE HolidayID = @id`);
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
                SELECT CONVERT(varchar(5), CheckInTime, 108) AS CheckInTime,
                       CONVERT(varchar(5), CheckOutTime, 108) AS CheckOutTime,
                       LateMinutes, EarlyLeaveMinutes, Method
                FROM tbl_AttendanceLog
                WHERE EmpID = @empId AND LogDate = @today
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
        const locInvalid = validateLocation(emp, lat, lng);
        if (locInvalid) {
            return res.status(403).json({ success: false, message: locInvalid });
        }

        const now = egyptNow();
        const today = dateStr(now);
        const day = await resolveDayKind(new sql.Request(), emp, now, today);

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

        // حساب التأخير: بعد وقت الحضور + السماح يبدأ العدّ من وقت الحضور
        let late = 0;
        const startMin = toMinutes(emp.WorkStart);
        if (startMin !== null) {
            const nowMin = now.getHours() * 60 + now.getMinutes();
            if (nowMin > startMin + (emp.GraceMinutes || 0)) {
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

        res.json({
            success: true,
            message:
                late > 0
                    ? `تم تسجيل حضورك الساعة ${timeStr(now)} — متأخر ${late} دقيقة`
                    : `تم تسجيل حضورك الساعة ${timeStr(now)}`,
            data: { checkInTime: timeStr(now), lateMinutes: late },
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
        const locInvalid = validateLocation(emp, lat, lng);
        if (locInvalid) {
            return res.status(403).json({ success: false, message: locInvalid });
        }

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
        const endMin = toMinutes(emp.WorkEnd);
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

        res.json({
            success: true,
            message:
                early > 0
                    ? `تم تسجيل انصرافك الساعة ${timeStr(now)} — انصراف مبكر ${early} دقيقة`
                    : `تم تسجيل انصرافك الساعة ${timeStr(now)}`,
            data: { checkOutTime: timeStr(now), earlyLeaveMinutes: early },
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
                       l.ManualReason
                FROM tbl_empolyee e
                LEFT JOIN tbl_AttendanceLog l
                       ON l.EmpID = e.ID AND l.LogDate = @date
                WHERE e.BranchID = @branchId AND ISNULL(e.empstatus, 1) = 1
                ORDER BY e.empName
            `);

        const rows = result.recordset;
        const summary = {
            total: rows.length,
            present: rows.filter((r) => r.CheckInTime).length,
            checkedOut: rows.filter((r) => r.CheckOutTime).length,
            absent: rows.filter(
                (r) => !r.CheckInTime && !r.ExemptFromAttendance
            ).length,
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
