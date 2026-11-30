const { sql } = require('../config/db');

// 1. عرض الموظفين (مع كافة التفاصيل: فرع، إدارة، نوع عمالة)
const getEmployees = async (req, res) => {
    const { search, branchId, activeOnly, jobTitle, workerTypeId } = req.query;

    try {
        const request = new sql.Request();
        
        let query = `
            SELECT 
                e.ID, 
                e.empName, 
                e.mobile1, 
                e.job, 
                e.jobdate, 
                e.nationalID,
                e.empstatus,
                e.BranchID,        
                e.EmpType as workerTypeId,
                b.branchName,
                m.ManagmentName,
                w.workdescription,
                -- حقول إضافية للعرض
                e.mobile2, e.email, e.adress, e.Qualification, e.Experience
            FROM tbl_empolyee e
            LEFT JOIN tbl_Branch b ON e.BranchID = b.IDbranch
            LEFT JOIN tbl_Managment m ON e.empIDmangment = m.managementID
            LEFT JOIN tbl_empworker w ON e.EmpType = w.ID
            WHERE 1=1 
        `;

       if (search) {
            request.input('searchTerm', sql.NVarChar, `%${search}%`);
            query += ' AND e.empName LIKE @searchTerm';
        }

        if (branchId) {
            request.input('branch', sql.Int, branchId);
            query += ' AND e.BranchID = @branch';
        }

        if (activeOnly !== undefined && activeOnly !== 'null') {
            const status = activeOnly === 'true' ? 1 : 0;
            query += ` AND e.empstatus = ${status}`;
        }

        if (jobTitle) {
            request.input('job', sql.NVarChar, jobTitle);
            query += ' AND e.job = @job';
        }

        if (workerTypeId) {
            request.input('wType', sql.Int, workerTypeId);
            query += ' AND e.EmpType = @wType';
        }

        query += ' ORDER BY e.empName ASC';

        const result = await request.query(query);
        res.status(200).json(result.recordset);

    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Error fetching employees', error: err.message });
    }
};

// 2. إضافة موظف جديد (شامل كل الحقول والراتب)
const createEmployee = async (req, res) => {
    const { 
        empName, mobile1, mobile2, email, adress, // انتبه adress بـ d واحدة
        job, jobdate, Qualification, Experience,
        nationalID, branchId, mgmtId, workTypeId,
        notes, empstatus, baseSalary,
        userAdd // اسم المستخدم اللي ضاف
    } = req.body;

    const transaction = new sql.Transaction();

    try {
        await transaction.begin();

        // أ) إضافة الموظف
        const reqEmp = new sql.Request(transaction);
        reqEmp.input('name', sql.NVarChar, empName);
        reqEmp.input('mob1', sql.VarChar, mobile1);
        reqEmp.input('mob2', sql.VarChar, mobile2);
        reqEmp.input('mail', sql.VarChar, email);
        reqEmp.input('addr', sql.VarChar, adress);
        
        reqEmp.input('job', sql.VarChar, job);
        reqEmp.input('jDate', sql.DateTime, jobdate);
        reqEmp.input('qual', sql.VarChar, Qualification);
        reqEmp.input('exp', sql.VarChar, Experience);
        
        reqEmp.input('nid', sql.Decimal(14,0), nationalID);
        reqEmp.input('brID', sql.SmallInt, branchId);
        reqEmp.input('mgID', sql.SmallInt, mgmtId);
        reqEmp.input('wkID', sql.SmallInt, workTypeId);
        
        reqEmp.input('note', sql.VarChar, notes);
        reqEmp.input('stat', sql.Bit, empstatus ?? 1); 
        reqEmp.input('user', sql.VarChar, userAdd);

        const resultEmp = await reqEmp.query(`
            INSERT INTO tbl_empolyee 
            (empName, mobile1, mobile2, email, adress, 
             job, jobdate, Qualification, Experience,
             nationalID, BranchID, empIDmangment, EmpType, 
             notes, empstatus, userAdd, Addtime)
            OUTPUT inserted.ID
            VALUES 
            (@name, @mob1, @mob2, @mail, @addr, 
             @job, @jDate, @qual, @exp,
             @nid, @brID, @mgID, @wkID, 
             @note, @stat, @user, GETDATE())
        `);

        const newEmpID = resultEmp.recordset[0].ID;

        // ب) إضافة الراتب الأساسي (لو مبعوت)
        if (baseSalary) {
            const reqSal = new sql.Request(transaction);
            reqSal.input('empID', sql.Int, newEmpID);
            reqSal.input('salary', sql.Decimal(18, 2), baseSalary); 

            await reqSal.query(`
                INSERT INTO tbl_baseSalaryEmpolyee (ID_emp, BaseSalary, increseDate)
                VALUES (@empID, @salary, GETDATE())
            `);
        }

        await transaction.commit();

        // 📋 سجل المراجعة: تسجيل الإضافة (خطؤه لا يُفشل الحفظ أبدًا)
        try {
            const auditReq = new sql.Request();
            auditReq.input('rec', sql.Int, newEmpID);
            auditReq.input('new', sql.NVarChar, JSON.stringify({
                _editor: userAdd || null,
                empName, mobile1, email, job, BranchID: branchId,
            }));
            await auditReq.query(`
                INSERT INTO tbl_AuditLog (UserID, ActionType, TableName, RecordID, OldValues, NewValues, Timestamp)
                VALUES (NULL, 'Add', 'tbl_empolyee', @rec, NULL, @new,
                        GETUTCDATE() AT TIME ZONE 'UTC' AT TIME ZONE 'Egypt Standard Time')
            `);
        } catch (e) { console.error('audit log failed (employee add):', e.message); }

        res.status(201).json({ message: 'تم إضافة الموظف وراتبه بنجاح 👔' });

    } catch (err) {
        await transaction.rollback();
        console.error("Error creating employee:", err);
        res.status(500).json({ message: 'فشل الحفظ', error: err.message });
    }
};

