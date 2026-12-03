// This file contains middleware functions for authentication and authorization in the application.
const { randomBytes } = require('node:crypto');
const { mfaEnrollmentId, passwordVersion } = require('../account');
const { staffRoles, fieldRoles } = require('../const');

// Create a random form token once per session and reuse it on later pages.
// The helper below compares it with the token submitted by a form.
function csrfToken(req) {
    req.session.csrfToken ||= randomBytes(32).toString('hex');
    return req.session.csrfToken;
}

// This middleware checks that the CSRF token in the request body matches the token stored in the session.
function requireCsrf(req, res, next) {
    if (!req.session?.csrfToken || req.body?._csrf !== req.session.csrfToken) {
        return res.status(403).send('Invalid form token. Reload the page and try again.');
    }
    next();
}

// This middleware checks that the user has a pending MFA session.
function requirePending(req, res, next) {
    const pending = req.session?.pendingMfa;
    if (!pending || pending.expiresAt <= Date.now()) return res.redirect('/login');
    next();
}

// Tell the client to sign in. The field app expects JSON and pages expect a redirect.
function loginRequired(req, res) {
    if (req.path.startsWith('/field/api/')) return res.status(401).json({ error: 'Sign in again with the account that owns these drafts.' });
    return res.redirect('/login');
}

// Build login middleware with access to the database. It checks the session against
// the current account and passes the verified user to later handlers through res.locals.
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
        // Discard the session when the account is inactive or its MFA or password has changed.
        if (!user || mfaEnrollmentId(user.encrypted_secret) !== req.session.mfaEnrollment ||
            passwordVersion(user.password_hash) !== req.session.passwordVersion) {
            return req.session.destroy(error => error ? next(error) : loginRequired(req, res));
        }
        // Give downstream handlers the profile fields without passing along credential data.
        const { encrypted_secret, password_hash, ...account } = user;
        res.locals.user = account;
        next();
    }

    return requireLogin;
}

// This middleware checks that the user has a staff role.
// If the user does not have a staff role, it returns a 403 Forbidden response.
function requireStaff(_req, res, next) {
    if (!staffRoles.includes(res.locals.user.role_name.toLowerCase())) {
        return res.status(403).send('Access denied.');
    }
    next();
}

// This middleware checks that the user has field access.
// If the user does not have field access, it returns a 403 Forbidden response.
function requireFieldAccess(req, res, next) {
    const role = res.locals.user.role_name.toLowerCase();
    if (!staffRoles.includes(role) && !fieldRoles.includes(role)) {
        if (req.path.startsWith('/field/api/')) return res.status(403).json({ error: 'Your account no longer has field access.' });
        return res.status(403).send('Access denied.');
    }
    next();
}

// This function starts a new session for the user. It regenerates the session ID,
// assigns the provided values to the session, generates a new CSRF token, and saves the session.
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

// This function checks if the user has permission to publish content.
function canPublishContent(user) {
    return ['admin', 'editor'].includes(user?.role_name?.toLowerCase());
}

// This middleware checks that the user has an admin role.
function requireAdmin(_req, res, next) {
    if (res.locals.user.role_name.toLowerCase() !== 'admin') return res.sendStatus(403);
    next();
}

// Export the middleware functions for use in other parts of the application.
module.exports = {
    csrfToken, requireCsrf, requirePending, loginRequired, createRequireLogin,
    requireStaff, requireFieldAccess, startSession, canPublishContent, requireAdmin,
};
