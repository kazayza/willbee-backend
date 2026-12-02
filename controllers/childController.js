const { sql } = require('../config/db');

// 1. دالة لجلب كل الأطفال (موجودة من قبل)
// 1. جلب كل الأطفال (مع Addtime و Status)
// 1. جلب كل الأطفال (مع فلترة السنة المالية)
//1. تعديل لاضافة الفصول
const getAllChildren = async (req, res) => {
    const { sessionId } = req.query; 

    try {
        let query = '';
        
        if (sessionId) {
            // الحالة الأولى: لو فيه فلتر بالسنة المالية
            // بنجيب الأطفال المشتركين في السنة دي + بيانات فصلهم الحالي + اسم الفرع
            query = `
                SELECT DISTINCT
                    c.ID_Child, 
                    c.FullNameArabic, 
                    c.NationalID,
                    -- بنحسب العمر أوتوماتيك بدقة
                    FLOOR(DATEDIFF(DAY, c.birthDate, GETDATE()) / 365.25) AS CalculatedAge,
                    c.Branch,       -- رقم الفرع (للكود)
                    b.branchName,   -- اسم الفرع (للعرض)
                    c.Status,
                    c.Addtime,
                    c.FatherMobile1,
                    c.MotherMobile1,
                    v.ClassName,    -- اسم الفصل (A, B, C...)
                    v.Class_ID      -- رقم الفصل (المميز)
                FROM tbl_Child c
                INNER JOIN tbl_FinanceChild f ON c.ID_Child = f.Child_Id
                LEFT JOIN tbl_Branch b ON c.Branch = b.IDbranch
                LEFT JOIN vw_ChildrenCurrentClass v ON c.ID_Child = v.ID_Child
                WHERE f.SessionID = ${sessionId}
                ORDER BY c.ID_Child DESC
            `;
        } else {
            // الحالة الثانية: لو مفيش فلتر (كل الأطفال)
            query = `
                SELECT 
                    c.ID_Child, 
                    c.FullNameArabic, 
                    c.NationalID,
                    -- بنحسب العمر أوتوماتيك بدقة
                    FLOOR(DATEDIFF(DAY, c.birthDate, GETDATE()) / 365.25) AS CalculatedAge,
                    c.Branch,       -- رقم الفرع
                    b.branchName,   -- اسم الفرع
                    c.Status,
                    c.Addtime,
                    c.FatherMobile1,
                    c.MotherMobile1,
                    v.ClassName,    -- اسم الفصل
                    v.Class_ID      -- رقم الفصل
                FROM tbl_Child c
                LEFT JOIN tbl_Branch b ON c.Branch = b.IDbranch
                LEFT JOIN vw_ChildrenCurrentClass v ON c.ID_Child = v.ID_Child
                ORDER BY c.ID_Child DESC
            `;
        }

        const result = await sql.query(query);
        res.status(200).json(result.recordset);

    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Error fetching children', error: err.message });
    }
};

// ═══════════════════════════════════════════════════════════════
// 🚨 جلب الأطفال المحتاجين مراجعة بيانات (ناقصين أو بيانات خاطئة)
// ═══════════════════════════════════════════════════════════════
const getChildrenNeedingReview = async (req, res) => {
    try {
        const query = `
            SELECT 
                c.ID_Child,
                c.FullNameArabic,
                c.NationalID,
                c.birthDate,
                c.Age,
                c.Branch,
                b.branchName,
                c.Status,
                c.Addtime,
                v.ClassName,
                -- 🚩 أنواع المشاكل (1 = فيه مشكلة)
                CASE WHEN c.Age IS NULL OR c.Age <= 0 THEN 1 ELSE 0 END AS MissingAge,
                CASE WHEN c.Age > 100 THEN 1 ELSE 0 END AS InvalidAge,
                CASE WHEN c.NationalID IS NULL OR c.NationalID = 0 THEN 1 ELSE 0 END AS MissingNationalID,
                CASE WHEN c.birthDate IS NULL THEN 1 ELSE 0 END AS MissingBirthDate,
                CASE WHEN v.Class_ID IS NULL THEN 1 ELSE 0 END AS MissingClass
            FROM tbl_Child c
            LEFT JOIN tbl_Branch b ON c.Branch = b.IDbranch
            LEFT JOIN vw_ChildrenCurrentClass v ON c.ID_Child = v.ID_Child
            WHERE (c.Age IS NULL OR c.Age <= 0 OR c.Age > 100)
               OR (c.NationalID IS NULL OR c.NationalID = 0)
               OR c.birthDate IS NULL
               OR v.Class_ID IS NULL
            ORDER BY 
                (CASE WHEN c.birthDate IS NULL THEN 1 ELSE 0 END) DESC,
                (CASE WHEN c.Age IS NULL OR c.Age <= 0 OR c.Age > 100 THEN 1 ELSE 0 END) DESC,
                c.ID_Child DESC
        `;

        const result = await sql.query(query);

        // تجهيز عدد المشاكل لكل طفل + ملخص سريع
        const enriched = result.recordset.map(row => {
            const issues = [];
            if (row.MissingAge) issues.push('العمر غير مسجل');
            if (row.InvalidAge) issues.push('العمر غير صحيح');
            if (row.MissingNationalID) issues.push('بدون رقم قومي');
            if (row.MissingBirthDate) issues.push('بدون تاريخ ميلاد');
            if (row.MissingClass) issues.push('بدون فصل');
            return {
                ...row,
                issueCount: issues.length,
                issues: issues
            };
        });

        res.status(200).json({
            success: true,
            total: enriched.length,
            data: enriched
        });

    } catch (err) {
        console.error('getChildrenNeedingReview error:', err);
        res.status(500).json({ message: 'Error fetching children needing review', error: err.message });
    }
};

