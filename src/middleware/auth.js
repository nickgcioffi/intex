const { randomBytes } = require('node:crypto');
const { mfaEnrollmentId, passwordVersion } = require('../account');
const { staffRoles, fieldRoles } = require('../const');

function csrfToken(req) {
    req.session.csrfToken ||= randomBytes(32).toString('hex');
    return req.session.csrfToken;
}

function requireCsrf(req, res, next) {
    if (!req.session?.csrfToken || req.body?._csrf !== req.session.csrfToken) {
        return res.status(403).send('Invalid form token. Reload the page and try again.');
    }
    next();
}

function requirePending(req, res, next) {
    const pending = req.session?.pendingMfa;
    if (!pending || pending.expiresAt <= Date.now()) return res.redirect('/login');
    next();
}

function loginRequired(req, res) {
    if (req.path.startsWith('/field/api/')) return res.status(401).json({ error: 'Sign in again with the account that owns these drafts.' });
    return res.redirect('/login');
}

function createRequireLogin(database) {
    async function requireLogin(req, res, next) {
        res.set('Cache-Control', 'no-store');
        if (!req.session?.userID || req.session.mfaVerified !== true || !req.session.mfaEnrollment ||
            !req.session.passwordVersion) return loginRequired(req, res);
        const user = await database('users')
            .join('roles', 'roles.role_id', 'users.role_id')
            .leftJoin('user_mfa', 'user_mfa.user_id', 'users.user_id')
            .where({ 'users.user_id': req.session.userID, 'users.is_active': true })
            .first('users.user_id', 'users.username', 'roles.role_name',
                'users.can_edit_content', 'users.password_hash', 'user_mfa.encrypted_secret');
        if (!user || mfaEnrollmentId(user.encrypted_secret) !== req.session.mfaEnrollment ||
            passwordVersion(user.password_hash) !== req.session.passwordVersion) {
            return req.session.destroy(error => error ? next(error) : loginRequired(req, res));
        }
        const { encrypted_secret, password_hash, ...account } = user;
        res.locals.user = account;
        next();
    }

    return requireLogin;
}

function requireStaff(_req, res, next) {
    if (!staffRoles.includes(res.locals.user.role_name.toLowerCase())) {
        return res.status(403).send('Access denied.');
    }
    next();
}

function requireFieldAccess(req, res, next) {
    const role = res.locals.user.role_name.toLowerCase();
    if (!staffRoles.includes(role) && !fieldRoles.includes(role)) {
        if (req.path.startsWith('/field/api/')) return res.status(403).json({ error: 'Your account no longer has field access.' });
        return res.status(403).send('Access denied.');
    }
    next();
}

function startSession(req, values) {
    return new Promise((resolve, reject) => {
        req.session.regenerate(error => {
            if (error) return reject(error);
            Object.assign(req.session, values);
            csrfToken(req);
            req.session.save(error => error ? reject(error) : resolve());
        });
    });
}

function canPublishContent(user) {
    return ['admin', 'editor'].includes(user?.role_name?.toLowerCase());
}

function requireAdmin(_req, res, next) {
    if (res.locals.user.role_name.toLowerCase() !== 'admin') return res.sendStatus(403);
    next();
}


module.exports = {
    csrfToken, requireCsrf, requirePending, loginRequired, createRequireLogin,
    requireStaff, requireFieldAccess, startSession, canPublishContent, requireAdmin,
};
