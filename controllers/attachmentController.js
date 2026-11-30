const { sql } = require('../config/db');
const crypto = require('crypto');
const {
    S3Client,
    PutObjectCommand,
    GetObjectCommand,
    DeleteObjectCommand,
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

// ═══════════════════════════════════════════════════════════════
// 📎 المرفقات الموحدة — صور ومستندات الأطفال والموظفين
//    الملفات تعيش في Cloudflare R2، وقاعدة البيانات تحفظ مرجعها فقط.
//    الرفع والعرض بروابط موقّعة قصيرة العمر — المخزن خاص تمامًا.
// ═══════════════════════════════════════════════════════════════

const OWNER_TYPES = ['child', 'employee'];
const CATEGORIES = [
    'photo',
    'birth_certificate',
    'national_id',
    'contract',
    'qualification',
    'medical',
    'other',
];
const CONTENT_TYPE_EXT = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'application/pdf': '.pdf',
};
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 MB

let _s3 = null;
const storageReady = () =>
    !!process.env.R2_ACCOUNT_ID &&
    !!process.env.R2_ACCESS_KEY_ID &&
    !!process.env.R2_SECRET_ACCESS_KEY &&
    !!process.env.R2_BUCKET;

const getS3 = () => {
    if (!_s3) {
        _s3 = new S3Client({
            region: 'auto',
            endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
            credentials: {
                accessKeyId: process.env.R2_ACCESS_KEY_ID,
                secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
            },
        });
    }
    return _s3;
};

const bucket = () => process.env.R2_BUCKET;

const storageNotReady = (res) =>
    res.status(500).json({
        success: false,
        message: 'خدمة تخزين الملفات غير مهيأة على الخادم بعد',
    });

// 1) رابط رفع موقّع — التطبيق يرفع الملف مباشرة إلى R2 بهذا الرابط
const presignUpload = async (req, res) => {
    try {
        if (!storageReady()) return storageNotReady(res);

        const { ownerType, ownerId, category, contentType } = req.body || {};
        if (!OWNER_TYPES.includes(ownerType)) {
            return res.status(400).json({ success: false, message: 'نوع الجهة غير صحيح' });
        }
        const oid = parseInt(ownerId, 10);
        if (!oid || oid <= 0) {
            return res.status(400).json({ success: false, message: 'رقم الجهة غير صحيح' });
        }
        if (!CATEGORIES.includes(category)) {
            return res.status(400).json({ success: false, message: 'تصنيف المرفق غير صحيح' });
        }
        const ext = CONTENT_TYPE_EXT[contentType];
        if (!ext) {
            return res.status(400).json({
                success: false,
                message: 'نوع الملف غير مدعوم — المسموح صور أو PDF فقط',
            });
        }

        const objectKey =
            `${ownerType}s/${oid}/${category}/` +
            `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`;

        const uploadUrl = await getSignedUrl(
            getS3(),
            new PutObjectCommand({
                Bucket: bucket(),
                Key: objectKey,
                ContentType: contentType,
            }),
            { expiresIn: 600 }
        );

        res.status(200).json({ success: true, data: { uploadUrl, objectKey } });
    } catch (err) {
        console.error('presignUpload error:', err);
        res.status(500).json({ success: false, message: 'خطأ في تجهيز رابط الرفع', error: err.message });
    }
};