// 2. دالة جديدة: جلب طفل واحد بالـ ID
const getChildById = async (req, res) => {
    const id = req.params.id; // بناخد الرقم من الرابط

    try {
        // بنجهز طلب جديد آمن (عشان نمنع الاختراق بـ SQL Injection)
        const request = new sql.Request();
        request.input('id', sql.Int, id); // بنعرفه إن ده رقم

        const result = await request.query(`
    SELECT 
        c.*,
        b.branchName,
        v.ClassName,
        v.Class_ID
    FROM tbl_Child c
    LEFT JOIN tbl_Branch b ON c.Branch = b.IDbranch
    LEFT JOIN vw_ChildrenCurrentClass v ON c.ID_Child = v.ID_Child
    WHERE c.ID_Child = @id
`);

        if (result.recordset.length > 0) {
            res.status(200).json(result.recordset[0]); // رجع أول نتيجة
        } else {
            res.status(404).json({ message: 'Child not found' }); // لو مفيش طفل بالرقم ده
        }
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server Error', error: err.message });
    }
};

// 3. دالة إضافة طفل جديد
// 3. إضافة طفل جديد (تحديث شامل)
// 3. إضافة طفل جديد (مع حساب العمر + منع تكرار الرقم القومي)
const createNewChild = async (req, res) => {
    const { 
        FullNameArabic, FullNameEnglish, NationalID, birthDate, Age, Branch,
        FatherName, FatherMobile1, MotherName, MotherMobile1, ResidenceAddress,
        EmergencyName1, EmergencyNumber1, Notes, Allergies,
        DidFullTime, DoSports, WearDiapers, userAdd
    } = req.body;

    try {
        const request = new sql.Request();
        
        // ============================================
        // 1️⃣ التحقق من الرقم القومي (لو موجود)
        // ============================================
        const hasNationalID = NationalID && String(NationalID).trim() !== '';
        if (hasNationalID) {
            request.input('checkNid', sql.Decimal(14, 0), NationalID);
            
            const checkResult = await request.query(`
                SELECT ID_Child, FullNameArabic 
                FROM tbl_Child 
                WHERE NationalID = @checkNid
            `);

            if (checkResult.recordset.length > 0) {
                return res.status(409).json({ 
                    message: 'عفواً، هذا الرقم القومي مسجل مسبقاً لطفل آخر ⚠️',
                    existingChild: checkResult.recordset[0].FullNameArabic
                });
            }
        }

        // ============================================
        // 2️⃣ حساب العمر: نستخدم العمر المُدخل يدوياً لو موجود،
        //    ولو مش موجود نحسبه من تاريخ الميلاد، ولو مفيش يبقى 0
        // ============================================
        let finalAge = 0;
        const manualAge = parseInt(Age, 10);
        if (!isNaN(manualAge) && manualAge > 0) {
            finalAge = manualAge;
        } else if (birthDate) {
            const birthDateObj = new Date(birthDate);
            const today = new Date();
            let calculatedAge = today.getFullYear() - birthDateObj.getFullYear();
            const m = today.getMonth() - birthDateObj.getMonth();
            if (m < 0 || (m === 0 && today.getDate() < birthDateObj.getDate())) {
                calculatedAge--;
            }
            finalAge = calculatedAge < 0 ? 0 : calculatedAge;
        }

        // ============================================
        // 3️⃣ عملية الحفظ (Insert)
        // ============================================
        
        // تعريف باقي المتغيرات
        request.input('nameAr', sql.NVarChar, FullNameArabic);
        request.input('nameEn', sql.NVarChar, FullNameEnglish);
        request.input('nid', sql.Decimal(14, 0), hasNationalID ? NationalID : null);
        request.input('bdate', sql.DateTime, birthDate || null);
        request.input('age', sql.SmallInt, finalAge);
        request.input('branch', sql.SmallInt, Branch);
        request.input('status', sql.Bit, 1); 
        
        request.input('fName', sql.VarChar, FatherName);
        request.input('fMob', sql.VarChar, FatherMobile1);
        request.input('mName', sql.VarChar, MotherName);
        request.input('mMob', sql.VarChar, MotherMobile1);
        request.input('addr', sql.VarChar, ResidenceAddress);
        
        request.input('eName', sql.VarChar, EmergencyName1);
        request.input('eMob', sql.VarChar, EmergencyNumber1);
        request.input('notes', sql.VarChar, Notes);
        request.input('allergies', sql.VarChar, Allergies);
        
        request.input('fullTime', sql.Bit, DidFullTime);
        request.input('sports', sql.Bit, DoSports);
        request.input('diapers', sql.Bit, WearDiapers);
        request.input('user', sql.VarChar, userAdd);

        const insertResult = await request.query(`
            INSERT INTO tbl_Child 
            (FullNameArabic, FullNameEnglish, NationalID, birthDate, Age, Branch, Status,
             FatherName, FatherMobile1, MotherName, MotherMobile1, ResidenceAddress,
             EmergencyName1, EmergencyNumber1, Notes, Allergies,
             DidFullTime, DoSports, WearDiapers, userAdd, Addtime)
            VALUES 
            (@nameAr, @nameEn, @nid, @bdate, @age, @branch, @status,
             @fName, @fMob, @mName, @mMob, @addr,
             @eName, @eMob, @notes, @allergies,
             @fullTime, @sports, @diapers, @user, SYSDATETIMEOFFSET() AT TIME ZONE 'Egypt Standard Time');
            SELECT CAST(SCOPE_IDENTITY() AS int) AS NewID;
        `);

        // 📋 سجل المراجعة: تسجيل الإضافة (خطؤه لا يُفشل الحفظ أبدًا)
        try {
            const auditReq = new sql.Request();
            auditReq.input('rec', sql.Int, insertResult.recordset[0]?.NewID ?? null);
            auditReq.input('new', sql.NVarChar, JSON.stringify({
                _editor: userAdd || null,
                FullNameArabic, Branch, FatherName, FatherMobile1,
                MotherName, MotherMobile1, ResidenceAddress, Notes, Allergies,
            }));
            await auditReq.query(`
                INSERT INTO tbl_AuditLog (UserID, ActionType, TableName, RecordID, OldValues, NewValues, Timestamp)
                VALUES (NULL, 'Add', 'tbl_Child', @rec, NULL, @new,
                        GETUTCDATE() AT TIME ZONE 'UTC' AT TIME ZONE 'Egypt Standard Time')
            `);
        } catch (e) { console.error('audit log failed (child add):', e.message); }

        res.status(201).json({ message: 'تم حفظ ملف الطفل الجديد بنجاح ✅' });

    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'فشل الحفظ', error: err.message });
    }
};

