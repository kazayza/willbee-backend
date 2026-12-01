const { sql } = require('../config/db');

// 1. عرض سجل المراقبة (Audit Log) - للمدير فقط
//    يمكن التصفية اختياريًا: ?table=tbl_Child&recordId=42 لسجل جهة بعينها
const getAuditLogs = async (req, res) => {
    try {
        const { table, recordId, action, source } = req.query || {};
        // المصدر: السجل الحي افتراضيًا، أو الأرشيف إن وُجد جدوله
        let srcTable = 'tbl_AuditLog';
        if (source === 'archive') {
            const chk = await sql.query(
                `SELECT OBJECT_ID('dbo.tbl_AuditLogArchive', 'U') AS oid`);
            if (!chk.recordset[0] || chk.recordset[0].oid == null) {
                return res.status(200).json([]);
            }
            srcTable = 'tbl_AuditLogArchive';
        }
        const request = new sql.Request();
        let where = '';
        if (table) {
            request.input('tbl', sql.NVarChar, String(table));
            where += ' AND TableName = @tbl';
        }
        if (action) {
            request.input('act', sql.NVarChar, String(action));
            where += ' AND ActionType = @act';
        }
        const rec = parseInt(recordId, 10);
        if (rec > 0) {
            request.input('rec', sql.Int, rec);
            where += ' AND RecordID = @rec';
        }
        const result = await request.query(`
            SELECT TOP 200 * FROM ${srcTable}
            WHERE 1 = 1 ${where}
            ORDER BY Timestamp DESC
        `);
        res.status(200).json(result.recordset);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

// 2. تسجيل حركة يدوية (Log Action) - بنناديها من الفرونت
const logAction = async (req, res) => {
    const { userId, action, table, recordId, details } = req.body;

    try {
        const request = new sql.Request();
        request.input('uid', sql.Int, userId);
        request.input('act', sql.NVarChar, action); // Create, Update, Delete
        request.input('tbl', sql.NVarChar, table);
        request.input('rec', sql.Int, recordId);
        request.input('det', sql.NVarChar, details); // New Values

        await request.query(`
            INSERT INTO tbl_AuditLog (UserID, ActionType, TableName, RecordID, NewValues, Timestamp)
            VALUES (@uid, @act, @tbl, @rec, @det, GETDATE())
        `);
        res.status(201).json({ message: 'Logged' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

// 3. جلب أسماء الشاشات (Forms) - عشان شاشة الصلاحيات
const getFormNames = async (req, res) => {
    try {
        const result = await sql.query('SELECT * FROM tbl_FormName ORDER BY seq ASC');
        res.status(200).json(result.recordset);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

// 4. جلب الإدارات مع عدد الموظفين النشطين 🆕
const getManagementsWithCount = async (req, res) => {
    try {
        const result = await sql.query(`
            SELECT 
                M.managementID,
                M.ManagmentName,
                COUNT(E.ID) AS ActiveEmployeesCount
            FROM tbl_Managment M
            LEFT JOIN tbl_empolyee E 
                ON E.empIDmangment = M.managementID 
                AND E.empstatus = 1
            GROUP BY M.managementID, M.ManagmentName
            ORDER BY M.ManagmentName ASC
        `);
        res.status(200).json({
            success: true,
            data: result.recordset
        });
    } catch (err) {
        console.error('getManagementsWithCount error:', err);
        res.status(500).json({ error: err.message });
    }
};

// 5. إرسال إشعار حسب الصلاحية (Role) 🆕
const sendNotificationByRole = async (req, res) => {
    const { role, title, message } = req.body;

    if (!role || !title || !message) {
        return res.status(400).json({ success: false, message: 'role و title و message مطلوبين' });
    }

    try {
        const request = new sql.Request();
        request.input('role', sql.VarChar, role);

        // جلب المستخدمين اللي ليهم الصلاحية دي وعندهم fcm_token
        const usersResult = await request.query(`
            SELECT UserId, fcm_token, FullName
            FROM tbl_users 
            WHERE Role = @role
              AND IsActive = 1
              AND fcm_token IS NOT NULL 
              AND fcm_token != ''
        `);

        if (usersResult.recordset.length === 0) {
            return res.status(404).json({
                success: false,
                message: `لا يوجد مستخدمين بصلاحية "${role}" أو لا يملكون FCM Token`
            });
        }

        // حفظ الإشعار لكل مستخدم + إرسال push
        const admin = require('firebase-admin');
        const tokens = [];
        const EGYPT_TIME = "GETUTCDATE() AT TIME ZONE 'UTC' AT TIME ZONE 'Egypt Standard Time'";

        for (const user of usersResult.recordset) {
            const insReq = new sql.Request();
            insReq.input('uid', sql.Int, user.UserId);
            insReq.input('title', sql.NVarChar, title);
            insReq.input('msg', sql.NVarChar, message);
            insReq.input('type', sql.NVarChar, 'AdminBroadcast');
            insReq.input('role', sql.VarChar, role);

            await insReq.query(`
                INSERT INTO tbl_Notifications 
                (UserID, Title, Message, NotificationType, IsRead, CreatedAt, IsDeleted)
                VALUES (@uid, @title, @msg, @type, 0, ${EGYPT_TIME}, 0)
            `);

            if (user.fcm_token) tokens.push(user.fcm_token);
        }

        // إرسال push
        if (tokens.length > 0) {
            const fcmMessage = {
                notification: { title: title, body: message },
                tokens: tokens,
            };
            const response = await admin.messaging().sendEachForMulticast(fcmMessage);
            
            res.status(200).json({
                success: true,
                message: `تم الإرسال بنجاح`,
                successCount: response.successCount,
                failureCount: response.failureCount
            });
        } else {
            res.status(200).json({
                success: true,
                message: 'تم حفظ الإشعارات لكن لا يوجد FCM Tokens'
            });
        }

    } catch (err) {
        console.error('sendNotificationByRole error:', err);
        res.status(500).json({ success: false, message: 'خطأ في الإرسال', error: err.message });
    }
};

// 6. جلب كل المستخدمين (لشاشة إرسال الإشعارات) 🆕
const getAllUsersForNotification = async (req, res) => {
    try {
        const result = await sql.query(`
            SELECT UserId, UserName, FullName, Role, fcm_token
            FROM tbl_users
            WHERE IsActive = 1
            ORDER BY FullName ASC
        `);
        res.status(200).json({
            success: true,
            data: result.recordset
        });
    } catch (err) {
        console.error('getAllUsersForNotification error:', err);
        res.status(500).json({ error: err.message });
    }
};

// ═══════════════════════════════════════════════════════════════
// 📊 إحصائيات سجل المراجعة: الحي والأرشيف (للأدمن)
// ═══════════════════════════════════════════════════════════════
const getAuditStats = async (req, res) => {
    try {
        const live = await sql.query(`
            SELECT COUNT(*) AS cnt, MIN(Timestamp) AS oldest FROM tbl_AuditLog
        `);
        let archiveCount = 0;
        let archiveOldest = null;
        const chk = await sql.query(
            `SELECT OBJECT_ID('dbo.tbl_AuditLogArchive', 'U') AS oid`);
        if (chk.recordset[0] && chk.recordset[0].oid != null) {
            const arc = await sql.query(`
                SELECT COUNT(*) AS cnt, MIN(Timestamp) AS oldest FROM tbl_AuditLogArchive
            `);
            archiveCount = arc.recordset[0].cnt || 0;
            archiveOldest = arc.recordset[0].oldest || null;
        }
        res.status(200).json({
            liveCount: live.recordset[0].cnt || 0,
            liveOldest: live.recordset[0].oldest || null,
            archiveCount,
            archiveOldest
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

// ═══════════════════════════════════════════════════════════════
// 🗄️ أرشفة سجل المراجعة (للأدمن): نقل ما هو أقدم من مدة الاحتفاظ
// إلى tbl_AuditLogArchive داخل معاملة واحدة — نقل ثم حذف ذرّيًا،
// وتُسجَّل عملية الأرشفة نفسها في السجل.
// ═══════════════════════════════════════════════════════════════
const archiveAuditLogs = async (req, res) => {
    try {
        let keepMonths = parseInt(req.body?.keepMonths, 10);
        if (!Number.isFinite(keepMonths) || keepMonths < 1 || keepMonths > 120) {
            keepMonths = 12;
        }
        const editor = (req.body?.editor || 'غير معروف').toString().slice(0, 100);

        // إنشاء جدول الأرشيف عند أول استخدام بنفس بنية السجل + وقت الأرشفة
        await sql.query(`
            IF OBJECT_ID('dbo.tbl_AuditLogArchive', 'U') IS NULL
            BEGIN
                SELECT TOP 0 * INTO dbo.tbl_AuditLogArchive FROM dbo.tbl_AuditLog;
                ALTER TABLE dbo.tbl_AuditLogArchive
                    ADD ArchivedAt datetime NOT NULL DEFAULT (getdate());
            END
        `);

        const transaction = new sql.Transaction();
        await transaction.begin();
        try {
            const request = new sql.Request(transaction);
            request.input('keep', sql.Int, keepMonths);
            await request.query(`SET IDENTITY_INSERT dbo.tbl_AuditLogArchive ON`);
            const movedRes = await request.query(`
                DECLARE @cutoff datetime = DATEADD(MONTH, -@keep, GETDATE());
                INSERT INTO dbo.tbl_AuditLogArchive
                    (LogID, UserID, ActionType, TableName, RecordID,
                     OldValues, NewValues, IPAddress, UserAgent, Timestamp, ArchivedAt)
                SELECT LogID, UserID, ActionType, TableName, RecordID,
                       OldValues, NewValues, IPAddress, UserAgent, Timestamp, GETDATE()
                FROM dbo.tbl_AuditLog
                WHERE Timestamp < @cutoff;
                SELECT @@ROWCOUNT AS moved;
            `);
            const moved = movedRes.recordset[0]?.moved || 0;
            await request.query(`
                DECLARE @cutoff2 datetime = DATEADD(MONTH, -@keep, GETDATE());
                DELETE FROM dbo.tbl_AuditLog WHERE Timestamp < @cutoff2;
            `);
            await request.query(`SET IDENTITY_INSERT dbo.tbl_AuditLogArchive OFF`);
            await transaction.commit();

            // تسجيل عملية الأرشفة نفسها في السجل الحي
            try {
                const logReq = new sql.Request();
                logReq.input('nv', sql.NVarChar(sql.MAX),
                    JSON.stringify({ _editor: editor, keepMonths, moved }));
                await logReq.query(`
                    INSERT INTO tbl_AuditLog (UserID, ActionType, TableName, RecordID, NewValues, Timestamp)
                    VALUES (NULL, 'Archive', 'tbl_AuditLog', NULL, @nv,
                            SYSDATETIMEOFFSET() AT TIME ZONE 'Egypt Standard Time')
                `);
            } catch (_) { /* التسجيل إضافي — لا يُفشل الأرشفة */ }

            return res.status(200).json({ success: true, moved, keepMonths });
        } catch (txErr) {
            try { await transaction.rollback(); } catch (_) {}
            throw txErr;
        }
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

module.exports = { getAuditLogs, getAuditStats, archiveAuditLogs, logAction, getFormNames, getManagementsWithCount, sendNotificationByRole, getAllUsersForNotification };