// 3. تعديل بيانات موظف (بدون راتب)
const updateEmployee = async (req, res) => {
    const { id } = req.params;
    const { 
        empName, mobile1, mobile2, email, adress,
        job, jobdate, Qualification, Experience,
        nationalID, branchId, mgmtId, workTypeId,
        notes, empstatus, userEdit
    } = req.body;

    try {
        const request = new sql.Request();
        request.input('id', sql.Int, id);
        
        request.input('name', sql.NVarChar, empName);
        request.input('mob1', sql.VarChar, mobile1);
        request.input('mob2', sql.VarChar, mobile2);
        request.input('mail', sql.VarChar, email);
        request.input('addr', sql.VarChar, adress);
        
        request.input('job', sql.VarChar, job);
        request.input('jDate', sql.DateTime, jobdate);
        request.input('qual', sql.VarChar, Qualification);
        request.input('exp', sql.VarChar, Experience);
        
        request.input('nid', sql.Decimal(14,0), nationalID);
        request.input('brID', sql.SmallInt, branchId);
        request.input('mgID', sql.SmallInt, mgmtId);
        request.input('wkID', sql.SmallInt, workTypeId);
        
        request.input('note', sql.VarChar, notes);
        request.input('stat', sql.Bit, empstatus);
        request.input('user', sql.VarChar, userEdit);

        // 📋 سجل المراجعة: لقطة القيم الحالية قبل التعديل
        let oldSnapshot = null;
        try {
            const snapReq = new sql.Request();
            snapReq.input('id', sql.Int, id);
            const snap = await snapReq.query(`
                SELECT empName, mobile1, mobile2, email, job, BranchID, empstatus, notes
                FROM tbl_empolyee WHERE ID = @id
            `);
            if (snap.recordset.length > 0) oldSnapshot = snap.recordset[0];
        } catch (e) { /* تجاهل: التعديل أهم من اللقطة */ }

        await request.query(`
            UPDATE tbl_empolyee
            SET 
                empName = @name,
                mobile1 = @mob1,
                mobile2 = @mob2,
                email = @mail,
                adress = @addr,
                job = @job,
                jobdate = @jDate,
                Qualification = @qual,
                Experience = @exp,
                nationalID = @nid,
                BranchID = @brID,
                empIDmangment = @mgID,
                EmpType = @wkID,
                notes = @note,
                empstatus = @stat,
                useredit = @user,
                editTime = GETDATE()
            WHERE ID = @id
        `);

        // 📋 سجل المراجعة: تسجيل التعديل (خطؤه لا يُفشل التعديل أبدًا)
        try {
            const auditReq = new sql.Request();
            auditReq.input('rec', sql.Int, parseInt(id, 10));
            auditReq.input('old', sql.NVarChar, oldSnapshot ? JSON.stringify(oldSnapshot) : null);
            auditReq.input('new', sql.NVarChar, JSON.stringify({
                _editor: userEdit || null,
                empName, mobile1, mobile2, email, job,
                BranchID: branchId, empstatus, notes,
            }));
            await auditReq.query(`
                INSERT INTO tbl_AuditLog (UserID, ActionType, TableName, RecordID, OldValues, NewValues, Timestamp)
                VALUES (NULL, 'Update', 'tbl_empolyee', @rec, @old, @new,
                        GETUTCDATE() AT TIME ZONE 'UTC' AT TIME ZONE 'Egypt Standard Time')
            `);
        } catch (e) { console.error('audit log failed (employee update):', e.message); }

        res.status(200).json({ message: 'تم تعديل البيانات بنجاح ✅' });

    } catch (err) {
        console.error("Error updating employee:", err);
        res.status(500).json({ message: 'فشل التعديل', error: err.message });
    }
};