// 4. دالة تعديل بيانات طفل (PUT)
// 4. تعديل بيانات طفل (تحديث شامل)
const updateChild = async (req, res) => {
    const { id } = req.params;
    const { 
        FullNameArabic, FullNameEnglish, NationalID, birthDate, Age, Branch,
        FatherName, FatherMobile1, MotherName, MotherMobile1, ResidenceAddress,
        EmergencyName1, EmergencyNumber1, Notes, Allergies,
        DidFullTime, DoSports, WearDiapers, userEdit // اسم المستخدم اللي عدل
    } = req.body;

    try {
        const request = new sql.Request();
        request.input('id', sql.Int, id);
        
        request.input('nameAr', sql.NVarChar, FullNameArabic);
        request.input('nameEn', sql.NVarChar, FullNameEnglish);
        request.input('nid', sql.Decimal(14, 0), (NationalID && String(NationalID).trim() !== '') ? NationalID : null);
        request.input('bdate', sql.DateTime, birthDate || null);
        request.input('branch', sql.SmallInt, Branch);
        
        request.input('fName', sql.VarChar, FatherName);
        request.input('fMob', sql.VarChar, FatherMobile1);
        request.input('mName', sql.VarChar, MotherName);
        request.input('mMob', sql.VarChar, MotherMobile1);
        request.input('addr', sql.VarChar, ResidenceAddress);
        
        request.input('eName', sql.VarChar, EmergencyName1);
        request.input('eMob', sql.VarChar, EmergencyNumber1);
        request.input('notes', sql.VarChar, Notes);
        request.input('allergies', sql.VarChar, Allergies);
        
        request.input('fullTime', sql.Bit, DidFullTime);
        request.input('sports', sql.Bit, DoSports);
        request.input('diapers', sql.Bit, WearDiapers);
        request.input('user', sql.VarChar, userEdit);

        // 🎂 العمر: نستخدم المُدخل يدوياً، ولو مش موجود نحسبه من التاريخ
        const manualAge = parseInt(Age, 10);
        let finalAge = 0;
        if (!isNaN(manualAge) && manualAge > 0) {
            finalAge = manualAge;
        } else if (birthDate) {
            const bd = new Date(birthDate);
            const today = new Date();
            let calc = today.getFullYear() - bd.getFullYear();
            const m = today.getMonth() - bd.getMonth();
            if (m < 0 || (m === 0 && today.getDate() < bd.getDate())) calc--;
            finalAge = calc < 0 ? 0 : calc;
        }
        request.input('age', sql.SmallInt, finalAge);

        // 📋 سجل المراجعة: لقطة القيم الحالية قبل التعديل
        let oldSnapshot = null;
        try {
            const snapReq = new sql.Request();
            snapReq.input('id', sql.Int, id);
            const snap = await snapReq.query(`
                SELECT FullNameArabic, Branch, FatherName, FatherMobile1,
                       MotherName, MotherMobile1, ResidenceAddress, Notes, Allergies
                FROM tbl_Child WHERE ID_Child = @id
            `);
            if (snap.recordset.length > 0) oldSnapshot = snap.recordset[0];
        } catch (e) { /* تجاهل: التعديل أهم من اللقطة */ }

        await request.query(`
            UPDATE tbl_Child
            SET 
                FullNameArabic = @nameAr,
                FullNameEnglish = @nameEn,
                NationalID = @nid,
                birthDate = @bdate,
                Age = @age,
                Branch = @branch,
                FatherName = @fName,
                FatherMobile1 = @fMob,
                MotherName = @mName,
                MotherMobile1 = @mMob,
                ResidenceAddress = @addr,
                EmergencyName1 = @eName,
                EmergencyNumber1 = @eMob,
                Notes = @notes,
                Allergies = @allergies,
                DidFullTime = @fullTime,
                DoSports = @sports,
                WearDiapers = @diapers,
                useredit = @user,
                editTime = SYSDATETIMEOFFSET() AT TIME ZONE 'Egypt Standard Time'
            WHERE ID_Child = @id
        `);

        // 📋 سجل المراجعة: تسجيل التعديل (خطؤه لا يُفشل التعديل أبدًا)
        try {
            const auditReq = new sql.Request();
            auditReq.input('rec', sql.Int, parseInt(id, 10));
            auditReq.input('old', sql.NVarChar, oldSnapshot ? JSON.stringify(oldSnapshot) : null);
            auditReq.input('new', sql.NVarChar, JSON.stringify({
                _editor: userEdit || null,
                FullNameArabic, Branch, FatherName, FatherMobile1,
                MotherName, MotherMobile1, ResidenceAddress, Notes, Allergies,
            }));
            await auditReq.query(`
                INSERT INTO tbl_AuditLog (UserID, ActionType, TableName, RecordID, OldValues, NewValues, Timestamp)
                VALUES (NULL, 'Update', 'tbl_Child', @rec, @old, @new,
                        GETUTCDATE() AT TIME ZONE 'UTC' AT TIME ZONE 'Egypt Standard Time')
            `);
        } catch (e) { console.error('audit log failed (child update):', e.message); }

        res.status(200).json({ message: 'تم تعديل بيانات الطفل بنجاح ✅' });

    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'فشل التعديل', error: err.message });
    }
};

