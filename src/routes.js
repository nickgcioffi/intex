const express = require('express');
const path = require('node:path');
const { projectRoot, cookieName, inquiryPages } = require('./const');
const { createRequireLogin, requireCsrf } = require('./middleware/auth');
const { registerAuthRoutes } = require('./routes/auth');
const { registerDashboardRoute } = require('./routes/dashboard');
const { registerInquiryRoutes } = require('./routes/inquiries');
const { registerContentRoutes } = require('./routes/content');
const { registerStaffRoutes } = require('./routes/staff');
const { registerFieldRoutes } = require('./routes/field');
const { registerPhotoRoutes } = require('./routes/photo-consent');
const { registerPublicRoutes } = require('./routes/public');

function registerBeforeSession(app, version) {
    // Deployment health does not require the database or sessions.
    app.get('/health', (_req, res) => res.json({ status: 'ok', version }));
    app.use('/css', express.static(path.join(projectRoot, 'css')));
    app.use(express.static(path.join(projectRoot, 'public'), { redirect: false }));
    // Percent-encoded inquiry messages can use several bytes per character.
    const inquiryUrlencoded = express.urlencoded({ extended: false, limit: '64kb' });
    app.post([...inquiryPages, '/admin/inquiries/:id', '/admin/inquiries/:id/review'], inquiryUrlencoded);
    app.use(express.urlencoded({ extended: false, limit: '16kb' }));
    const smallJson = express.json({ limit: '16kb' });
    app.use((req, res, next) => req.path.startsWith('/field/api/') ? next() : smallJson(req, res, next));
}

function registerRoutes(app, { database, env, emailFetch, openaiFetch, production, encryptionKey, authReady,
    sessionSecret, cookieOptions }) {
    const requireLogin = createRequireLogin(database);
    // Staff uses the same password reset mail function as authentication.
    const queuePasswordResetEmail = registerAuthRoutes(app, {
        database, env, production, encryptionKey, authReady, sessionSecret, cookieOptions, emailFetch, requireLogin,
    });
    registerDashboardRoute(app, database, requireLogin);
    // Public intake uses the same per-app workflow as the staff inquiry tools.
    const inquiryWorkflow = registerInquiryRoutes(app, { database, env, emailFetch, openaiFetch, requireLogin });
    registerContentRoutes(app, database, requireLogin);
    registerStaffRoutes(app, { database, env, emailFetch, requireLogin, queuePasswordResetEmail });
    registerFieldRoutes(app, database, requireLogin);
    registerPhotoRoutes(app, database, requireLogin, env.PUBLIC_FIELD_RESULTS === 'true');

    app.post('/logout', requireCsrf, (req, res, next) => {
        req.session.destroy(error => {
            if (error) return next(error);
            res.clearCookie(cookieName, cookieOptions);
            res.redirect('/');
        });
    });

    registerPublicRoutes(app, database, inquiryWorkflow, env.PUBLIC_FIELD_RESULTS === 'true');

    app.use((_req, res) => res.status(404).json({ error: 'Not found' }));
    app.use((error, _req, res, next) => {
        if (error.fieldStatus) return res.status(error.fieldStatus).json({ error: error.message });
        // Database errors can include query values. Log only the type and error code.
        console.error('Request failed:', error.name, error.code);
        if (res.headersSent) return next(error);
        if (_req.path.startsWith('/field/api/')) {
            const status = [400, 413].includes(error.status) ? error.status : 503;
            const message = { 400: 'Invalid submission.', 413: 'The entry or its photographs exceed the upload limit.',
                503: 'The sync service is unavailable. Your draft can be retried.' };
            return res.status(status).json({ error: message[status] });
        }
        const status = [400, 413].includes(error.status) ? error.status : 500;
        res.status(status).send(status === 500 ? 'An error occurred. Please try again.' : 'Invalid request.');
    });
}

module.exports = { registerBeforeSession, registerRoutes };