// 2) حفظ مرجع المرفق بعد اكتمال الرفع
const saveAttachment = async (req, res) => {
    try {
        const {
            ownerType, ownerId, category, objectKey,
            fileName, contentType, fileSize, uploadedBy,
        } = req.body || {};

        if (!OWNER_TYPES.includes(ownerType) || !CATEGORIES.includes(category) || !objectKey) {
            return res.status(400).json({ success: false, message: 'بيانات المرفق غير مكتملة' });
        }
        const oid = parseInt(ownerId, 10);
        if (!oid || oid <= 0) {
            return res.status(400).json({ success: false, message: 'رقم الجهة غير صحيح' });
        }
        const size = parseInt(fileSize, 10) || 0;
        if (size > MAX_FILE_SIZE) {
            return res.status(400).json({ success: false, message: 'حجم الملف يتجاوز 10 ميجابايت' });
        }
        // الحماية: المرجع يجب أن يبدأ بمسار الجهة نفسها
        if (!String(objectKey).startsWith(`${ownerType}s/${oid}/`)) {
            return res.status(400).json({ success: false, message: 'مرجع الملف لا يطابق الجهة' });
        }

        // الصورة الشخصية واحدة فقط: حذف القديمة (ملفًا ومرجعًا) قبل حفظ الجديدة
        if (category === 'photo' && storageReady()) {
            const oldReq = new sql.Request();
            oldReq.input('ot', sql.VarChar, ownerType);
            oldReq.input('oid', sql.Int, oid);
            const old = await oldReq.query(`
                SELECT AttachmentID, ObjectKey FROM tbl_Attachment
                WHERE OwnerType = @ot AND OwnerID = @oid AND Category = 'photo'
            `);
            for (const row of old.recordset) {
                try {
                    await getS3().send(new DeleteObjectCommand({ Bucket: bucket(), Key: row.ObjectKey }));
                } catch (e) { /* تجاهل: المرجع سيُحذف على أي حال */ }
            }
            if (old.recordset.length > 0) {
                const delReq = new sql.Request();
                delReq.input('ot', sql.VarChar, ownerType);
                delReq.input('oid', sql.Int, oid);
                await delReq.query(`
                    DELETE FROM tbl_Attachment
                    WHERE OwnerType = @ot AND OwnerID = @oid AND Category = 'photo'
                `);
            }
        }

        const request = new sql.Request();
        request.input('ot', sql.VarChar, ownerType);
        request.input('oid', sql.Int, oid);
        request.input('cat', sql.VarChar, category);
        request.input('okey', sql.NVarChar, objectKey);
        request.input('fname', sql.NVarChar, fileName || null);
        request.input('ctype', sql.VarChar, contentType || null);
        request.input('fsize', sql.Int, size || null);
        request.input('uby', sql.NVarChar, uploadedBy || null);

        const result = await request.query(`
            INSERT INTO tbl_Attachment
                (OwnerType, OwnerID, Category, ObjectKey, FileName, ContentType, FileSize, UploadedBy)
            OUTPUT INSERTED.AttachmentID, INSERTED.UploadDate
            VALUES (@ot, @oid, @cat, @okey, @fname, @ctype, @fsize, @uby)
        `);

        res.status(201).json({
            success: true,
            message: 'تم حفظ المرفق بنجاح',
            data: result.recordset[0],
        });
    } catch (err) {
        console.error('saveAttachment error:', err);
        res.status(500).json({ success: false, message: 'خطأ في حفظ المرفق', error: err.message });
    }
};

// 3) قائمة مرفقات جهة — مع رابط عرض موقّع لكل ملف (صالح ساعة)
const listAttachments = async (req, res) => {
    try {
        const { ownerType, ownerId } = req.query || {};
        if (!OWNER_TYPES.includes(ownerType)) {
            return res.status(400).json({ success: false, message: 'نوع الجهة غير صحيح' });
        }
        const oid = parseInt(ownerId, 10);
        if (!oid || oid <= 0) {
            return res.status(400).json({ success: false, message: 'رقم الجهة غير صحيح' });
        }

        const request = new sql.Request();
        request.input('ot', sql.VarChar, ownerType);
        request.input('oid', sql.Int, oid);
        const result = await request.query(`
            SELECT AttachmentID, OwnerType, OwnerID, Category, ObjectKey,
                   FileName, ContentType, FileSize, UploadedBy, UploadDate
            FROM tbl_Attachment
            WHERE OwnerType = @ot AND OwnerID = @oid
            ORDER BY CASE WHEN Category = 'photo' THEN 0 ELSE 1 END, UploadDate DESC
        `);

        const rows = result.recordset;
        if (storageReady()) {
            for (const row of rows) {
                try {
                    row.viewUrl = await getSignedUrl(
                        getS3(),
                        new GetObjectCommand({ Bucket: bucket(), Key: row.ObjectKey }),
                        { expiresIn: 3600 }
                    );
                } catch (e) {
                    row.viewUrl = null;
                }
            }
        } else {
            for (const row of rows) row.viewUrl = null;
        }

        res.status(200).json({ success: true, data: rows });
    } catch (err) {
        console.error('listAttachments error:', err);
        res.status(500).json({ success: false, message: 'خطأ في جلب المرفقات', error: err.message });
    }
};