// 5. دالة حذف طفل (DELETE)
const deleteChild = async (req, res) => {
    const { id } = req.params;
    const editorName = (req.body && req.body.userEdit) || null;

    try {
        const snapReq = new sql.Request();
        snapReq.input('id', sql.Int, id);
        const snap = await snapReq.query(
            'SELECT FullNameArabic, Branch, FatherMobile1, MotherMobile1 FROM tbl_Child WHERE ID_Child = @id'
        );

        const request = new sql.Request();
        request.input('id', sql.Int, id);

        const result = await request.query('DELETE FROM tbl_Child WHERE ID_Child = @id');

        if (result.rowsAffected[0] > 0) {
            // 📋 سجل المراجعة: تسجيل الحذف (خطؤه لا يُفشل الحذف أبدًا)
            try {
                const auditReq = new sql.Request();
                auditReq.input('rec', sql.Int, parseInt(id, 10));
                auditReq.input('old', sql.NVarChar, snap.recordset[0] ? JSON.stringify(snap.recordset[0]) : null);
                auditReq.input('new', sql.NVarChar, JSON.stringify({ _editor: editorName }));
                await auditReq.query(`
                    INSERT INTO tbl_AuditLog (UserID, ActionType, TableName, RecordID, OldValues, NewValues, Timestamp)
                    VALUES (NULL, 'Delete', 'tbl_Child', @rec, @old, @new,
                            GETUTCDATE() AT TIME ZONE 'UTC' AT TIME ZONE 'Egypt Standard Time')
                `);
            } catch (e) { console.error('audit log failed (child delete):', e.message); }

            res.status(200).json({ message: 'تم حذف الطفل بنجاح 🗑️' });
        } else {
            res.status(404).json({ message: 'الطفل غير موجود' });
        }

    } catch (err) {
        // ملاحظة: الحذف ممكن يفشل لو الطفل ليه مدفوعات مسجلة (Foreign Key)
        res.status(500).json({ message: 'لا يمكن حذف الطفل لارتباطه ببيانات أخرى', error: err.message });
    }
};
// ✅ جلب أعياد ميلاد اليوم
const getTodayBirthdays = async (req, res) => {
    try {
        const request = new sql.Request();

        const result = await request.query(`
            SELECT 
                c.ID_Child,
                c.FullNameArabic AS childName,
                c.birthDate,
                FLOOR(DATEDIFF(DAY, c.birthDate, GETDATE()) / 365.25) AS age,
                b.branchName,
                v.ClassName
            FROM tbl_Child c
            LEFT JOIN tbl_Branch b ON c.Branch = b.IDbranch
            LEFT JOIN vw_ChildrenCurrentClass v ON c.ID_Child = v.ID_Child
            WHERE 
                c.Status = 1
                AND DAY(c.birthDate) = DAY(GETDATE())
                AND MONTH(c.birthDate) = MONTH(GETDATE())
            ORDER BY c.FullNameArabic ASC
        `);

        res.status(200).json(result.recordset);

    } catch (err) {
        console.error('getTodayBirthdays error:', err);
        res.status(500).json({ 
            message: 'Error fetching birthdays', 
            error: err.message 
        });
    }
};
// ✅ جلب أعياد ميلاد الأسبوع القادم
const getUpcomingBirthdays = async (req, res) => {
    try {
        const request = new sql.Request();

        const result = await request.query(`
            SELECT 
                c.ID_Child,
                c.FullNameArabic AS childName,
                c.birthDate,
                FLOOR(DATEDIFF(DAY, c.birthDate, GETDATE()) / 365.25) AS age,
                c.FatherMobile1,
                c.MotherMobile1,
                b.branchName,
                v.ClassName,
                CASE 
                    WHEN MONTH(c.birthDate) = MONTH(GETDATE()) 
                         AND DAY(c.birthDate) = DAY(GETDATE())
                    THEN 0
                    WHEN MONTH(c.birthDate) > MONTH(GETDATE()) 
                         OR (MONTH(c.birthDate) = MONTH(GETDATE()) AND DAY(c.birthDate) > DAY(GETDATE()))
                    THEN DATEDIFF(DAY, GETDATE(), 
                         DATEFROMPARTS(YEAR(GETDATE()), MONTH(c.birthDate), DAY(c.birthDate)))
                    ELSE DATEDIFF(DAY, GETDATE(), 
                         DATEFROMPARTS(YEAR(GETDATE()) + 1, MONTH(c.birthDate), DAY(c.birthDate)))
                END AS daysUntilBirthday
            FROM tbl_Child c
            LEFT JOIN tbl_Branch b ON c.Branch = b.IDbranch
            LEFT JOIN vw_ChildrenCurrentClass v ON c.ID_Child = v.ID_Child
            WHERE 
                c.Status = 1
                AND (
                    (MONTH(c.birthDate) = MONTH(GETDATE()) AND DAY(c.birthDate) >= DAY(GETDATE()))
                    OR
                    (MONTH(c.birthDate) = MONTH(DATEADD(DAY, 7, GETDATE())) 
                     AND DAY(c.birthDate) <= DAY(DATEADD(DAY, 7, GETDATE())))
                )
            ORDER BY 
                CASE 
                    WHEN MONTH(c.birthDate) > MONTH(GETDATE()) 
                         OR (MONTH(c.birthDate) = MONTH(GETDATE()) AND DAY(c.birthDate) >= DAY(GETDATE()))
                    THEN DATEDIFF(DAY, GETDATE(), 
                         DATEFROMPARTS(YEAR(GETDATE()), MONTH(c.birthDate), DAY(c.birthDate)))
                    ELSE DATEDIFF(DAY, GETDATE(), 
                         DATEFROMPARTS(YEAR(GETDATE()) + 1, MONTH(c.birthDate), DAY(c.birthDate)))
                END ASC
        `);

        res.status(200).json(result.recordset);

    } catch (err) {
        console.error('getUpcomingBirthdays error:', err);
        res.status(500).json({ message: 'Error fetching upcoming birthdays', error: err.message });
    }
};
// ✅ إرسال إشعارات أعياد الميلاد (للـ Cron Job)
const sendBirthdayReminders = async (req, res) => {
    const { createAndPushToAll } = require('./notificationController');

    try {
        const request = new sql.Request();

        // جلب أعياد ميلاد اليوم
        const result = await request.query(`
            SELECT 
                c.ID_Child,
                c.FullNameArabic AS childName,
                c.birthDate,
                c.FatherMobile1,
                c.MotherMobile1,
                FLOOR(DATEDIFF(DAY, c.birthDate, GETDATE()) / 365.25) AS age,
                b.branchName
            FROM tbl_Child c
            LEFT JOIN tbl_Branch b ON c.Branch = b.IDbranch
            WHERE 
                c.Status = 1
                AND DAY(c.birthDate) = DAY(GETDATE())
                AND MONTH(c.birthDate) = MONTH(GETDATE())
        `);

        if (result.recordset.length === 0) {
            return res.status(200).json({
                success: true,
                message: 'لا توجد أعياد ميلاد اليوم',
                sent: 0
            });
        }

        // تجهيز أسماء الأطفال
        const names = result.recordset.map(c => c.childName).join('، ');
        const count = result.recordset.length;

        const title = '🎂 أعياد ميلاد اليوم';
        const message = count === 1
            ? `عيد ميلاد ${names} - أصبح عمره ${result.recordset[0].age} سنة 🎉`
            : `${count} أطفال عيد ميلادهم اليوم: ${names} 🎉`;

        // إرسال إشعار لكل المستخدمين
        await createAndPushToAll(title, message, 'Birthday');

        return res.status(200).json({
            success: true,
            message: `تم إرسال إشعار أعياد الميلاد`,
            count: count,
            children: result.recordset.map(c => ({
                name: c.childName,
                age: c.age,
                branch: c.branchName,
                fatherPhone: c.FatherMobile1,
                motherPhone: c.MotherMobile1,
            }))
        });

    } catch (err) {
        console.error('sendBirthdayReminders error:', err);
        res.status(500).json({
            success: false,
            message: 'خطأ في إرسال إشعارات أعياد الميلاد',
            error: err.message
        });
    }
};

