// The authentication needs for this file.
const bcrypt = require('bcrypt');
const { rateLimit } = require('express-rate-limit');
const { generateSecret, generateURI, verify } = require('otplib');
const QRCode = require('qrcode');
const { randomBytes } = require('node:crypto');
const { challengeLifetime, attemptWindow, attemptLimit, cookieName } = require('../const');
const { encryptSecret, decryptSecret, recoveryHash, mfaEnrollmentId, passwordVersion, accountLinkHash,
    accountLinkEmailSettings, queueAccountLinkEmail } = require('../account');
const { csrfToken, requireCsrf, requirePending, loginRequired, startSession } = require('../middleware/auth');

// This function registers the authentication routes for the application. It sets up the login, MFA, forgot password,
// change password, and reset password routes, along with their associated middleware and handlers.
function registerAuthRoutes(app, { database, env, encryptionKey, authReady, cookieOptions, emailFetch, requireLogin }) {

    // Render the MFA page with a manual setup key and QR code during enrollment.
    async function renderMfa(req, res, status = 200, error = null) {
        const pending = req.session.pendingMfa;
        let manualKey = null;
        let qrCode = null;
        if (pending.enrollmentSecret) {
            manualKey = decryptSecret(pending.enrollmentSecret, encryptionKey, pending.userID);
            const uri = generateURI({ issuer: 'INTEX', label: pending.username, secret: manualKey,
                algorithm: 'sha1', digits: 6, period: 30 });
            qrCode = await QRCode.toDataURL(uri, { width: 220 });
        }
        res.status(status).render('login/mfa', { manualKey, qrCode, error, csrfToken: csrfToken(req) });
    }

    // This middleware sets the Cache-Control header to no-store for the authentication routes. It also checks if
    // the authentication system is ready. If not, it returns a 503 Service Unavailable response.
    app.use(['/login', '/mfa', '/forgot-password', '/change-password', '/reset-password', '/setup-account'], (_req, res, next) => {
        res.set('Cache-Control', 'no-store');
        if (!authReady) return res.status(503).send('Authentication is not configured.');
        next();
    });

    // This route renders the login page. It passes any error messages, a password changed flag, and a CSRF token to the view.
    app.get('/login', (req, res) => {
        res.render('login/login', { error: null, passwordChanged: req.query.result === 'password-changed', csrfToken: csrfToken(req) });
    });

    // Simple rate limiter middleware.
    const passwordLimiter = rateLimit({ windowMs: attemptWindow, limit: 10,
        standardHeaders: 'draft-8', legacyHeaders: false });

    async function startMfaChallenge(req, user) {
        const mfa = await database('user_mfa').where({ user_id: user.user_id }).first();
        const pendingMfa = { userID: user.user_id, username: user.username,
            mfaEnrollment: mfaEnrollmentId(mfa?.encrypted_secret),
            passwordVersion: passwordVersion(user.password_hash),
            expiresAt: Date.now() + challengeLifetime };
        if (!mfa?.encrypted_secret) {
            pendingMfa.enrollmentSecret = encryptSecret(generateSecret(), encryptionKey, user.user_id);
        }
        await startSession(req, { pendingMfa });
    }

    // This route handles the login form submission. It checks the provided username and password, and if valid,
    // it creates a pending MFA session and redirects the user to the MFA page. If the credentials are invalid,
    // it returns an error message and re-renders the login page.
    app.post('/login', passwordLimiter, requireCsrf, async (req, res) => {
        const { username, password } = req.body;
        if (typeof username !== 'string' || !username.trim() || username.trim().length > 50 ||
            typeof password !== 'string' || !password || Buffer.byteLength(password) > 72) {
            return res.status(400).render('login/login', {
                error: 'Enter a valid username and password.', csrfToken: csrfToken(req),
            });
        }

        // Check the database for the user with the provided username. If the user does not exist or the password is incorrect,
        // return an error message. If the user exists and the password is correct, create a pending MFA session
        // and redirect the user to the MFA page.
        try {
            const user = await database('users').where({ username: username.trim(), is_active: true }).first();
            if (!user?.password_hash || !(await bcrypt.compare(password, user.password_hash))) {
                return res.status(401).render('login/login', {
                    error: 'Invalid username or password.', csrfToken: csrfToken(req),
                });
            }

            // Password success clears any old login and creates a pending challenge only.
            await startMfaChallenge(req, user);
            return res.redirect('/mfa');
        } catch (error) {
            console.error('Sign-in unavailable:', error.name, error.code);
            return res.status(503).render('login/login', {
                error: 'Sign-in is temporarily unavailable. Please try again shortly.',
                csrfToken: csrfToken(req),
            });
        }
    });

    // This route renders the MFA page. It uses the requirePending middleware to ensure that the user has a pending MFA session.
    app.get('/mfa', requirePending, (req, res) => renderMfa(req, res));

    // Rate limiter for MFA attempts.
    const mfaLimiter = rateLimit({ windowMs: attemptWindow, limit: 30,
        standardHeaders: 'draft-8', legacyHeaders: false });

    // This route handles the MFA form submission. It checks the provided MFA code against the user's stored MFA secret.
    // If the code is valid, it starts a new session for the user and redirects them to the dashboard. If the code is invalid,
    // it returns an error message and re-renders the MFA page.
    app.post('/mfa', requirePending, mfaLimiter, requireCsrf, async (req, res) => {
        const pending = req.session.pendingMfa;
        const code = typeof req.body.mfa_code === 'string' ? req.body.mfa_code.trim() : '';
        // The transaction locks the user even during first enrollment, when no MFA row exists.
        // Every attempt for an account, across sessions and instances, uses this same lock.
        const result = await database.transaction(async trx => {
            const now = Date.now();
            const user = await trx('users').where({ user_id: pending.userID, is_active: true })
                .forUpdate().first('user_id', 'password_hash');
            if (!user || pending.expiresAt <= Date.now() ||
                passwordVersion(user.password_hash) !== pending.passwordVersion) return { restart: true };

            // Check the user's MFA enrollment and attempt limits. If the user has exceeded the attempt limit, return a limited response.
            const mfa = await trx('user_mfa').where({ user_id: pending.userID }).first();

            // An enrollment secret in the pending session means this is a first-time setup.
            const enrolling = !!pending.enrollmentSecret;
            if (pending.mfaEnrollment !== mfaEnrollmentId(mfa?.encrypted_secret)) return { restart: true };

            // Count earlier failures only while the window measured from its start is still open.
            const windowOpen = mfa?.attempt_window_started_at &&
                now - new Date(mfa.attempt_window_started_at).getTime() < attemptWindow;

            // If the user has exceeded the attempt limit, return a limited response.
            const failures = windowOpen ? mfa.failed_attempts : 0;
            if (failures >= attemptLimit) return { limited: true };

            // Check if the provided MFA code is valid. If the code is a 6-digit TOTP code, verify it against the user's secret.
            // If the code is a 32-character recovery code, check if it matches any of the user's recovery codes.
            const hashes = mfa?.recovery_code_hashes || [];
            let matchedStep;
            let recoveryIndex = -1;
            if (/^[0-9]{6}$/.test(code)) {
                const secret = decryptSecret(pending.enrollmentSecret || mfa.encrypted_secret,
                    encryptionKey, pending.userID);

                // Verify the TOTP code for the current or previous 30-second step and record
                // the matched step only if it is newer than the last accepted step.
                const match = await verify({ secret, token: code, epoch: Math.floor(Date.now() / 1000),
                    epochTolerance: [30, 0], afterTimeStep: mfa?.last_totp_step == null
                        ? undefined : Number(mfa.last_totp_step) });
                if (match.valid) matchedStep = match.timeStep;
            } else if (!enrolling && /^[0-9a-f]{32}$/i.test(code)) {
                // During sign-in, find the submitted recovery code's hash in the stored list.
                recoveryIndex = hashes.indexOf(recoveryHash(code));
            }

            // Use the verification result to count a failure, finish enrollment, or mark a code as used.
            const update = { failed_attempts: 0, attempt_window_started_at: null };
            let recoveryCodes;
            if (matchedStep === undefined && recoveryIndex < 0) {
                update.failed_attempts = failures + 1;
                update.attempt_window_started_at = windowOpen ? mfa.attempt_window_started_at : new Date(now);
            } else if (enrolling) {
                recoveryCodes = Array.from({ length: 8 }, () => randomBytes(16).toString('hex'));
                update.encrypted_secret = pending.enrollmentSecret;
                update.last_totp_step = matchedStep;
                update.recovery_code_hashes = JSON.stringify(recoveryCodes.map(recoveryHash));
            } else if (recoveryIndex >= 0) {
                update.recovery_code_hashes = JSON.stringify(hashes.filter((_hash, index) => index !== recoveryIndex));
            } else {
                update.last_totp_step = matchedStep;
            }

            // PostgreSQL checks the proposed INSERT before handling an ON CONFLICT.
            // An existing row needs a direct update to retain its encrypted secret.
            if (mfa) {
                await trx('user_mfa').where({ user_id: pending.userID }).update(update);
            } else {
                await trx('user_mfa').insert({ user_id: pending.userID, ...update });
            }
            return { invalid: update.failed_attempts > 0, recoveryCodes,
                mfaEnrollment: mfaEnrollmentId(update.encrypted_secret || mfa?.encrypted_secret) };
        });

        if (result.restart) return res.redirect('/login');
        if (result.limited) return renderMfa(req, res, 429, 'Too many attempts. Wait 15 minutes before trying again.');
        if (result.invalid) return renderMfa(req, res, 401, 'Invalid, expired, or already used code.');

        await startSession(req, { userID: pending.userID, mfaVerified: true, mfaEnrollment: result.mfaEnrollment,
            passwordVersion: pending.passwordVersion });
        if (result.recoveryCodes) {
            // Plaintext codes are shown once in this response. Only their hashes go into PostgreSQL.
            return res.render('login/recovery', { codes: result.recoveryCodes });
        }
        res.redirect('/dashboard');
    });

    // Show the username form and the generic confirmation after a reset request.
    app.get('/forgot-password', (req, res) => {
        res.render('login/forgot-password', { requested: req.query.result === 'requested', csrfToken: csrfToken(req) });
    });

    const forgotPasswordLimiter = rateLimit({ windowMs: attemptWindow, limit: 8,
        standardHeaders: 'draft-8', legacyHeaders: false });
    // Flag an active account for staff follow-up when the submitted username is valid.
    app.post('/forgot-password', requireCsrf, forgotPasswordLimiter, async (req, res) => {
        const username = typeof req.body.username === 'string' ? req.body.username.trim() : '';
        if (username && username.length <= 50 && !/\p{Cc}/u.test(username)) {
            await database('users').where({ username, is_active: true }).whereNotNull('password_hash')
                .whereNull('password_reset_requested_at')
                .update({ password_reset_requested_at: database.fn.now() });
        }
        // Return the same confirmation for unknown, inactive, and valid accounts.
        res.redirect(303, '/forgot-password?result=requested');
    });

    // Show the email confirmation only after the change-password flow redirects here.
    app.get('/change-password', requireLogin, (req, res) => {
        if (req.query.result !== 'sent') return res.redirect('/dashboard');
        res.render('login/password-email', { error: null });
    });

    const passwordEmailLimiter = rateLimit({ windowMs: attemptWindow, limit: 3,
        keyGenerator: req => String(req.session.userID), standardHeaders: 'draft-8', legacyHeaders: false,
        message: 'Too many password reset emails requested. Wait 15 minutes before trying again.' });
    // Recheck the account's password version before emailing a reset link to a signed-in user.
    app.post('/change-password', requireLogin, requireCsrf, passwordEmailLimiter, async (req, res) => {
        const settings = accountLinkEmailSettings(env, 'reset');
        if (!settings) {
            return res.status(503).render('login/password-email', { error: 'Password reset email is unavailable.' });
        }
        try {
            const sent = await database.transaction(async trx => {
                const account = await trx('users').where({ user_id: req.session.userID, is_active: true })
                    .forUpdate().first('user_id', 'email', 'password_hash');
                if (!account || passwordVersion(account.password_hash) !== req.session.passwordVersion) return false;
                await queueAccountLinkEmail(trx, emailFetch, settings, account);
                return true;
            });
            if (!sent) return loginRequired(req, res);
        } catch (error) {
            if (error.code !== 'ACCOUNT_LINK_EMAIL_FAILED') throw error;
            return res.status(502).render('login/password-email', {
                error: 'Could not queue the password reset email. Please try again.',
            });
        }
        res.redirect(303, '/change-password?result=sent');
    });

    // Keep account setup and reset pages from sending referrer information to other pages.
    app.use(['/reset-password', '/setup-account'], (_req, res, next) => {
        res.set('Referrer-Policy', 'no-referrer');
        next();
    });

    // Both email links arrive in a browser fragment. Only the form submission carries the token to the server.
    function registerPasswordLink(purpose, path) {
        const setup = purpose === 'setup';
        function render(req, res, { status = 200, token = '', error = null, showForm = true } = {}) {
            res.status(status).render('login/reset-password', { token, error, showForm, setup, path, csrfToken: csrfToken(req) });
        }

        // Render the setup or reset form so the browser can load the token from the link fragment.
        app.get(path, (req, res) => render(req, res));
        const linkLimiter = rateLimit({ windowMs: attemptWindow, limit: 30,
            standardHeaders: 'draft-8', legacyHeaders: false });

        // Validate the one-time link and save the new password before consuming the link.
        app.post(path, requireCsrf, linkLimiter, async (req, res, next) => {
            const { token, password, password_confirmation } = req.body;
            const invalidLink = () => render(req, res, { status: 400, showForm: false,
                error: `This ${setup ? 'setup invitation' : 'password reset link'} is invalid, expired, or already used.` });
            if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return invalidLink();
            const token_hash = accountLinkHash(token);
            const candidate = await database('account_password_links').where({ purpose, token_hash })
                .where('expires_at', '>', database.raw('clock_timestamp()')).first('user_id');
            if (!candidate) return invalidLink();

            const result = await database.transaction(async trx => {
                const account = await trx('users').where({ user_id: candidate.user_id, is_active: true })
                    .forUpdate().first('user_id', 'username', 'password_hash');
                const link = trx('account_password_links').where({ user_id: candidate.user_id, purpose, token_hash })
                    .where('expires_at', '>', trx.raw('clock_timestamp()'));
                if (!account || Boolean(account.password_hash) === setup || !await link.clone().first('user_id')) {
                    return { invalid: true };
                }
                if (typeof password !== 'string' || [...password].length < 15 || Buffer.byteLength(password) > 72 ||
                    password !== password_confirmation) {
                    return { error: 'Use matching passwords with at least 15 characters and at most 72 bytes.' };
                }
                if (!setup && await bcrypt.compare(password, account.password_hash)) {
                    return { error: 'Choose a password different from your current one.' };
                }

                const password_hash = await bcrypt.hash(password, 12);
                // Recheck expiry after hashing and consume the link in the same transaction as the password change.
                if (!await link.del()) return { invalid: true };
                await trx('users').where({ user_id: account.user_id }).update({
                    password_hash, password_reset_requested_at: null, updated_at: trx.fn.now(),
                });
                return { account: { ...account, password_hash } };
            });
            if (result.invalid) return invalidLink();
            if (result.error) return render(req, res, { status: 400, token, error: result.error });
            if (setup) {
                await startMfaChallenge(req, result.account);
                return res.redirect(303, '/mfa');
            }
            req.session.destroy(error => {
                if (error) return next(error);
                res.clearCookie(cookieName, cookieOptions);
                res.redirect(303, '/login?result=password-changed');
            });
        });
    }

    registerPasswordLink('setup', '/setup-account');
    registerPasswordLink('reset', '/reset-password');
}

module.exports = { registerAuthRoutes };