// 4) حذف مرفق — ملفًا من R2 ومرجعًا من قاعدة البيانات
const deleteAttachment = async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!id || id <= 0) {
            return res.status(400).json({ success: false, message: 'رقم المرفق غير صحيح' });
        }

        const findReq = new sql.Request();
        findReq.input('id', sql.Int, id);
        const found = await findReq.query(`
            SELECT AttachmentID, ObjectKey FROM tbl_Attachment WHERE AttachmentID = @id
        `);
        if (found.recordset.length === 0) {
            return res.status(404).json({ success: false, message: 'المرفق غير موجود' });
        }

        if (storageReady()) {
            try {
                await getS3().send(new DeleteObjectCommand({
                    Bucket: bucket(),
                    Key: found.recordset[0].ObjectKey,
                }));
            } catch (e) { /* تجاهل: المرجع سيُحذف على أي حال */ }
        }

        const delReq = new sql.Request();
        delReq.input('id', sql.Int, id);
        await delReq.query(`DELETE FROM tbl_Attachment WHERE AttachmentID = @id`);

        res.status(200).json({ success: true, message: 'تم حذف المرفق' });
    } catch (err) {
        console.error('deleteAttachment error:', err);
        res.status(500).json({ success: false, message: 'خطأ في حذف المرفق', error: err.message });
    }
};

// 5) صور شخصية جماعية للقوائم — رابط عرض لكل جهة في طلب واحد
const photosBatch = async (req, res) => {
    try {
        const { ownerType, ids } = req.query || {};
        if (!OWNER_TYPES.includes(ownerType)) {
            return res.status(400).json({ success: false, message: 'نوع الجهة غير صحيح' });
        }
        const idList = String(ids || '')
            .split(',')
            .map((s) => parseInt(s, 10))
            .filter((n) => n > 0)
            .slice(0, 300);
        if (idList.length === 0) {
            return res.status(200).json({ success: true, data: {} });
        }

        const request = new sql.Request();
        const params = idList.map((n, i) => {
            request.input('id' + i, sql.Int, n);
            return '@id' + i;
        });
        const result = await request.query(`
            SELECT OwnerID, ObjectKey FROM tbl_Attachment
            WHERE OwnerType = '${ownerType}' AND Category = 'photo'
              AND OwnerID IN (${params.join(',')})
        `);

        const data = {};
        if (storageReady()) {
            for (const row of result.recordset) {
                try {
                    data[row.OwnerID] = await getSignedUrl(
                        getS3(),
                        new GetObjectCommand({ Bucket: bucket(), Key: row.ObjectKey }),
                        { expiresIn: 3600 }
                    );
                } catch (e) { /* تخطي هذا الصف */ }
            }
        }

        res.status(200).json({ success: true, data });
    } catch (err) {
        console.error('photosBatch error:', err);
        res.status(500).json({ success: false, message: 'خطأ في جلب الصور', error: err.message });
    }
};

module.exports = { presignUpload, saveAttachment, listAttachments, deleteAttachment, photosBatch };