// ═══════════════════════════════════════════════════════════════
// 👥 الأطفال المكررون: تجميع بالرقم القومي أو بنص الاسم المُطبَّع
// (تجاهل الهمزات والتشكيل والتاء المربوطة والألف المقصورة)
// ═══════════════════════════════════════════════════════════════
const normalizeArabicName = (s) => (s || '')
    .replace(/[ً-ٰٟـ]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

const getDuplicateChildren = async (req, res) => {
    try {
        const result = await sql.query(`
            SELECT c.ID_Child, c.FullNameArabic, c.NationalID,
                   c.Branch, b.branchName, c.userAdd, c.Addtime, c.Status
            FROM tbl_Child c
            LEFT JOIN tbl_Branch b ON c.Branch = b.IDbranch
            ORDER BY c.FullNameArabic, c.ID_Child
        `);
        const rows = result.recordset;
        const byId = new Map();
        const byName = new Map();
        const push = (map, key, row) => {
            if (!map.has(key)) map.set(key, []);
            map.get(key).push(row);
        };
        // التجميع داخل الفرع الواحد فقط: وجود الطفل نفسه في فرعين
        // ليس تكرارًا بل انتقال بين الفروع، فلا يُعرض هنا.
        for (const r of rows) {
            const branchKey = r.Branch != null ? String(r.Branch) : 'none';
            const nid = r.NationalID != null
                ? String(r.NationalID).replace(/\.0+$/, '').replace(/\D/g, '')
                : '';
            if (nid && nid !== '0') push(byId, branchKey + '|' + nid, r);
            const nn = normalizeArabicName(r.FullNameArabic);
            if (nn) push(byName, branchKey + '|' + nn, r);
        }
        const groups = [];
        for (const [key, children] of byId) {
            if (children.length > 1) {
                groups.push({ type: 'nationalId', key: key.split('|')[1], children });
            }
        }
        for (const [, children] of byName) {
            if (children.length > 1) {
                groups.push({ type: 'name', key: children[0].FullNameArabic, children });
            }
        }
        groups.sort((a, b) =>
            a.type !== b.type
                ? (a.type === 'nationalId' ? -1 : 1)
                : b.children.length - a.children.length);
        res.status(200).json({ success: true, totalGroups: groups.length, groups });
    } catch (err) {
        console.error('getDuplicateChildren error:', err);
        res.status(500).json({ message: 'Error fetching duplicate children', error: err.message });
    }
};

// ═══════════ تحويل طفل إلى فرع آخر ═══════════
// عملية واحدة ذرية: إغلاق كل تسجيلات الفصول المفتوحة (كل الأنشطة) +
// تغيير فرع الطفل + تسكين اختياري في فصل بالفرع الجديد (نشاط دراسة)
// + سطر في سجل المراجعة. المستندات المالية لا تُمس: كل مستند يحمل فرعه.
const transferChildBranch = async (req, res) => {
    const { id } = req.params;
    const { newBranchId, newClassId, userName } = req.body || {};
    if (!newBranchId) {
        return res.status(400).json({ success: false, message: 'يجب اختيار الفرع الجديد' });
    }
    const transaction = new sql.Transaction();
    try {
        await transaction.begin();
        const request = new sql.Request(transaction);
        request.input('childId', sql.Int, parseInt(id, 10));
        request.input('newBranch', sql.SmallInt, newBranchId);
        request.input('user', sql.VarChar, userName || 'system');

        const childRes = await request.query(
            'SELECT ID_Child, FullNameArabic, Branch FROM tbl_Child WHERE ID_Child = @childId');
        const child = childRes.recordset[0];
        if (!child) {
            await transaction.rollback();
            return res.status(404).json({ success: false, message: 'الطفل غير موجود' });
        }
        if (child.Branch === newBranchId) {
            await transaction.rollback();
            return res.status(400).json({ success: false, message: 'الطفل مسجل في هذا الفرع بالفعل' });
        }

        // الفصل الجديد (اختياري): يجب أن يتبع الفرع الجديد وأن توجد به أماكن لنشاط الدراسة
        if (newClassId) {
            request.input('classId', sql.Int, newClassId);
            const cls = await request.query(
                'SELECT Class_ID, BranchID FROM tbl_Classroom WHERE Class_ID = @classId');
            if (!cls.recordset[0]) {
                await transaction.rollback();
                return res.status(400).json({ success: false, message: 'الفصل المختار غير موجود' });
            }
            if (cls.recordset[0].BranchID !== newBranchId) {
                await transaction.rollback();
                return res.status(400).json({ success: false, message: 'الفصل المختار لا يتبع الفرع الجديد' });
            }
            const cap = await request.query(`
                SELECT (C.Capacity - (SELECT COUNT(*) FROM tbl_ChildClassHistory
                        WHERE Class_ID = @classId AND LeaveDate IS NULL AND ActivityKind = N'دراسة')) AS Remaining
                FROM tbl_Classroom C WHERE C.Class_ID = @classId`);
            if (!cap.recordset[0] || cap.recordset[0].Remaining <= 0) {
                await transaction.rollback();
                return res.status(400).json({ success: false, message: 'هذا الفصل ممتلئ بالكامل' });
            }
        }

        // ١) إغلاق كل التسجيلات المفتوحة في الفرع القديم
        const closed = await request.query(`
            UPDATE tbl_ChildClassHistory
            SET LeaveDate = SYSDATETIMEOFFSET() AT TIME ZONE 'Egypt Standard Time',
                useredit = @user,
                editTime = SYSDATETIMEOFFSET() AT TIME ZONE 'Egypt Standard Time'
            WHERE Child_ID = @childId AND LeaveDate IS NULL`);
        const closedCount = closed.rowsAffected && closed.rowsAffected[0] ? closed.rowsAffected[0] : 0;

        // ٢) تغيير فرع الطفل
        await request.query(`
            UPDATE tbl_Child
            SET Branch = @newBranch, useredit = @user,
                editTime = SYSDATETIMEOFFSET() AT TIME ZONE 'Egypt Standard Time'
            WHERE ID_Child = @childId`);

        // ٣) التسكين في الفصل الجديد (نشاط دراسة)
        if (newClassId) {
            await request.query(`
                INSERT INTO tbl_ChildClassHistory (Child_ID, Class_ID, JoinDate, Notes, ActivityKind, userAdd, Addtime)
                VALUES (@childId, @classId, SYSDATETIMEOFFSET() AT TIME ZONE 'Egypt Standard Time',
                        N'تحويل بين الفروع', N'دراسة', @user, SYSDATETIMEOFFSET() AT TIME ZONE 'Egypt Standard Time')`);
        }

        await transaction.commit();

        // سجل المراجعة (خطؤه لا يُفشل التحويل أبدًا)
        try {
            const auditReq = new sql.Request();
            auditReq.input('rec', sql.Int, parseInt(id, 10));
            auditReq.input('old', sql.NVarChar, JSON.stringify({ Branch: child.Branch }));
            auditReq.input('new', sql.NVarChar, JSON.stringify({
                _editor: userName || null, _transfer: true,
                FromBranch: child.Branch, ToBranch: newBranchId,
                NewClassID: newClassId || null, ClosedEnrollments: closedCount,
            }));
            await auditReq.query(`
                INSERT INTO tbl_AuditLog (UserID, ActionType, TableName, RecordID, OldValues, NewValues, Timestamp)
                VALUES (NULL, 'Update', 'tbl_Child', @rec, @old, @new,
                        GETUTCDATE() AT TIME ZONE 'UTC' AT TIME ZONE 'Egypt Standard Time')`);
        } catch (e) { console.error('audit log failed (child transfer):', e.message); }

        res.status(200).json({
            success: true,
            message: 'تم تحويل الطفل إلى الفرع الجديد بنجاح',
            closedCount,
        });
    } catch (err) {
        try { await transaction.rollback(); } catch (_) {}
        console.error('transferChildBranch Error:', err);
        res.status(500).json({ success: false, message: 'فشل تحويل الطفل', error: err.message });
    }
};

// ═══════════════════════════════════════════════════════════════
// 🔍 فحص التكرار لحظيًا أثناء الإضافة/التعديل (يُستدعى عند مغادرة الحقل)
// يطابق بالرقم القومي أو الاسم العربي (مُطبّعًا) أو الاسم الإنجليزي
// ═══════════════════════════════════════════════════════════════
const checkDuplicateChild = async (req, res) => {
    try {
        const { nationalId, nameAr, nameEn, excludeId } = req.query;
        const exId = parseInt(excludeId, 10) || 0;
        const cleanNid = nationalId
            ? String(nationalId).replace(/\.0+$/, '').replace(/\D/g, '')
            : '';
        const normAr = nameAr ? normalizeArabicName(nameAr) : '';
        const normEn = nameEn
            ? String(nameEn).replace(/\s+/g, ' ').trim().toLowerCase()
            : '';
        if (!cleanNid && !normAr && !normEn) {
            return res.status(200).json({ success: true, matches: [] });
        }
        const result = await sql.query(`
            SELECT c.ID_Child, c.FullNameArabic, c.FullNameEnglish, c.NationalID,
                   c.Branch, b.branchName, c.Status
            FROM tbl_Child c
            LEFT JOIN tbl_Branch b ON c.Branch = b.IDbranch
            ORDER BY c.ID_Child DESC
        `);
        const matches = [];
        for (const r of result.recordset) {
            if (r.ID_Child === exId) continue;
            const reasons = [];
            const rNid = r.NationalID != null
                ? String(r.NationalID).replace(/\.0+$/, '').replace(/\D/g, '')
                : '';
            if (cleanNid && cleanNid !== '0' && rNid && cleanNid === rNid) {
                reasons.push('nationalId');
            }
            if (normAr && normalizeArabicName(r.FullNameArabic) === normAr) {
                reasons.push('nameAr');
            }
            if (normEn && r.FullNameEnglish &&
                String(r.FullNameEnglish).replace(/\s+/g, ' ').trim().toLowerCase() === normEn) {
                reasons.push('nameEn');
            }
            if (reasons.length) {
                matches.push({
                    id: r.ID_Child,
                    fullNameArabic: r.FullNameArabic,
                    fullNameEnglish: r.FullNameEnglish,
                    branch: r.Branch,
                    branchName: r.branchName,
                    status: r.Status,
                    reasons
                });
            }
            if (matches.length >= 5) break;
        }
        res.status(200).json({ success: true, matches });
    } catch (err) {
        console.error('checkDuplicateChild error:', err);
        res.status(500).json({ message: 'Error checking duplicate', error: err.message });
    }
};

module.exports = {
    getAllChildren,
    getChildById,
    createNewChild,
    updateChild,
    deleteChild,
    getChildrenNeedingReview,
    getDuplicateChildren,
    checkDuplicateChild,
    transferChildBranch,
    getTodayBirthdays,
    getUpcomingBirthdays,
    sendBirthdayReminders
};