// 4. جلب تاريخ رواتب موظف
const getEmployeeSalaryHistory = async (req, res) => {
    const { id } = req.params; 
    try {
        const request = new sql.Request();
        request.input('id', sql.Int, id);
        const result = await request.query(`
            SELECT BaseSalary, increseDate 
            FROM tbl_baseSalaryEmpolyee 
            WHERE ID_emp = @id 
            ORDER BY increseDate DESC
        `);
        res.status(200).json(result.recordset);
    } catch (err) {
        res.status(500).json({ message: 'Error fetching salary history', error: err.message });
    }
};

// 5. جلب الوظائف (للفلتر)
const getEmployeeJobs = async (req, res) => {
    try {
        const result = await sql.query('SELECT DISTINCT job FROM tbl_empolyee WHERE job IS NOT NULL AND job <> \'\'');
        res.status(200).json(result.recordset);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

// 6. جلب موظف واحد (للتعديل)
const getEmployeeById = async (req, res) => {
    const { id } = req.params;
    try {
        const result = await sql.query(`SELECT * FROM tbl_empolyee WHERE ID = ${id}`);
        if (result.recordset.length > 0) {
            res.status(200).json(result.recordset[0]);
        } else {
            res.status(404).json({ message: 'Not Found' });
        }
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

// جلب الموظفين المرتبطين بـ Users فقط
const getEmployeesWithUsers = async (req, res) => {
  try {
    const request = new sql.Request();

    const result = await request.query(`
      SELECT e.ID, e.empName
      FROM tbl_empolyee AS e
      INNER JOIN tbl_users AS u ON u.EmpID = e.ID
      -- لو عندك عمود empstatus وتستخدمه كحالة موظف، ممكن تضيف الشرط ده:
      -- WHERE e.empstatus = 1
    `);

    res.status(200).json(result.recordset);
  } catch (err) {
    console.error('getEmployeesWithUsers error:', err);
    res.status(500).json({ error: err.message });
  }
};

// ✅ إضافة زيادة راتب لموظف
const addEmployeeSalary = async (req, res) => {
    const { id } = req.params;
    const { baseSalary, increseDate } = req.body;

    try {
        if (!baseSalary || baseSalary <= 0) {
            return res.status(400).json({ message: 'يجب إدخال مبلغ صحيح' });
        }

        const request = new sql.Request();
        request.input('empId', sql.Int, parseInt(id));
        request.input('salary', sql.Decimal(18, 2), baseSalary);
        request.input('date', sql.DateTime, increseDate || new Date());

        await request.query(`
            INSERT INTO tbl_baseSalaryEmpolyee (ID_emp, BaseSalary, increseDate)
            VALUES (@empId, @salary, @date)
        `);

        res.status(201).json({ 
            success: true,
            message: 'تم إضافة الراتب بنجاح ✅' 
        });

    } catch (err) {
        console.error('Error adding salary:', err);
        res.status(500).json({ message: 'فشل إضافة الراتب', error: err.message });
    }
};
// ✅ حذف سجل راتب
const deleteEmployeeSalary = async (req, res) => {
    const { id, salaryId } = req.params;

    try {
        const request = new sql.Request();
        request.input('salaryId', sql.Int, parseInt(salaryId));
        request.input('empId', sql.Int, parseInt(id));

        const result = await request.query(`
            DELETE FROM tbl_baseSalaryEmpolyee 
            WHERE ID = @salaryId AND ID_emp = @empId
        `);

        if (result.rowsAffected[0] === 0) {
            return res.status(404).json({ message: 'السجل غير موجود' });
        }

        res.status(200).json({ 
            success: true,
            message: 'تم حذف السجل بنجاح ✅' 
        });

    } catch (err) {
        console.error('Error deleting salary:', err);
        res.status(500).json({ message: 'فشل الحذف', error: err.message });
    }
};

// ═══════════════════════════════════════════════════════════════
// 📊 ملخص الموظفين النشطين (الاسم + الفرع + الوظيفة + آخر أساسي)
//    + إحصائيات الفروع (عدد الموظفين + إجمالي الأساسيات)
// ═══════════════════════════════════════════════════════════════
const getActiveEmployeesSummary = async (req, res) => {
    try {
        const request = new sql.Request();

        // 1️⃣ جلب الموظفين النشطين مع آخر أساسي
        const employeesResult = await request.query(`
            SELECT 
                e.ID,
                e.empName,
                e.job,
                e.mobile1,
                e.BranchID,
                b.branchName,
                w.workdescription,
                e.Addtime AS addTime,
                ISNULL((
                    SELECT TOP 1 s.BaseSalary
                    FROM tbl_baseSalaryEmpolyee s
                    WHERE s.ID_emp = e.ID
                    ORDER BY s.increseDate DESC, s.ID DESC
                ), 0) AS LastBaseSalary,
                (
                    SELECT TOP 1 s.increseDate
                    FROM tbl_baseSalaryEmpolyee s
                    WHERE s.ID_emp = e.ID
                    ORDER BY s.increseDate DESC, s.ID DESC
                ) AS LastSalaryDate
            FROM tbl_empolyee e
            LEFT JOIN tbl_Branch b ON e.BranchID = b.IDbranch
            LEFT JOIN tbl_empworker w ON e.EmpType = w.ID
            WHERE e.empstatus = 1
            ORDER BY b.branchName ASC, e.empName ASC
        `);

        // 2️⃣ إحصائيات الفروع (عدد + إجمالي الأساسيات)
        // ملاحظة: بنستخدم subquery في الـ FROM عشان نحسب آخر أساسي لكل موظف
        // الأول، وبعدين نجمع عليه (لأن SUM حول subquery ممنوع في SQL Server)
        const statsResult = await request.query(`
            SELECT 
                ISNULL(branchName, 'بدون فرع') AS branchName,
                BranchID,
                COUNT(*) AS employeeCount,
                SUM(LastBaseSalary) AS totalBaseSalary
            FROM (
                SELECT 
                    e.ID,
                    e.BranchID,
                    b.branchName,
                    ISNULL((
                        SELECT TOP 1 s.BaseSalary
                        FROM tbl_baseSalaryEmpolyee s
                        WHERE s.ID_emp = e.ID
                        ORDER BY s.increseDate DESC, s.ID DESC
                    ), 0) AS LastBaseSalary
                FROM tbl_empolyee e
                LEFT JOIN tbl_Branch b ON e.BranchID = b.IDbranch
                WHERE e.empstatus = 1
            ) AS empSalaries
            GROUP BY branchName, BranchID
            ORDER BY branchName ASC
        `);

        res.status(200).json({
            success: true,
            data: employeesResult.recordset,
            stats: statsResult.recordset,
            totalEmployees: employeesResult.recordset.length,
            totalBaseSalary: statsResult.recordset.reduce(
                (sum, s) => sum + (Number(s.totalBaseSalary) || 0), 0
            )
        });

    } catch (err) {
        console.error('getActiveEmployeesSummary error:', err);
        res.status(500).json({ message: 'Error fetching employees summary', error: err.message });
    }
};

module.exports = {
    getEmployees,
    getEmployeeJobs,
    createEmployee,
    updateEmployee,
    getEmployeeSalaryHistory,
    addEmployeeSalary,
    deleteEmployeeSalary,
    getEmployeesWithUsers,
    getEmployeeById,
    getActiveEmployeesSummary
};