// Wire route groups into Express in the order requests should encounter them.
const express = require('express');
const path = require('node:path');
const { projectRoot, cookieName, inquiryPages } = require('./const');
const { protectProfilePhotos } = require('./profile-photo-consent');
const { documents } = require('./content-documents');
const { createRequireLogin, requireCsrf } = require('./middleware/auth');
const { registerAuthRoutes } = require('./routes/auth');
const { registerDashboardRoute } = require('./routes/dashboard');
const { registerInquiryRoutes } = require('./routes/inquiries');
const { registerContentRoutes } = require('./routes/content');
const { registerStaffRoutes } = require('./routes/staff');
const { registerFieldRoutes } = require('./routes/field');
const { registerProfilePhotoLibrary } = require('./routes/profile-photo-library');
const { registerPhotoRoutes } = require('./routes/photo-consent');
const { registerUniversityRoutes } = require('./routes/university');
const { registerPublicRoutes } = require('./routes/public');

function registerBeforeSession(app, version, database) {
    // Deployment health does not require the database or sessions.
    app.get('/health', (_req, res) => res.json({ status: 'ok', version }));
    // Serve stylesheets before opening a session.
    app.use('/css', express.static(path.join(projectRoot, 'css')));
    // Check consent before the static server can serve a profile photo.
    app.use(protectProfilePhotos(database));
    // Serve the remaining public files directly.
    app.use(express.static(path.join(projectRoot, 'public'), { redirect: false }));
    // Percent-encoded inquiry messages can use several bytes per character.
    const inquiryUrlencoded = express.urlencoded({ extended: false, limit: '64kb' });
    // Use the larger form limit for inquiry submissions and staff responses.
    app.post([...inquiryPages, '/admin/inquiries/:id', '/admin/inquiries/:id/review'], inquiryUrlencoded);
    // Document forms can contain full reports and percent-encoded Unicode.
    app.post(documents.map(document => document.editorPath), express.urlencoded({ extended: false, limit: '256kb' }));
    // Apply a smaller default limit to other form submissions.
    app.use(express.urlencoded({ extended: false, limit: '16kb' }));
    // Field sync has a larger body limit and handles its own parsing after authentication.
    const smallJson = express.json({ limit: '16kb' });
    // Leave field submission bodies to the field API parser after authentication.
    app.use((req, res, next) => req.path.startsWith('/field/api/') ? next() : smallJson(req, res, next));
}

function registerRoutes(app, { database, env, emailFetch, openaiFetch, encryptionKey, authReady,
    sessionSecret, cookieOptions }) {
    // Supply the same session check to each group of protected routes.
    const requireLogin = createRequireLogin(database);
    registerAuthRoutes(app, {
        database, env, encryptionKey, authReady, cookieOptions, emailFetch, requireLogin,
    });
    registerDashboardRoute(app, database, requireLogin);
    // Public intake uses the same per-app workflow as the staff inquiry tools.
    const inquiryWorkflow = registerInquiryRoutes(app, { database, env, emailFetch, openaiFetch, sessionSecret, requireLogin });
    registerContentRoutes(app, database, requireLogin);
    registerProfilePhotoLibrary(app, database, requireLogin);
    registerStaffRoutes(app, { database, env, emailFetch, requireLogin });
    registerFieldRoutes(app, database, requireLogin);
    registerPhotoRoutes(app, database, requireLogin, env.PUBLIC_FIELD_RESULTS === 'true');

    // Delete the session on the server and clear its browser cookie before going home.
    app.post('/logout', requireCsrf, (req, res, next) => {
        req.session.destroy(error => {
            if (error) return next(error);
            res.clearCookie(cookieName, cookieOptions);
            res.redirect('/login');
        });
    });

    registerUniversityRoutes(app, database, requireLogin, sessionSecret, inquiryWorkflow);
    registerPublicRoutes(app, database, inquiryWorkflow, env.PUBLIC_FIELD_RESULTS === 'true');

    // Express reaches this fallback when no route has sent a response.
    app.use((_req, res) => res.status(404).json({ error: 'Not found' }));
    // Express sends errors to this handler, which formats the response for the requesting client.
    app.use((error, _req, res, next) => {
        if (error.fieldStatus) return res.status(error.fieldStatus).json({ error: error.message });
        // Database errors can include query values. Log only the type and error code.
        console.error('Request failed:', error.name, error.code);
        if (res.headersSent) return next(error);
        if (_req.path === '/login' && (!error.status || error.status >= 500)) {
            return res.status(503).render('login/unavailable');
        }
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
