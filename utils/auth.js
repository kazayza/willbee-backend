// ═══════════════════════════════════════════════════════════════
// 🔐 أدوات المصادقة: تشفير كلمات المرور (bcrypt) + توكنات JWT
// الترحيل تدريجي: كلمة نصية قديمة تُقارن مرة أخيرة ثم تُحفظ مشفّرة.
// وضع المصادقة من متغير البيئة AUTH_MODE:
//   permissive (الافتراضي): إصدار التوكن وقبوله، دون رفض الطلبات بدونه.
//   enforce: رفض أي طلب بلا توكن صالح (عدا تسجيل الدخول).
// ═══════════════════════════════════════════════════════════════
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const JWT_SECRET = process.env.JWT_SECRET || null;
const AUTH_MODE = (process.env.AUTH_MODE || 'permissive').toLowerCase();

const isHashed = (v) =>
    typeof v === 'string' &&
    (v.startsWith('$2a$') || v.startsWith('$2b$') || v.startsWith('$2y$'));

const hashPassword = (plain) => bcrypt.hash(plain, 10);

const verifyPassword = async (plain, stored) => {
    if (stored == null) return false;
    if (isHashed(stored)) return bcrypt.compare(plain, stored);
    return plain === stored;
};

const signToken = (user) => {
    if (!JWT_SECRET) return null;
    return jwt.sign(
        { uid: user.UserId, role: user.Role || null, empId: user.EmpID || null },
        JWT_SECRET,
        { expiresIn: '90d' }
    );
};

// وسيط يُركَّب قبل كل المسارات: يتحقق من التوكن ويُلزم به في وضع enforce
const authGuard = (req, res, next) => {
    if (req.method === 'OPTIONS') return next();
    if ((req.path || '') === '/api/users/login') return next();

    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;

    if (token && JWT_SECRET) {
        try {
            req.user = jwt.verify(token, JWT_SECRET);
            return next();
        } catch (_) {
            if (AUTH_MODE === 'enforce') {
                return res.status(401).json({ message: 'انتهت الجلسة — سجّل الدخول من جديد' });
            }
            return next();
        }
    }

    if (AUTH_MODE === 'enforce') {
        return res.status(401).json({ message: 'يلزم تسجيل الدخول' });
    }
    return next();
};

module.exports = { isHashed, hashPassword, verifyPassword, signToken, authGuard, AUTH_MODE };
