const express = require('express');
const session = require('express-session');
const PgStore = require('connect-pg-simple')(session);
const bcrypt = require('bcrypt');
const knex = require('knex');
const { rateLimit } = require('express-rate-limit');
const { generateSecret, generateURI, verify } = require('otplib');
const QRCode = require('qrcode');
const { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { checkServerIdentity } = require('node:tls');
const path = require('node:path');
const release = require('./version.json');
const { submission, problem, uuid } = require('./lib/field-submission');
const { inquiryTypes, supportTypes, inquiryStatuses, newStatus, limits, formText, validBigintId,
    inquiryForm, inquiryErrors, inquiryStatus } = require('./lib/inquiries');
const { fields: triageFields, reviewValues } = require('./lib/inquiry-ai');
const { createInquiryWorkflow, enqueueEmail, markContacted, isEmail, localDate, overdueSql, triageTable, reviewTable, emailTable } =
    require('./lib/inquiry-workflow');
const { sendEmail } = require('./lib/resend');

const challengeLifetime = 5 * 60 * 1000;
const attemptWindow = 15 * 60 * 1000;
const attemptLimit = 5;
const passwordResetLifetime = 15 * 60 * 1000;
const staffRoles = ['admin', 'staff'];
const fieldRoles = ['field staff', 'field_staff', 'field_rep'];
const allowedFieldRoles = [...staffRoles, ...fieldRoles];
const staffRoleLabels = new Map([
    ['admin', 'Administrator'], ['editor', 'Editor'], ['field_staff', 'Field staff'], ['viewer', 'Viewer'], ['staff', 'Staff'],
]);
const pillarImpactScopes = {
    education: 'education',
    'basic-needs': 'basic human needs',
    'job-creation': 'job creation',
};
const impactMetricDefinitions = [
    { key: 'projects', dateKey: 'project_date', label: 'Projects with reported visits', empty: 'No visits recorded', emptyValue: 0 },
    { key: 'businesses', dateKey: 'business_date', label: 'Businesses with reports', empty: 'No reports recorded', emptyValue: 0 },
    { key: 'employees', dateKey: 'employment_date', label: 'Employees in latest reports', empty: 'No dated headcounts recorded', emptyValue: null },
    { key: 'businesses_with_headcounts', dateKey: 'employment_date', label: 'Businesses with dated headcounts', empty: 'No dated headcounts recorded', emptyValue: 0 },
];

function impactReport(results, scope) {
    const row = results?.get(scope);
    const isPillar = scope !== 'all';
    const definitions = !isPillar || scope === pillarImpactScopes['job-creation']
        ? impactMetricDefinitions : impactMetricDefinitions.slice(0, 1);
    return {
        available: results !== null,
        isPillar,
        asOf: [row?.project_date, row?.business_date].filter(Boolean).sort().at(-1),
        metrics: definitions.map(({ key, dateKey, label, empty, emptyValue }) => ({
            label, empty, value: results ? (row?.[key] ?? emptyValue) : null, date: row?.[dateKey],
        })),
    };
}

function databaseConfig(env = process.env) {
    if (!env.DATABASE_URL && !env.DB_NAME) return null;
    let connection;
    if (env.DATABASE_URL) {
        const url = new URL(env.DATABASE_URL);
        if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error('Expected PostgreSQL URL');
        if (url.search) throw new Error('Database URL overrides are unsupported. Configure TLS with DB_SSL_CA_FILE.');
        connection = { connectionString: env.DATABASE_URL, host: url.hostname };
    } else {
        connection = {
            host: env.DB_HOST || 'localhost',
            port: Number(env.DB_PORT || 5432),
            user: env.DB_USER || 'postgres',
            password: env.DB_PASSWORD || 'admin',
            database: env.DB_NAME || 'INTEX',
        };
    }
    const local = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(connection.host);
    const useTLS = !local || env.DB_SSL === 'true';
    const caFile = env.DB_SSL_CA_FILE || env.DB_SSL_CA;
    if (useTLS && !caFile) throw new Error('PostgreSQL TLS requires DB_SSL_CA_FILE or DB_SSL_CA');
    connection.ssl = useTLS ? { ca: readFileSync(caFile, 'utf8'), rejectUnauthorized: true } : false;
    if (useTLS && local && env.DB_SSL_SERVERNAME) {
        // A tunnel's local address differs from the hostname on the database certificate.
        const servername = env.DB_SSL_SERVERNAME;
        connection.ssl.servername = servername;
        connection.ssl.checkServerIdentity = (_host, cert) => checkServerIdentity(servername, cert);
    }
    return connection;
}

function createDatabasePool(env = process.env) {
    const connection = databaseConfig(env);
    return connection ? knex({ client: 'pg', connection, searchPath: ['public'] }) : null;
}

function encryptSecret(secret, key, userID) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    // Bind the ciphertext to the account so it cannot be moved to another user.
    cipher.setAAD(Buffer.from(String(userID)));
    const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    return [iv, cipher.getAuthTag(), ciphertext].map(part => part.toString('base64')).join('.');
}

function decryptSecret(value, key, userID) {
    const [iv, tag, ciphertext] = value.split('.').map(part => Buffer.from(part, 'base64'));
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    decipher.setAAD(Buffer.from(String(userID)));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

function recoveryHash(code) {
    return createHash('sha256').update(code.toLowerCase()).digest('hex');
}

function mfaEnrollmentId(encryptedSecret) {
    return encryptedSecret ? createHash('sha256').update(encryptedSecret).digest('hex') : null;
}

function passwordVersion(passwordHash) {
    return createHash('sha256').update(passwordHash).digest('hex');
}

function passwordResetSignature(secret, payload, account) {
    return createHmac('sha256', secret)
        .update(JSON.stringify(['password-reset', payload, account.email, account.password_hash]))
        .digest('base64url');
}

function validStaffId(value) {
    return typeof value === 'string' && /^[1-9][0-9]{0,9}$/.test(value) && Number(value) <= 2147483647;
}

function staffFormValues(body, fields) {
    const form = {};
    for (const key of fields) form[key] = typeof body[key] === 'string' ? body[key].trim() : '';
    form.email = form.email.toLowerCase();
    return form;
}

function validStaffDetails({ first_name, last_name, email, role_id }) {
    return first_name && last_name && first_name.length <= 50 && last_name.length <= 50 &&
        !/\p{Cc}/u.test(first_name + last_name) && email.length <= 255 &&
        /^[^\s@\p{Cc}]+@[^\s@\p{Cc}]+\.[^\s@\p{Cc}]+$/u.test(email) && validStaffId(role_id);
}

async function sendAccountEmail(emailFetch, apiKey, message) {
    const receipt = await sendEmail(emailFetch, apiKey, message);
    if (!receipt.id) console.error('Resend did not confirm account email:', receipt.error);
    return Boolean(receipt.id);
}

// Wrap setup so HTTP tests can supply a test database and email transport.
function createApp({ database, env = process.env, version = release.version, sessionStore, emailFetch = globalThis.fetch,
    openaiFetch = globalThis.fetch } = {}) {
    const app = express();
    const production = env.NODE_ENV === 'production';
    const keyHex = env.MFA_ENCRYPTION_KEY || '';
    if (keyHex && !/^[0-9a-f]{64}$/i.test(keyHex)) {
        throw new Error('MFA_ENCRYPTION_KEY must contain exactly 64 hexadecimal characters.');
    }
    const encryptionKey = keyHex ? Buffer.from(keyHex, 'hex') : null;
    const sessionReady = database && (!production || env.SESSION_SECRET);
    const authReady = sessionReady && encryptionKey;
    const sessionSecret = env.SESSION_SECRET || randomBytes(32).toString('hex');
    const inquiryPages = ['/contact', '/getinvolved'];
    const cookieName = 'intex.sid';
    const cookieOptions = { httpOnly: true, sameSite: 'lax', secure: production };

    app.disable('x-powered-by');
    app.locals.staffRoleLabel = name => staffRoleLabels.get(name.toLowerCase()) || name;
    app.set('view engine', 'ejs');
    app.set('views', path.join(__dirname, 'views'));
    if (env.TRUST_PROXY_HOPS) {
        const hops = Number(env.TRUST_PROXY_HOPS);
        if (!Number.isInteger(hops) || hops < 1) throw new Error('Invalid TRUST_PROXY_HOPS');
        app.set('trust proxy', hops);
    }

    // Deployment health does not require the database or sessions.
    app.get('/health', (_req, res) => res.json({ status: 'ok', version }));
    app.use('/css', express.static(path.join(__dirname, 'css')));
    app.use(express.static(path.join(__dirname, 'public'), { redirect: false }));
    // Percent-encoded inquiry messages can use several bytes per character.
    const inquiryUrlencoded = express.urlencoded({ extended: false, limit: '64kb' });
    app.post([...inquiryPages, '/admin/inquiries/:id', '/admin/inquiries/:id/review'], inquiryUrlencoded);
    app.use(express.urlencoded({ extended: false, limit: '16kb' }));
    const smallJson = express.json({ limit: '16kb' });
    app.use((req, res, next) => req.path.startsWith('/field/api/') ? next() : smallJson(req, res, next));

    const store = sessionStore || (sessionReady && production
        ? new PgStore({ conObject: databaseConfig(env), schemaName: 'public' })
        : undefined);
    if (sessionReady) {
        app.use(session({
            name: cookieName,
            store,
            secret: sessionSecret,
            resave: false,
            saveUninitialized: false,
            cookie: { ...cookieOptions, maxAge: 8 * 60 * 60 * 1000 },
        }));
    }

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

    app.use(['/login', '/mfa', '/forgot-password', '/change-password', '/reset-password'], (_req, res, next) => {
        res.set('Cache-Control', 'no-store');
        if (!authReady) return res.status(503).send('Authentication is not configured.');
        next();
    });

    app.get('/login', (req, res) => {
        res.render('login/login', { error: null, passwordChanged: req.query.result === 'password-changed', csrfToken: csrfToken(req) });
    });

    const passwordLimiter = rateLimit({ windowMs: attemptWindow, limit: 10,
        standardHeaders: 'draft-8', legacyHeaders: false });
    app.post('/login', passwordLimiter, requireCsrf, async (req, res) => {
        const { username, password } = req.body;
        if (typeof username !== 'string' || !username.trim() || username.trim().length > 50 ||
            typeof password !== 'string' || !password || Buffer.byteLength(password) > 72) {
            return res.status(400).render('login/login', {
                error: 'Enter a valid username and password.', csrfToken: csrfToken(req),
            });
        }

        const user = await database('users').where({ username: username.trim(), is_active: true }).first();
        if (!user || !(await bcrypt.compare(password, user.password_hash))) {
            return res.status(401).render('login/login', {
                error: 'Invalid username or password.', csrfToken: csrfToken(req),
            });
        }

        const mfa = await database('user_mfa').where({ user_id: user.user_id }).first();
        const pendingMfa = { userID: user.user_id, username: user.username,
            mfaEnrollment: mfaEnrollmentId(mfa?.encrypted_secret),
            passwordVersion: passwordVersion(user.password_hash),
            expiresAt: Date.now() + challengeLifetime };
        if (!mfa?.encrypted_secret) {
            pendingMfa.enrollmentSecret = encryptSecret(generateSecret(), encryptionKey, user.user_id);
        }
        // Password success clears any old login and creates a pending challenge only.
        await startSession(req, { pendingMfa });
        res.redirect('/mfa');
    });

    app.get('/mfa', requirePending, (req, res) => renderMfa(req, res));

    const mfaLimiter = rateLimit({ windowMs: attemptWindow, limit: 30,
        standardHeaders: 'draft-8', legacyHeaders: false });
    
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

            const mfa = await trx('user_mfa').where({ user_id: pending.userID }).first();
            const enrolling = !!pending.enrollmentSecret;
            if (pending.mfaEnrollment !== mfaEnrollmentId(mfa?.encrypted_secret)) return { restart: true };
            const windowOpen = mfa?.attempt_window_started_at &&
                now - new Date(mfa.attempt_window_started_at).getTime() < attemptWindow;
            const failures = windowOpen ? mfa.failed_attempts : 0;
            if (failures >= attemptLimit) return { limited: true };

            const hashes = mfa?.recovery_code_hashes || [];
            let matchedStep;
            let recoveryIndex = -1;
            if (/^[0-9]{6}$/.test(code)) {
                const secret = decryptSecret(pending.enrollmentSecret || mfa.encrypted_secret,
                    encryptionKey, pending.userID);
                // Accept the current step or one previous step for codes entered at the boundary.
                const match = await verify({ secret, token: code, epoch: Math.floor(Date.now() / 1000),
                    epochTolerance: [30, 0], afterTimeStep: mfa?.last_totp_step == null
                        ? undefined : Number(mfa.last_totp_step) });
                if (match.valid) matchedStep = match.timeStep;
            } else if (!enrolling && /^[0-9a-f]{32}$/i.test(code)) {
                recoveryIndex = hashes.indexOf(recoveryHash(code));
            }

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

    app.get('/forgot-password', (req, res) => {
        res.render('login/forgot-password', { requested: req.query.result === 'requested', csrfToken: csrfToken(req) });
    });

    const forgotPasswordLimiter = rateLimit({ windowMs: attemptWindow, limit: 8,
        standardHeaders: 'draft-8', legacyHeaders: false });
    app.post('/forgot-password', requireCsrf, forgotPasswordLimiter, async (req, res) => {
        const username = typeof req.body.username === 'string' ? req.body.username.trim() : '';
        if (username && username.length <= 50 && !/\p{Cc}/u.test(username)) {
            await database('users').where({ username, is_active: true }).whereNull('password_reset_requested_at')
                .update({ password_reset_requested_at: database.fn.now() });
        }
        // Return the same confirmation for unknown, inactive, and valid accounts.
        res.redirect(303, '/forgot-password?result=requested');
    });

    async function queuePasswordResetEmail(account) {
        const apiKey = env.RESEND_API_KEY?.trim();
        const baseUrl = env.APP_URL || (production ? 'https://solomonrc.org' : `http://localhost:${env.PORT || 3000}`);
        const link = URL.parse('/reset-password', baseUrl);
        if (!apiKey || !link || link.username || link.password ||
            !(link.protocol === 'https:' || (!production && link.protocol === 'http:'))) {
            return 503;
        }

        const payload = `${account.user_id}.${Date.now() + passwordResetLifetime}.${randomBytes(16).toString('base64url')}`;
        const token = `${payload}.${passwordResetSignature(sessionSecret, payload, account)}`;
        // Fragments stay out of request URLs and reverse-proxy access logs.
        link.hash = new URLSearchParams({ token }).toString();
        const accepted = await sendAccountEmail(emailFetch, apiKey, {
            email: account.email,
            subject: 'Reset your INTEX password',
            text: `Use this link to set a new INTEX password:\n\n${link.href}\n\nThe link expires in 15 minutes. If you did not request it, you can ignore this email.`,
        });
        return accepted ? 200 : 502;
    }

    app.get('/change-password', requireLogin, (req, res) => {
        if (req.query.result !== 'sent') return res.redirect('/dashboard');
        res.render('login/password-email', { error: null });
    });

    const passwordEmailLimiter = rateLimit({ windowMs: attemptWindow, limit: 3,
        keyGenerator: req => String(req.session.userID), standardHeaders: 'draft-8', legacyHeaders: false,
        message: 'Too many password reset emails requested. Wait 15 minutes before trying again.' });
    app.post('/change-password', requireLogin, requireCsrf, passwordEmailLimiter, async (req, res) => {
        const account = await database('users').where({ user_id: req.session.userID, is_active: true })
            .first('user_id', 'email', 'password_hash');
        if (!account || passwordVersion(account.password_hash) !== req.session.passwordVersion) return loginRequired(req, res);

        const status = await queuePasswordResetEmail(account);
        if (status !== 200) {
            const error = status === 503 ? 'Password reset email is unavailable.' : 'Could not queue the password reset email. Please try again.';
            return res.status(status).render('login/password-email', { error });
        }
        res.redirect(303, '/change-password?result=sent');
    });

    app.use('/reset-password', (_req, res, next) => {
        res.set('Referrer-Policy', 'no-referrer');
        next();
    });

    function renderPasswordReset(req, res, { status = 200, token = '', error = null, showForm = true } = {}) {
        res.status(status).render('login/reset-password', { token, error, showForm, csrfToken: csrfToken(req) });
    }

    app.get('/reset-password', (req, res) => renderPasswordReset(req, res));

    const passwordResetLimiter = rateLimit({ windowMs: attemptWindow, limit: 30,
        standardHeaders: 'draft-8', legacyHeaders: false });
    app.post('/reset-password', requireCsrf, passwordResetLimiter, async (req, res, next) => {
        const { token, password, password_confirmation } = req.body;
        const match = typeof token === 'string' && /^([1-9]\d{0,9})\.(\d{13})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/.exec(token);
        const invalidLink = () => renderPasswordReset(req, res, { status: 400, showForm: false,
            error: 'This password reset link is invalid, expired, or already used.' });
        if (!match || !validStaffId(match[1]) || Number(match[2]) <= Date.now()) return invalidLink();
        const [, userID, expires, nonce, signature] = match;
        if (typeof password !== 'string' || [...password].length < 15 || Buffer.byteLength(password) > 72 ||
            password !== password_confirmation) {
            return renderPasswordReset(req, res, { status: 400, token,
                error: 'Use matching passwords with at least 15 characters and at most 72 bytes.' });
        }

        const result = await database.transaction(async trx => {
            const account = await trx('users').where({ user_id: userID, is_active: true })
                .forUpdate().first('email', 'password_hash');
            if (!account || Number(expires) <= Date.now()) return 'invalid';
            const expected = passwordResetSignature(sessionSecret, `${userID}.${expires}.${nonce}`, account);
            if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return 'invalid';
            if (await bcrypt.compare(password, account.password_hash)) return 'same';

            // Changing the hash invalidates this link and all other links issued for the old password.
            await trx('users').where({ user_id: userID }).update({ password_hash: await bcrypt.hash(password, 12),
                password_reset_requested_at: null, updated_at: trx.fn.now() });
            return 'changed';
        });
        if (result === 'invalid') return invalidLink();
        if (result === 'same') {
            return renderPasswordReset(req, res, { status: 400, token, error: 'Choose a password different from your current one.' });
        }
        req.session.destroy(error => {
            if (error) return next(error);
            res.clearCookie(cookieName, cookieOptions);
            res.redirect(303, '/login?result=password-changed');
        });
    });

    app.get('/dashboard', requireLogin, (_req, res, next) => {
        if (fieldRoles.includes(res.locals.user.role_name.toLowerCase())) return res.redirect('/field/');
        if (['editor', 'viewer'].includes(res.locals.user.role_name.toLowerCase())) {
            return res.redirect('/admin/content-editor');
        }
        next();
    }, requireStaff, async (req, res) => {
        const [fieldReviews, inquiries, passwordResets] = await Promise.all([
            pendingFieldReviews().count('* as total').first(),
            // An inquiry remains unreviewed until its CRM record moves past its initial status.
            database('inquiries').leftJoin('crm', 'crm.inquiry_id', 'inquiries.inquiry_id')
                .whereRaw("lower(btrim(coalesce(crm.status, ''))) in (?, ?, ?)", ['', 'new', 'pending'])
                .count('* as total').first(),
            database('users').where({ is_active: true }).whereNotNull('password_reset_requested_at')
                .count('* as total').first(),
        ]);
        res.render('admin/dashboard', {
            pendingFieldEntries: Number(fieldReviews.total),
            pendingInquiries: Number(inquiries.total),
            pendingPasswordResets: Number(passwordResets.total),
            csrfToken: csrfToken(req),
        });
    });

    function inquiriesWithCrm() {
        return database('inquiries as i').leftJoin('crm as c', 'c.inquiry_id', 'i.inquiry_id');
    }

    function inquiryOwners(db = database) {
        return db('staff as s').join('users as u', 'u.username', 's.username')
            .join('roles as r', 'r.role_id', 'u.role_id')
            .where({ 's.is_active': true, 'u.is_active': true })
            .whereIn(db.raw('lower(r.role_name)'), staffRoles)
            .select('s.username', 's.first_name', 's.last_name', 'u.email').orderBy('s.username');
    }

    const inquiryWorkflow = createInquiryWorkflow({ database, env, emailFetch, openaiFetch, ownerQuery: inquiryOwners });
    app.locals.inquiryWorker = inquiryWorkflow.runOnce;

    function latestInquiryReview(db, id) {
        return db(reviewTable).where({ inquiry_id: id }).orderBy('review_id', 'desc').first();
    }

    app.get('/fih', async (req, res) => {
        res.render('public/fih');
    });

    app.get('/admin/inquiries', requireLogin, requireStaff, async (req, res) => {
        const page = Number(req.query.page || 1);
        if (!Number.isSafeInteger(page) || page < 1 || page > 100000) return res.sendStatus(400);
        const size = 50;
        const rows = await inquiriesWithCrm()
            .select('i.inquiry_id', 'i.inquiry_type', 'i.first_name', 'i.last_name', 'i.email',
                database.raw('i.submission_date::text as submission_date'), 'c.status', 'c.assigned_staff_username', database.raw(overdueSql + ' as overdue'))
            .orderBy('i.inquiry_id', 'desc').limit(size + 1).offset((page - 1) * size);
        const { rows: [overrides] = [] } = await inquiryWorkflow.available() ? await database.raw(`
            SELECT count(*) FILTER (WHERE decision.value IN ('modify', 'reject'))::integer AS changed,
                   count(*)::integer AS reviewed
            FROM (SELECT DISTINCT ON (inquiry_id) decisions FROM inquiry_triage_reviews
                  WHERE compared_to_ai ORDER BY inquiry_id, review_id DESC) AS latest
            CROSS JOIN LATERAL jsonb_each_text(latest.decisions) AS decision`) : {};
        res.render('admin/inquiries', { inquiries: rows.slice(0, size), page, hasNext: rows.length > size,
            inquiryStatus, inquiryTypes, overrides, csrfToken: csrfToken(req) });
    });

    app.get('/admin/inquiries/:id', requireLogin, requireStaff, async (req, res) => {
        const id = req.params.id;
        if (!validBigintId(id)) return res.sendStatus(404);
        const inquiry = await inquiriesWithCrm().where('i.inquiry_id', id)
            .first('i.*', database.raw('i.submission_date::text as received_date'), 'c.status', 'c.assigned_staff_username', 'c.internal_notes',
                database.raw(overdueSql + ' as overdue'));
        if (!inquiry) return res.sendStatus(404);
        const [owners, pillars, support] = await Promise.all([
            inquiryOwners(),
            database('inquiry_pillars as ip').join('pillars as p', 'p.pillar_id', 'ip.pillar_id')
                .where('ip.inquiry_id', id).orderBy('p.name').pluck('p.name'),
            database('inquiry_support_types').where({ inquiry_id: id }).orderBy('support_type').pluck('support_type'),
        ]);
        const ready = await inquiryWorkflow.available();
        const [triage, review, emails] = ready ? await Promise.all([
            database(triageTable).where({ inquiry_id: id }).first(), latestInquiryReview(database, id),
            database(emailTable).where({ inquiry_id: id }).orderBy('created_at', 'desc').limit(20)
                .select('kind', 'state', 'provider_event', 'last_error', 'approved_by', 'created_at', 'review_id'),
        ]) : [null, null, []];
        res.render('admin/inquiry-detail', { inquiry, owners, pillars, support, inquiryTypes,
            inquiryStatuses, inquiryStatus, result: req.query.result, csrfToken: csrfToken(req),
            ready, triage, review, emails, triageFields,
            aiConfigured: Boolean(inquiryWorkflow.settings().key && inquiryWorkflow.settings().valid),
            emailConfigured: Boolean(inquiryWorkflow.apiKey() && isEmail(inquiry.email) && inquiry.consent_to_be_contacted),
        });
    });

    app.post('/admin/inquiries/:id', requireLogin, requireStaff, requireCsrf, async (req, res) => {
        const id = req.params.id;
        if (!validBigintId(id)) return res.sendStatus(404);
        const { status, owner, notes } = req.body || {};
        const internalNotes = formText(notes, 4000);
        if (!inquiryStatuses.includes(status) || typeof owner !== 'string' || owner.length > 50 ||
            typeof notes !== 'string' || internalNotes.length > 4000 || /\p{Cc}/u.test(internalNotes.replace(/[\r\n\t]/g, ''))) {
            return res.status(400).send('Choose a valid status and owner, and keep notes to 4,000 characters.');
        }
        const result = await database.transaction(async trx => {
            const inquiry = await trx('inquiries').where({ inquiry_id: id }).forUpdate().first('inquiry_id');
            if (!inquiry) return 404;
            const current = await trx('crm').where({ inquiry_id: id }).first('assigned_staff_username');
            const ownerChanged = owner !== (current?.assigned_staff_username || '');
            const assignee = ownerChanged && owner ? await inquiryOwners(trx).where('s.username', owner).first() : null;
            if (ownerChanged && owner && !assignee) return 400;
            await trx('crm').insert({
                inquiry_id: id, status, assigned_staff_username: owner || null, internal_notes: internalNotes || null,
            }).onConflict('inquiry_id').merge(['status', 'assigned_staff_username', 'internal_notes']);
            if (ownerChanged && await inquiryWorkflow.available(trx)) {
                await trx(emailTable).where({ inquiry_id: id, state: 'queued' }).whereIn('kind', ['assignment', 'reminder'])
                    .where('attempts', 0).update({ state: 'canceled', last_error: 'staff_assignment_changed' });
                if (assignee) await inquiryWorkflow.notifyOwner(trx, id, assignee, 'assignment');
            }
            return 303;
        });
        if (result === 404) return res.sendStatus(404);
        if (result === 400) return res.status(400).send('Choose an active staff account as the owner.');
        return res.redirect(303, `/admin/inquiries/${id}?result=saved`);
    });

    app.post('/admin/inquiries/:id/:action', requireLogin, requireStaff, requireCsrf, async (req, res) => {
        const { id, action } = req.params;
        if (!validBigintId(id) || !['assess', 'review', 'send-response', 'record-response'].includes(action)) return res.sendStatus(404);
        if (!await inquiryWorkflow.available()) return res.status(503).send('Inquiry triage tables are unavailable.');
        const result = await database.transaction(async trx => {
            const inquiry = await trx('inquiries').where({ inquiry_id: id }).forUpdate()
                .first('email', 'consent_to_be_contacted');
            if (!inquiry) return 404;
            const actor = res.locals.user.username;
            if (action === 'assess') {
                const config = inquiryWorkflow.settings();
                if (!config.key || !config.valid) return 503;
                await trx(triageTable).insert({ inquiry_id: id }).onConflict('inquiry_id').ignore();
                await trx(triageTable).where({ inquiry_id: id, state: 'failed' }).update({
                    state: 'queued', attempts: 0, last_error: null, run_after: trx.fn.now(),
                });
                return 'assessment-queued';
            }
            if (action === 'record-response') {
                await markContacted(trx, id);
                return 'response-recorded';
            }
            const review = await latestInquiryReview(trx, id);
            if ((review ? String(review.review_id) : '') !== req.body?.review_id) return 409;
            if (action === 'review') {
                const record = await trx(triageTable).where({ inquiry_id: id, state: 'complete' }).first('suggestion');
                const recommendation = record?.suggestion || null;
                if (String(Boolean(recommendation)) !== req.body?.has_suggestion) return 409;
                const reviewed = reviewValues(req.body, recommendation);
                if (!reviewed) return 400;
                await trx(reviewTable).insert({
                    inquiry_id: id, reviewed_by: actor, compared_to_ai: Boolean(recommendation),
                    decisions: reviewed.decisions, approved_values: reviewed.values,
                });
                return req.body.review_mode === 'approve-all' ? 'recommendations-approved' : 'review-saved';
            }
            if (!inquiryWorkflow.apiKey()) return 503;
            const draft = review?.approved_values?.draft;
            if (!draft || req.body?.confirm !== 'yes' || inquiry.consent_to_be_contacted !== true || !isEmail(inquiry.email)) return 400;
            const fingerprint = createHash('sha256').update(draft).digest('hex');
            const sent = await enqueueEmail(trx, {
                inquiryId: id, eventKey: `response:${id}:${fingerprint}`, kind: 'response', recipient: inquiry.email,
                subject: 'Re: Your inquiry to Solomon Rise & Care Association', body: draft, approver: actor,
                reviewId: review.review_id,
            });
            return sent ? 'email-queued' : 'email-already-queued';
        });
        if (typeof result === 'number') return res.status(result).send({
            400: 'Check the review selections, edited values, and confirmation before submitting.',
            404: 'Inquiry not found.',
            409: 'The inquiry review has changed. Reload it before continuing.',
            503: 'The required service is unavailable. You can still review this inquiry manually.',
        }[result]);
        res.redirect(303, `/admin/inquiries/${id}?result=${result}`);
    });

    function canPublishContent(user) {
        return ['admin', 'editor'].includes(user?.role_name?.toLowerCase());
    }

    function contentPermissions(user) {
        const role = user.role_name.toLowerCase();
        const canPublish = canPublishContent(user);
        const canEdit = canPublish
            || (fieldRoles.includes(role) && user.can_edit_content === true);
        return { canEdit, canPublish, canView: canEdit || role === 'viewer' };
    }

    function requireContentView(_req, res, next) {
        if (!contentPermissions(res.locals.user).canView) return res.sendStatus(403);
        next();
    }

    function requireAdmin(_req, res, next) {
        if (res.locals.user.role_name.toLowerCase() !== 'admin') return res.sendStatus(403);
        next();
    }

    function lockActiveAdmin(trx, userID) {
        return trx('users').join('roles', 'roles.role_id', 'users.role_id')
            .where({ 'users.user_id': userID, 'users.is_active': true })
            .whereRaw("lower(roles.role_name) = 'admin'").forShare().first('users.user_id');
    }

    const businessContentKey = (id) => ({
        page_url: `/impact-map/business/${id}`,
        content_section: 'business_description',
    });

    const aboutContentKey = { page_url: '/about', content_section: 'about_page' };

    function lockContentActor(trx, userID) {
        return trx('users').join('roles', 'roles.role_id', 'users.role_id')
            .join('staff', 'staff.username', 'users.username')
            .where({ 'users.user_id': userID, 'users.is_active': true, 'staff.is_active': true })
            .forShare().first('users.username', 'roles.role_name', 'users.can_edit_content');
    }

    function validDraftId(id) {
        return typeof id === 'string' && /^[1-9][0-9]{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n;
    }

    async function saveContentDraft(trx, key, pageName, body, username) {
        const versions = () => trx('public_content').where(key);
        const latest = await versions().orderBy('content_version', 'desc', 'last').first('content_version');
        await versions().where('publication_status', 'draft').update({ publication_status: 'archived' });
        await trx('public_content').insert({
            ...key, page_name: pageName, content_body: body,
            content_version: (latest?.content_version || 0) + 1, publication_status: 'draft',
            last_edited_by_username: username, last_edited_at: trx.fn.now(),
        });
    }

    async function publishContentDraft(trx, key, draftId) {
        const versions = () => trx('public_content').where(key);
        const draft = await versions().where({ public_content_id: draftId, publication_status: 'draft' }).first();
        if (!draft) return null;
        const previous = await versions().where('publication_status', 'published').first('content_body');
        await versions().where('publication_status', 'published').update({ publication_status: 'archived' });
        await versions().where({ public_content_id: draftId }).update({
            publication_status: 'published', published_date: trx.raw('CURRENT_DATE'),
        });
        return { draft, previous };
    }

    app.get('/admin/content-editor/about', requireLogin, requireContentView, async (req, res) => {
        const versions = () => database('public_content').where(aboutContentKey);
        const [draft, published, history] = await Promise.all([
            versions().where('publication_status', 'draft').first(),
            versions().where('publication_status', 'published').first(),
            versions().whereNotNull('published_date').orderBy('content_version', 'desc').limit(20),
        ]);
        res.render('admin/about-content-editor', {
            draft, published, history,
            fields: JSON.parse((draft || published)?.content_body ?? '{}'),
            csrfToken: csrfToken(req),
            ...contentPermissions(res.locals.user),
        });
    });

    app.post('/admin/content-editor/about', requireLogin, requireCsrf, async (req, res) => {
        const { action, draftId } = req.body;
        const allowed = user => action === 'publish' ? canPublishContent(user) : contentPermissions(user).canEdit;
        if (!allowed(res.locals.user)) return res.sendStatus(403);
        if (action !== 'save' && action !== 'publish') return res.sendStatus(400);
        const { heading, intro, story } = req.body;
        const fields = [heading, intro, story];
        if (action === 'save' && !fields.every(field =>
            typeof field === 'string' && field.trim().length > 0 && field.trim().length <= 2000)) {
            return res.status(400).send('Enter a heading, introduction, and story of up to 2000 characters each.');
        }
        if (action === 'publish' && !validDraftId(draftId)) return res.status(400).send('Invalid draft.');

        const status = await database.transaction(async trx => {
            const actor = await lockContentActor(trx, req.session.userID);
            if (!actor || !allowed(actor)) return 403;
            await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', [
                aboutContentKey.page_url, aboutContentKey.content_section,
            ]);

            if (action === 'save') {
                const body = JSON.stringify({ heading: heading.trim(), intro: intro.trim(), story: story.trim() });
                await saveContentDraft(trx, aboutContentKey, 'About', body, actor.username);
                return 303;
            }

            const result = await publishContentDraft(trx, aboutContentKey, draftId);
            if (!result) return 409;
            await trx('audit_history').insert({
                staff_username: actor.username, action: 'publish', affected_table: 'public_content',
                affected_record_key: String(result.draft.public_content_id), affected_field: 'content_body',
                previous_value: result.previous?.content_body ?? null, new_value: result.draft.content_body,
                timestamp: trx.fn.now(),
            });
            return 303;
        });

        if (status !== 303) return res.sendStatus(status);
        res.redirect(303, '/admin/content-editor/about');
    });

    app.get('/admin/content-editor', requireLogin, requireContentView, async (req, res) => {
        const businesses = await database('business').orderBy('name').select('business_id', 'name');
        const selectedId = req.query.business || String(businesses[0]?.business_id || '');
        const business = businesses.find(item => String(item.business_id) === selectedId);
        const history = business ? await database('public_content')
            .where(businessContentKey(business.business_id))
            .orderBy('content_version', 'desc').limit(20)
            .select('public_content_id', 'content_body', 'content_version', 'publication_status') : [];
        const profile = business ? await database('business').where({ business_id: business.business_id }).first('description') : null;
        res.render('admin/content-editor', {
            businesses, business, history, profile, csrfToken: csrfToken(req),
            ...contentPermissions(res.locals.user),
        });
    });

    app.post('/admin/content-editor/:id', requireLogin, requireCsrf, async (req, res) => {
        const { action, draftId } = req.body;
        const allowed = user => action === 'publish' ? canPublishContent(user) : contentPermissions(user).canEdit;
        if (!allowed(res.locals.user)) return res.sendStatus(403);
        if (!/^[1-9][0-9]{0,17}$/.test(req.params.id)) return res.sendStatus(404);
        const description = typeof req.body.description === 'string' ? req.body.description.trim() : '';
        if (action === 'save' ? !description || description.length > 2000
            : action !== 'publish' || !validDraftId(draftId)) {
            return res.status(400).send('Invalid description or draft.');
        }

        const status = await database.transaction(async trx => {
            // Check current authorization under lock before making any content or audit changes.
            const actor = await lockContentActor(trx, req.session.userID);
            if (!actor || !allowed(actor)) return 403;
            const business = await trx('business').where({ business_id: req.params.id }).forUpdate().first();
            if (!business) return 404;

            const key = businessContentKey(business.business_id);
            if (action === 'save') {
                await saveContentDraft(trx, key, business.name, description, actor.username);
                return 303;
            }

            const result = await publishContentDraft(trx, key, draftId);
            if (!result) return 409;
            const { draft } = result;
            await trx('business').where({ business_id: business.business_id }).update({ description: draft.content_body });
            await trx('audit_history').insert({
                staff_username: actor.username, action: 'publish', affected_table: 'business',
                affected_record_key: String(business.business_id), affected_field: 'description',
                previous_value: business.description, new_value: draft.content_body, timestamp: trx.fn.now(),
            });
            return 303;
        });

        if (status !== 303) return res.sendStatus(status);
        res.redirect(303, `/admin/content-editor?business=${req.params.id}`);
    });

    app.get('/admin/editor-access', requireLogin, requireAdmin, async (req, res) => {
        const accounts = await database('users').join('roles', 'roles.role_id', 'users.role_id')
            .where('users.is_active', true)
            .whereIn(database.raw('lower(roles.role_name)'), fieldRoles)
            .orderBy('users.username')
            .select('users.user_id', 'users.username',
                'users.can_edit_content');
        res.render('admin/editor-access', { accounts, csrfToken: csrfToken(req) });
    });

    app.post('/admin/editor-access/:id', requireLogin, requireAdmin, requireCsrf, async (req, res) => {
        if (!/^[1-9][0-9]{0,9}$/.test(req.params.id) || Number(req.params.id) > 2147483647
            || !['grant', 'revoke'].includes(req.body.action)) return res.sendStatus(400);
        const changed = await database.transaction(async trx => {
            if (!await lockActiveAdmin(trx, req.session.userID)) return false;
            const account = await trx('users').join('roles', 'roles.role_id', 'users.role_id')
                .where({ 'users.user_id': req.params.id, 'users.is_active': true })
                .whereIn(trx.raw('lower(roles.role_name)'), fieldRoles).forUpdate().first('users.user_id');
            if (!account) return false;
            await trx('users').where({ user_id: account.user_id })
                .update({ can_edit_content: req.body.action === 'grant' });
            return true;
        });
        if (!changed) return res.sendStatus(403);
        res.redirect(303, '/admin/editor-access');
    });

    function staffAccountRoles() {
        return database('roles').orderBy('role_name').select('role_id', 'role_name');
    }

    function staffAccount(id) {
        return database('users').where({ user_id: id })
            .first('user_id', 'username', 'first_name', 'last_name', 'email', 'role_id', 'is_active');
    }

    async function lockStaffAccount(trx, adminID, targetID) {
        // Lock both accounts in ID order so two administrators cannot remove each other's access at once.
        const accounts = await trx('users').join('roles', 'roles.role_id', 'users.role_id')
            .whereIn('users.user_id', [adminID, targetID]).orderBy('users.user_id').forUpdate('users')
            .select('users.user_id', 'users.username', 'users.role_id', 'users.is_active', 'roles.role_name');
        const admin = accounts.find(account => account.user_id === adminID);
        if (!admin?.is_active || admin.role_name.toLowerCase() !== 'admin') return { status: 403 };
        const target = accounts.find(account => account.user_id === targetID);
        return target ? { target } : { status: 404 };
    }

    async function renderStaffList(req, res, role, result, status = 200) {
        const accounts = database('users').join('roles', 'roles.role_id', 'users.role_id')
            .leftJoin('user_mfa', 'user_mfa.user_id', 'users.user_id')
            .orderBy(['users.last_name', 'users.first_name', 'users.user_id'])
            .select('users.user_id', 'users.first_name', 'users.last_name', 'users.email', 'users.is_active', 'roles.role_name',
                'users.password_reset_requested_at', database.raw('user_mfa.encrypted_secret IS NOT NULL AS mfa_enabled'));
        if (role) accounts.where('users.role_id', role);
        res.status(status).render('admin/staff-list', { accounts: await accounts, roles: await staffAccountRoles(),
            role, result, csrfToken: csrfToken(req) });
    }

    app.get('/staff', requireLogin, requireAdmin, (req, res) => {
        const role = req.query.role ?? '';
        if (role !== '' && !validStaffId(role)) return res.sendStatus(400);
        return renderStaffList(req, res, role, req.query.result);
    });

    app.post('/staff/:id/send-password-reset', requireLogin, requireAdmin, requireCsrf, async (req, res) => {
        if (!validStaffId(req.params.id)) return res.sendStatus(404);
        const role = validStaffId(req.body.role) ? req.body.role : '';
        const status = await database.transaction(async trx => {
            const { target, status } = await lockStaffAccount(trx, req.session.userID, Number(req.params.id));
            if (status) return status;
            const account = await trx('users').where({ user_id: target.user_id, is_active: true })
                .whereNotNull('password_reset_requested_at').first('user_id', 'email', 'password_hash');
            if (!account) return 409;
            const emailStatus = await queuePasswordResetEmail(account);
            if (emailStatus !== 200) return emailStatus;

            // The locked row prevents a second admin from sending the same pending request.
            await trx('users').where({ user_id: account.user_id }).update({ password_reset_requested_at: null });
            return 200;
        });
        if (status === 403 || status === 404) return res.sendStatus(status);
        if (status === 409) return renderStaffList(req, res, role, 'reset-request-unavailable', status);
        if (status !== 200) return renderStaffList(req, res, role, 'reset-email-failed', status);

        const query = new URLSearchParams({ result: 'reset-email-sent' });
        if (role) query.set('role', role);
        res.redirect(303, `/staff?${query}`);
    });

    async function renderStaffAccounts(req, res, status = 200, error = null, form = {}) {
        const roles = await staffAccountRoles();
        res.status(status).render('admin/staff-accounts', {
            roles, error, form, result: req.query.result, csrfToken: csrfToken(req),
        });
    }

    function insertStaffProfile(trx, { username, first_name, last_name, email }) {
        return trx('staff').insert({ username, first_name, last_name, email, is_active: true,
            created_at: trx.fn.now(), updated_at: trx.fn.now() });
    }

    app.get('/staff/create', requireLogin, requireAdmin, (req, res) => renderStaffAccounts(req, res));
    app.get('/admin/staff-accounts', requireLogin, requireAdmin, (_req, res) => res.redirect('/staff'));

    app.post('/staff/create', requireLogin, requireAdmin, requireCsrf, async (req, res) => {
        const form = staffFormValues(req.body, ['username', 'first_name', 'last_name', 'email', 'role_id']);
        form.username = form.username.toLowerCase();
        const { username, first_name, last_name, email, role_id } = form;

        if (!/^[a-z0-9][a-z0-9._-]{0,49}$/.test(username) || !validStaffDetails(form)) {
            return renderStaffAccounts(req, res, 400, 'Enter a valid name, username, email, and role.', form);
        }
        if (!env.RESEND_API_KEY?.trim()) {
            return renderStaffAccounts(req, res, 503, 'Account email is unavailable. Configure Resend before creating an account.', form);
        }

        try {
            const status = await database.transaction(async (trx) => {
                if (!await lockActiveAdmin(trx, req.session.userID)) return 403;
                const role = await trx('roles').where({ role_id }).forShare().first('role_id');
                if (!role) return 400;
                const duplicate = await trx('users').whereRaw('lower(username) = ?', [username])
                    .orWhereRaw('lower(email) = ?', [email]).first('user_id');
                if (duplicate) return 409;

                const profile = { username, first_name, last_name, email };
                const password = randomBytes(24).toString('base64url');
                const password_hash = await bcrypt.hash(password, 12);
                await trx('users').insert({ ...profile, role_id: role.role_id, password_hash });
                await insertStaffProfile(trx, profile);

                // Roll back both inserts unless Resend confirms it accepted the email.
                if (!await sendAccountEmail(emailFetch, env.RESEND_API_KEY.trim(), {
                    email,
                    subject: 'Your INTEX account',
                    text: `Your INTEX account is ready.\n\nUsername: ${username}\nPassword: ${password}\n\nYou’ll set up MFA when you first sign in.`,
                })) {
                    throw Object.assign(new Error('Account email was not confirmed'), { code: 'STAFF_EMAIL_FAILED' });
                }
                return 303;
            });
            if (status === 403) return res.sendStatus(403);
            if (status === 400) return renderStaffAccounts(req, res, 400, 'Choose an available role.', form);
            if (status === 409) return renderStaffAccounts(req, res, 409, 'That username or email is already in use.', form);
        } catch (error) {
            if (error.code === 'STAFF_EMAIL_FAILED') {
                return renderStaffAccounts(req, res, 502, 'Could not confirm that Resend accepted the email. The account was not created. Check Resend and retry.', form);
            }
            if (error.code !== '23505') throw error;
            return renderStaffAccounts(req, res, 409, 'That username or email is already in use.', form);
        }
        res.redirect(303, '/staff/create?result=created');
    });

    app.post('/staff/create/profile', requireLogin, requireAdmin, requireCsrf, async (req, res) => {
        const existing_username = typeof req.body.existing_username === 'string' ? req.body.existing_username.trim() : '';
        const form = { existing_username };
        if (!existing_username || existing_username.length > 50 || /\p{Cc}/u.test(existing_username)) {
            return renderStaffAccounts(req, res, 400, 'Enter the existing login’s username.', form);
        }

        try {
            const status = await database.transaction(async trx => {
                if (!await lockActiveAdmin(trx, req.session.userID)) return 403;
                const account = await trx('users').where({ username: existing_username, is_active: true })
                    .forShare().first('username', 'first_name', 'last_name', 'email');
                if (!account) return 404;
                await insertStaffProfile(trx, account);
                return 303;
            });
            if (status === 403) return res.sendStatus(403);
            if (status === 404) return renderStaffAccounts(req, res, 404, 'No active login matched that username.', form);
        } catch (error) {
            if (error.code !== '23505') throw error;
            return renderStaffAccounts(req, res, 409, 'This login already has a staff profile.', form);
        }
        res.redirect(303, '/staff/create?result=profile-added');
    });

    async function renderStaffEdit(req, res, account, form, status = 200, error = null) {
        res.status(status).render('admin/staff-edit', { account, form, error, roles: await staffAccountRoles(),
            csrfToken: csrfToken(req) });
    }

    app.get('/staff/:id/edit', requireLogin, requireAdmin, async (req, res) => {
        const account = validStaffId(req.params.id) && await staffAccount(req.params.id);
        if (!account) return res.sendStatus(404);
        return renderStaffEdit(req, res, account, { ...account, is_active: String(account.is_active) });
    });

    app.post('/staff/:id/edit', requireLogin, requireAdmin, requireCsrf, async (req, res) => {
        const account = validStaffId(req.params.id) && await staffAccount(req.params.id);
        if (!account) return res.sendStatus(404);
        const form = staffFormValues(req.body, ['first_name', 'last_name', 'email', 'role_id', 'is_active']);
        if (!validStaffDetails(form) || !['true', 'false'].includes(form.is_active)) {
            return renderStaffEdit(req, res, account, form, 400, 'Enter a valid name, email, role, and account status.');
        }
        const { first_name, last_name, email } = form;
        const role_id = Number(form.role_id);
        const is_active = form.is_active === 'true';
        try {
            const status = await database.transaction(async trx => {
                const { target, status } = await lockStaffAccount(trx, req.session.userID, account.user_id);
                if (status) return status;
                if (target.user_id === req.session.userID && (target.role_id !== role_id || !is_active)) return 403;
                if (!await trx('roles').where({ role_id }).forShare().first('role_id')) return 400;
                const duplicate = await trx('users').whereNot('user_id', target.user_id)
                    .whereRaw('lower(email) = ?', [email]).first('user_id');
                if (duplicate) return 409;

                const details = { first_name, last_name, email, updated_at: trx.fn.now() };
                const permissions = target.role_id !== role_id ? { can_edit_content: false } : {};
                await trx('users').where({ user_id: target.user_id }).update({ ...details, role_id, is_active, ...permissions });
                if (target.username) await trx('staff').where({ username: target.username }).update(details);
                return 303;
            });
            if (status === 400) return renderStaffEdit(req, res, account, form, 400, 'Choose an available role.');
            if (status === 409) return renderStaffEdit(req, res, account, form, 409, 'That email is already in use.');
            if (status !== 303) return res.sendStatus(status);
        } catch (error) {
            if (error.code !== '23505') throw error;
            return renderStaffEdit(req, res, account, form, 409, 'That email is already in use.');
        }
        res.redirect(303, '/staff?result=updated');
    });

    app.get('/staff/:id/:action', requireLogin, requireAdmin, async (req, res) => {
        const { id, action } = req.params;
        if (!['reset-mfa', 'delete'].includes(action) || !validStaffId(id)) return res.sendStatus(404);
        const account = await staffAccount(id);
        if (!account) return res.sendStatus(404);
        if (action === 'delete' && account.user_id === req.session.userID) return res.sendStatus(403);
        res.render('admin/staff-confirm', { account, action, error: null, csrfToken: csrfToken(req) });
    });

    app.post('/staff/:id/:action', requireLogin, requireAdmin, requireCsrf, async (req, res) => {
        const { id, action } = req.params;
        if (!['reset-mfa', 'delete'].includes(action) || !validStaffId(id)) return res.sendStatus(404);
        try {
            const status = await database.transaction(async trx => {
                const { target, status } = await lockStaffAccount(trx, req.session.userID, Number(id));
                if (status) return status;
                if (action === 'reset-mfa') {
                    await trx('user_mfa').where({ user_id: target.user_id }).del();
                } else {
                    if (target.user_id === req.session.userID) return 403;
                    await trx('users').where({ user_id: target.user_id }).del();
                    if (target.username) await trx('staff').where({ username: target.username })
                        .update({ is_active: false, updated_at: trx.fn.now() });
                }
                return 303;
            });
            if (status !== 303) return res.sendStatus(status);
        } catch (error) {
            if (action !== 'delete' || error.code !== '23503') throw error;
            const account = await staffAccount(id);
            if (!account) return res.sendStatus(404);
            return res.status(409).render('admin/staff-confirm', { account, action, csrfToken: csrfToken(req),
                error: 'This account has linked records. Deactivate it from Edit to keep its history.' });
        }
        if (action === 'reset-mfa' && Number(id) === req.session.userID) {
            return req.session.destroy(error => error ? next(error) : res.redirect(303, '/login'));
        }
        res.redirect(303, action === 'reset-mfa' ? '/staff?result=mfa-reset' : '/staff?result=deleted');
    });

    app.get('/field', requireLogin, requireFieldAccess, (req, res) => {
        if (req.path !== '/field/') return res.redirect('/field/');
        res.render('field/index', { csrfToken: csrfToken(req) });
    });

    app.get('/field/new-visit', requireLogin, requireFieldAccess, (_req, res) => {
        res.render('field/new-visit');
    });

    app.get('/field/business-report', requireLogin, requireFieldAccess, (_req, res) => {
        res.render('field/business-report');
    });

    app.get('/field/sync-status', requireLogin, requireFieldAccess, (_req, res) => {
        res.render('field/sync-status');
    });

    app.get('/field/sync-conflict', requireLogin, requireFieldAccess, (_req, res) => {
        res.render('field/sync-conflict');
    });

    // Hold shared locks until commit so a deactivation or role change cannot
    // race the write. The domain tables reference staff, while MFA uses users.
    async function fieldAuthor(trx, userID, roles) {
        const user = await trx('users').join('roles', 'roles.role_id', 'users.role_id')
            .join('staff', 'staff.username', 'users.username')
            .where({ 'users.user_id': userID, 'users.is_active': true, 'staff.is_active': true })
            .forShare().first('users.username', 'roles.role_name');
        if (!user || !roles.includes(user.role_name.toLowerCase())) {
            throw problem(403, 'An active staff profile with field access is required. Contact your administrator.');
        }
        return user;
    }

    function requireVaultOwner(req, res, next) {
        if (req.get('X-Field-Account') !== String(res.locals.user.user_id)) {
            return res.status(403).json({ error: 'Sign in with the account that owns this offline vault.', signIn: true });
        }
        next();
    }

    app.get('/field/api/references', requireLogin, requireFieldAccess, requireVaultOwner, async (req, res) => {
        const references = await database.transaction(async trx => {
            await fieldAuthor(trx, req.session.userID, allowedFieldRoles);
            // Field access is role-wide in the existing schema. Send only picker fields.
            const projects = await trx('projects').orderBy('project_name').orderBy('project_id')
                .select('project_id as id', 'project_name as name');
            const businesses = await trx('business').orderBy('name').orderBy('business_id')
                .select('business_id as id', 'name');
            return { projects, businesses };
        });
        res.json({ ...references, accountId: String(req.session.userID), csrfToken: csrfToken(req) });
    });

    const syncLimiter = rateLimit({ windowMs: 60000, limit: 120,
        keyGenerator: req => String(req.session.userID), standardHeaders: 'draft-8', legacyHeaders: false,
        message: { error: 'Too many submissions. Wait a minute and retry.' } });
    app.put('/field/api/entries/:id', requireLogin, requireFieldAccess, requireVaultOwner, syncLimiter,
        (req, res, next) => {
            if (!req.session.csrfToken || req.get('X-CSRF-Token') !== req.session.csrfToken) {
                return res.status(403).json({ error: 'Your session changed. Sign in again and retry.', signIn: true });
            }
            if (!uuid.test(req.params.id)) throw problem(422, 'Invalid draft identifier.');
            if (!req.is('application/json')) throw problem(415, 'Send the entry as JSON.');
            next();
        }, express.json({ limit: '820kb' }), async (req, res) => {
            const { entry, photos, hash } = submission(req.body);
            const id = req.params.id;
            const result = await database.transaction(async trx => {
                const author = await fieldAuthor(trx, req.session.userID, allowedFieldRoles);
                async function previousReceipt() {
                    const saved = await trx('field_entries').where({ client_uuid: id }).first('*', trx.raw('date::text as date'));
                    if (!saved) return null;
                    if (saved.sync_user_id !== req.session.userID) throw problem(409, 'This draft identifier is already in use. Contact your administrator.');
                    const receipt = { id, fieldEntryId: saved.field_entry_id, syncedAt: saved.synced_at };
                    if (saved.submission_hash === hash) return { status: 200, receipt };
                    const stored = {};
                    for (const key of ['entry_type', 'project_id', 'business_id', 'date', 'location', 'note',
                        'people_served', 'employee_count', 'monthly_revenue', 'hours_worked', 'latitude', 'longitude',
                        'consent_recorded', 'review_status']) stored[key] = saved[key];
                    const links = await trx('field_entry_photos').where({ field_entry_id: saved.field_entry_id })
                        .join('media', 'media.media_id', 'field_entry_photos.media_id').orderBy('file_name').pluck('file_name');
                    return { status: 409, receipt: { error: 'A different version of this entry is already saved.',
                        saved: { ...receipt, entry: stored, photos: links } } };
                }
                const previous = await previousReceipt();
                if (previous) return previous;
                const project = entry.project_id != null;
                const reference = project
                    ? await trx('projects').where({ project_id: entry.project_id }).forShare().first('pillar_id')
                    : await trx('business').where({ business_id: entry.business_id }).forShare().first('business_id');
                if (!reference) throw problem(422, 'The selected ' + (project ? 'project' : 'business') + ' is unavailable. Edit the draft and select a current reference.');

                const [created] = await trx('field_entries').insert({ ...entry, pillar_id: reference.pillar_id ?? null,
                    client_uuid: id, sync_user_id: req.session.userID, submission_hash: hash,
                    recorded_by_username: author.username, review_status: 'pending', record_version: 1,
                    last_modified: trx.fn.now(), synced_at: trx.fn.now() })
                    .onConflict('client_uuid').ignore().returning(['field_entry_id', 'synced_at']);
                // A concurrent retry may have committed while this INSERT waited.
                if (!created) return previousReceipt();
                for (const photo of photos) {
                    const [media] = await trx('media').insert({
                        file_name: photo.id + '.jpg', file_type: 'image/jpeg', photo_bytes: photo.bytes,
                        file_location: '/admin/field-review/photos/' + id + '/' + photo.id,
                        uploaded_by_username: author.username, uploaded_at: trx.fn.now(),
                        consent_status: 'pending', publication_status: 'unpublished',
                    }).returning('media_id');
                    await trx('field_entry_photos').insert({ field_entry_id: created.field_entry_id, media_id: media.media_id });
                }
                return { status: 201, receipt: { id, fieldEntryId: created.field_entry_id, syncedAt: created.synced_at } };
            });
            res.status(result.status).json(result.receipt);
        });

    function pendingFieldReviews() {
        return database('field_entries as e').where({ 'e.review_status': 'pending' }).whereNotNull('e.client_uuid');
    }

    app.get('/admin/field-review', requireLogin, requireStaff, async (req, res) => {
        await fieldAuthor(database, req.session.userID, staffRoles);
        const entries = await pendingFieldReviews().leftJoin('projects as p', 'p.project_id', 'e.project_id')
            .leftJoin('business as b', 'b.business_id', 'e.business_id')
            .orderBy('e.synced_at').limit(50)
            .select('e.*', 'p.project_name', 'b.name as business_name').column(database.raw('e.date::text as entry_date'));
        const photos = await database('field_entry_photos as f').join('media as m', 'm.media_id', 'f.media_id')
            .whereIn('f.field_entry_id', entries.map(e => e.field_entry_id)).whereNotNull('m.photo_bytes')
            .select('f.field_entry_id', 'm.media_id', 'm.file_name');
        res.render('admin/field-review', {
            entries, photos, csrfToken: csrfToken(req), canManagePhotoConsent: canPublishContent(res.locals.user),
        });
    });

    app.get('/admin/field-review/photos/:entry/:photo', requireLogin, requireStaff, async (req, res) => {
        if (!uuid.test(req.params.entry) || !uuid.test(req.params.photo)) return res.sendStatus(404);
        await fieldAuthor(database, req.session.userID, staffRoles);
        const photo = await database('media as m').join('field_entry_photos as f', 'f.media_id', 'm.media_id')
            .join('field_entries as e', 'e.field_entry_id', 'f.field_entry_id')
            .where({ 'e.client_uuid': req.params.entry, 'm.file_name': req.params.photo + '.jpg' })
            .first('m.photo_bytes');
        if (!photo?.photo_bytes) return res.sendStatus(404);
        res.set('X-Content-Type-Options', 'nosniff').type('image/jpeg').send(photo.photo_bytes);
    });

    app.post('/admin/field-review/:id', requireLogin, requireStaff, requireCsrf, async (req, res) => {
        if (!uuid.test(req.params.id) || !['approved', 'rejected'].includes(req.body.decision)) return res.sendStatus(400);
        const changed = await database.transaction(async trx => {
            const reviewer = await fieldAuthor(trx, req.session.userID, staffRoles);
            return trx('field_entries').where({ client_uuid: req.params.id, review_status: 'pending' }).update({
                review_status: req.body.decision, reviewed_by_username: reviewer.username, reviewed_at: trx.fn.now(),
                record_version: trx.raw('record_version + 1'), last_modified: trx.fn.now(),
            });
        });
        if (!changed) return res.status(409).send('This entry has already been reviewed. Reload Field review.');
        res.redirect('/admin/field-review');
    });

    function consentPhoto(db, id) {
        const query = db('media as media').where('media.file_type', 'image/jpeg').whereNotNull('media.photo_bytes')
            .whereIn('media.consent_status', ['pending', 'approved'])
            .whereExists(db('field_entry_photos as attachment').whereColumn('attachment.media_id', 'media.media_id'));
        return id == null ? query : query.where('media.media_id', id);
    }

    function completePhotoRosters(db) {
        const subjects = db('field_photo_subjects as subject').whereColumn('subject.media_id', 'review.media_id');
        return db('field_photo_reviews as review').whereExists(subjects.clone())
            .whereNotExists(subjects.where(builder => builder.whereNotNull('subject.withdrawn_date')
                .orWhereNull('subject.consent_date').orWhere('subject.consent_date', '>', db.raw(localDate))
                .orWhere('subject.guardian_authorized_date', '>', db.raw(localDate))));
    }

    // Photos supplied by SR&C for public use, tied to specific existing records.
    const curatedDetailPhotos = new Map([
        ['project-1', {
            name: '[Demo] Community learning support',
            photoUrl: '/images/srca-detail-community-learning.webp',
            photoCaption: 'Children and adults gather outdoors in the Solomon Islands.'
        }],
        ['project-2', {
            name: '[Demo] Water access partnership',
            photoUrl: '/images/srca-detail-project-water.webp',
            photoCaption: 'Community members gather at a water tank installation in the Solomon Islands.'
        }],
        ['project-3', {
            name: '[Demo] Enterprise pathway',
            photoUrl: '/images/srca-detail-enterprise-garden.webp',
            photoCaption: 'A garden in the Solomon Islands.'
        }],
        ['business-1', {
            name: 'Demo Sewing Workshop',
            photoUrl: '/images/srca-business-training.webp',
            photoCaption: 'Participants gather for an SR&C small-business class.'
        }]
    ]);

    function addCuratedDetailPhoto(record, key) {
        const photo = curatedDetailPhotos.get(key);
        if (photo && record?.name === photo.name && !record.photoUrl) {
            record.photoUrl = photo.photoUrl;
            record.photoCaption = photo.photoCaption;
        }
    }

    function publicFieldPhotos() {
        return publicFieldEntries()
            .join('field_entry_photos as photo', 'photo.field_entry_id', 'entry.field_entry_id')
            .join('media as media', 'media.media_id', 'photo.media_id')
            .join(completePhotoRosters(database).as('publication'), builder => builder
                .on('publication.media_id', '=', 'photo.media_id')
                .on('publication.published_entry_id', '=', 'entry.field_entry_id'))
            .whereNotNull('publication.public_id')
            .where('media.file_type', 'image/jpeg').whereNotNull('media.photo_bytes')
            .whereIn('media.consent_status', ['pending', 'approved']);
    }

    function sendPhoto(res, bytes) {
        res.set({ 'X-Content-Type-Options': 'nosniff', 'Content-Length': String(bytes.length) })
            .type('image/jpeg').end(bytes);
    }

    app.get('/impact-map/photos/:id', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        if (!database || !uuid.test(req.params.id)) return res.sendStatus(404);
        try {
            const photo = await publicFieldPhotos().where('publication.public_id', req.params.id)
                .first('media.photo_bytes');
            if (!photo?.photo_bytes) return res.sendStatus(404);
            return sendPhoto(res, photo.photo_bytes);
        } catch (error) {
            if (error.code === '42P01') return res.sendStatus(404);
            throw error;
        }
    });

    app.use('/admin/photo-consent', requireLogin, async (req, res, next) => {
        if (!canPublishContent(res.locals.user)) return res.sendStatus(403);
        if (['GET', 'HEAD'].includes(req.method)
            && !canPublishContent(await lockContentActor(database, req.session.userID))) return res.sendStatus(403);
        next();
    });

    app.get('/admin/photo-consent', async (req, res) => {
        const query = consentPhoto(database)
            .leftJoin('field_photo_reviews as review', 'review.media_id', 'media.media_id')
            .orderBy('media.media_id', 'desc').limit(26);
        if (validBigintId(req.query.before)) query.where('media.media_id', '<', req.query.before);
        const photos = await query.select('media.media_id', 'review.public_id',
            database.raw("TO_CHAR(media.uploaded_at AT TIME ZONE 'Pacific/Guadalcanal', 'YYYY-MM-DD') AS upload_date"));
        const before = photos.length > 25 ? photos[24].media_id : null;
        res.render('admin/photo-consent-list', { photos: photos.slice(0, 25), before });
    });

    app.get('/admin/photo-consent/:id', async (req, res) => {
        if (!validBigintId(req.params.id)) return res.sendStatus(404);
        const photo = await consentPhoto(database, req.params.id)
            .leftJoin('field_photo_reviews as review', 'review.media_id', 'media.media_id')
            .first('media.media_id', 'media.caption', 'review.version', 'review.verified_at', 'review.public_id');
        if (!photo) return res.sendStatus(404);
        const [entries, subjects, events] = await Promise.all([
            database('field_entries as entry')
                .join('field_entry_photos as photo', 'photo.field_entry_id', 'entry.field_entry_id')
                .leftJoin('projects as p', 'p.project_id', 'entry.project_id')
                .leftJoin('business as b', 'b.business_id', 'entry.business_id')
                .where('photo.media_id', req.params.id).orderBy('entry.field_entry_id')
                .select('entry.review_status', 'entry.consent_recorded', 'p.project_name', 'b.name as business_name',
                    database.raw('entry.date::text as entry_date')),
            database('field_photo_subjects').where('media_id', req.params.id).orderBy('photo_subject_id')
                .select('photo_subject_id', 'subject_reference', 'authorization_type',
                    database.raw('consent_date::text, guardian_reference, guardian_authorized_date::text, withdrawn_date::text')),
            database('field_photo_events').where('media_id', req.params.id).orderBy('photo_event_id', 'desc')
                .select('action', 'performed_by_username', 'performed_at', 'photo_subject_id'),
        ]);
        res.render('admin/photo-consent', { photo, entries, subjects, events, csrfToken: csrfToken(req) });
    });

    app.get('/admin/photo-consent/:id/photo', async (req, res) => {
        if (!validBigintId(req.params.id)) return res.sendStatus(404);
        const photo = await consentPhoto(database, req.params.id).first('media.photo_bytes');
        if (!photo?.photo_bytes) return res.sendStatus(404);
        sendPhoto(res, photo.photo_bytes);
    });

    function validPhotoConsentDate(value, today) {
        if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)
            || value < '0001-01-01' || value > today) return false;
        const date = new Date(value + 'T00:00:00Z');
        return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
    }

    app.post('/admin/photo-consent/:id', requireCsrf, async (req, res) => {
        const id = req.params.id;
        const { action, version, confirm, subject_id, authorization_type, consent_date,
            guardian_authorized_date, withdrawn_date } = req.body;
        const subjectReference = formText(req.body.subject_reference, 120);
        const guardianReference = formText(req.body.guardian_reference, 120);
        const validReference = value => value.length > 0 && value.length <= 120 && !/\p{Cc}/u.test(value);
        if (!validBigintId(id)) return res.sendStatus(404);
        if (!['add-subject', 'record-consent', 'verify-roster', 'publish', 'unpublish', 'withdraw'].includes(action)) {
            return res.sendStatus(400);
        }
        if (['verify-roster', 'publish', 'unpublish', 'withdraw'].includes(action) && confirm !== 'yes') {
            return res.status(400).send('Confirm the action before submitting.');
        }

        await database.transaction(async trx => {
            const actor = await lockContentActor(trx, req.session.userID);
            if (!canPublishContent(actor)) throw problem(403, 'Access denied.');

            // Serialize every consent edit and publication on the same media row.
            const media = await consentPhoto(trx, id).forUpdate('media')
                .first(trx.raw(`${localDate}::text as today`));
            if (!media) throw problem(404, 'Photo not found.');
            const reviews = () => trx('field_photo_reviews').where('media_id', id);
            const review = await reviews().first();
            if ((action !== 'withdraw' && String(review?.version ?? 0) !== version)
                || (!review && action !== 'add-subject')) {
                throw problem(409, 'Photo consent has changed. Reload the photo before continuing.');
            }

            const change = { version: trx.raw('version + 1') };
            const subjects = () => trx('field_photo_subjects').where('media_id', id);
            const event = { media_id: id, action, performed_by_username: actor.username };
            if (action === 'add-subject') {
                if (!validReference(subjectReference) || !['adult', 'guardian'].includes(authorization_type)) {
                    throw problem(400, 'Enter a private subject reference and choose the authorization type.');
                }
                if (await subjects().whereRaw('LOWER(subject_reference) = LOWER(?)', [subjectReference]).first()) {
                    throw problem(409, 'This subject is already on the photo roster.');
                }
                if (!review) await trx('field_photo_reviews').insert({ media_id: id });
                const [subject] = await trx('field_photo_subjects').insert({
                    media_id: id, subject_reference: subjectReference, authorization_type,
                }).returning('photo_subject_id');
                event.photo_subject_id = subject.photo_subject_id;
            }

            if (action === 'record-consent' || action === 'withdraw') {
                if (!validBigintId(subject_id)) throw problem(400, 'Select a subject on this photo.');
                const subject = await subjects().where('photo_subject_id', subject_id)
                    .first('authorization_type', 'withdrawn_date', trx.raw('consent_date::text'));
                if (!subject) throw problem(404, 'Subject not found.');
                if (subject.withdrawn_date) throw problem(409, 'This subject has already withdrawn consent.');
                const update = {};
                if (action === 'record-consent') {
                    if (subject.consent_date) throw problem(409, 'Consent has already been recorded for this subject.');
                    if (!validPhotoConsentDate(consent_date, media.today)) throw problem(400, 'Enter a valid consent date.');
                    update.consent_date = consent_date;
                    if (subject.authorization_type === 'guardian') {
                        if (!validReference(guardianReference) || !validPhotoConsentDate(guardian_authorized_date, media.today)) {
                            throw problem(400, 'Enter a private guardian reference and a valid authorization date.');
                        }
                        update.guardian_reference = guardianReference;
                        update.guardian_authorized_date = guardian_authorized_date;
                    }
                } else {
                    if (!validPhotoConsentDate(withdrawn_date, media.today)
                        || (subject.consent_date && withdrawn_date < subject.consent_date)) {
                        throw problem(400, 'Enter a valid withdrawal date on or after any recorded consent date.');
                    }
                    update.withdrawn_date = withdrawn_date;
                }
                await subjects().where('photo_subject_id', subject_id).update(update);
                event.photo_subject_id = subject_id;
            }

            if (action === 'unpublish' && !review.public_id) throw problem(409, 'This photo is already private.');
            if (['add-subject', 'unpublish', 'withdraw'].includes(action)) {
                Object.assign(change, { public_id: null, published_entry_id: null, published_at: null });
                if (action !== 'unpublish') change.verified_at = null;
                event.public_id = review?.public_id;
            }

            if (action === 'verify-roster' || action === 'publish') {
                if (!await completePhotoRosters(trx).where('review.media_id', id).first('review.media_id')) {
                    throw problem(409, 'Every subject needs dated permission and a subject roster with no withdrawals.');
                }
                if (review.public_id) throw problem(409, 'This photo is already published.');
                if (action === 'verify-roster') change.verified_at = trx.fn.now();
            }

            if (action === 'publish') {
                if (!review.verified_at) throw problem(409, 'Verify the photo roster before publishing.');
                const entry = await trx('field_entry_photos as photo')
                    .join('field_entries as entry', 'entry.field_entry_id', 'photo.field_entry_id')
                    .where({ 'photo.media_id': id, 'entry.review_status': 'approved', 'entry.consent_recorded': true })
                    .orderBy('entry.field_entry_id').forShare('entry', 'photo').first('entry.field_entry_id');
                if (!entry) throw problem(409, 'Publication requires an approved field entry with recorded consent.');
                Object.assign(change, { public_id: randomUUID(),
                    published_entry_id: entry.field_entry_id, published_at: trx.fn.now() });
                event.public_id = change.public_id;
            }

            await reviews().update(change);
            await trx('field_photo_events').insert(event);
        });

        res.redirect(303, `/admin/photo-consent/${id}`);
    });

    app.use('/admin/photo-consent', (error, _req, res, next) => {
        if (error.code !== '42P01') return next(error);
        res.status(503).send('Photo consent is temporarily unavailable.');
    });

    app.post('/logout', requireCsrf, (req, res, next) => {
        req.session.destroy(error => {
            if (error) return next(error);
            res.clearCookie(cookieName, cookieOptions);
            res.redirect('/');
        });
    });

    function publicFieldEntries() {
        return database('field_entries as entry')
            .where({ 'entry.review_status': 'approved', 'entry.consent_recorded': true });
    }

    async function loadImpactMetrics(byPillar = false) {
        if (!database) return null;

        const reportedEntries = publicFieldEntries()
            .select('entry.field_entry_id', 'entry.entry_type', 'entry.date', 'entry.project_id', 'entry.business_id', 'entry.employee_count');

        if (byPillar) {
            // A project's current pillar applies to all its visits. The business report
            // workflow has no pillar assignment, so its enterprise metrics belong to Job Creation.
            reportedEntries.leftJoin('projects as project', 'project.project_id', 'entry.project_id')
                .leftJoin('pillars as pillar', 'pillar.pillar_id', 'project.pillar_id')
                .select(database.raw(`
                    case when entry.entry_type = ? then ? else lower(btrim(pillar.name)) end as scope
                `, ['business_report', pillarImpactScopes['job-creation']]));
        } else {
            reportedEntries.select(database.raw('?::text as scope', ['all']));
        }

        const scopes = byPillar ? Object.values(pillarImpactScopes) : ['all'];
        const activity = database('reported_entries').whereIn('scope', scopes).groupBy('scope').select('scope', database.raw(`
            count(distinct project_id) filter (where entry_type = ?) as projects,
            to_char(max(date) filter (where entry_type = ? and project_id is not null), 'YYYY-MM-DD') as project_date,
            count(distinct business_id) filter (where entry_type = ?) as businesses,
            to_char(max(date) filter (where entry_type = ? and business_id is not null), 'YYYY-MM-DD') as business_date
        `, ['field_visit', 'field_visit', 'business_report', 'business_report']));

        // A report without a headcount does not replace the latest recorded count.
        // Use the entry ID to break ties between reports dated the same day.
        const latestHeadcounts = database('reported_entries')
            .distinctOn('business_id')
            .select('scope', 'employee_count', 'date')
            .where({ entry_type: 'business_report' })
            .whereNotNull('business_id').whereNotNull('date').where('employee_count', '>=', 0)
            .orderBy('business_id').orderBy('date', 'desc').orderBy('field_entry_id', 'desc');
        const employment = database('latest_headcounts').groupBy('scope').select('scope', database.raw(`
            sum(employee_count) as employees,
            count(*) as businesses_with_headcounts,
            to_char(max(date), 'YYYY-MM-DD') as employment_date
        `));

        try {
            const rows = await database.with('reported_entries', reportedEntries)
                .with('latest_headcounts', latestHeadcounts)
                .from(activity.as('activity')).leftJoin(employment.as('employment'), 'employment.scope', 'activity.scope')
                .select('activity.*', 'employment.employees', 'employment.businesses_with_headcounts', 'employment.employment_date');
            return new Map(rows.map(row => [row.scope, row]));
        } catch (error) {
            console.error('Public impact metrics unavailable:', error.name, error.code);
            return null;
        }
    }

    app.get('/', async (_req, res) => {
        res.render('public/index', { report: impactReport(await loadImpactMetrics(), 'all') });
    });

    app.get('/about', async (_req, res) => {
        const published = database ? await database('public_content')
            .where(aboutContentKey)
            .where('publication_status', 'published')
            .first('content_body') : null;
        const copy = published ? JSON.parse(published.content_body) : {};
        res.render('public/about', { copy });
    });

    app.get('/accountability', (req, res) => {
        res.render('public/accountability', {
        });
    });

    app.get('/annual-report', (_req, res) => {
        res.render('public/annual-report');
    });

    app.get('/governance-overview', (_req, res) => {
        res.render('public/governance-overview');
    });

    function publicBusinessReports() {
        return publicFieldEntries().where('entry.entry_type', 'business_report');
    }

    function publicBusinesses() {
        const contentKey = businessContentKey('');
        const publishedDescription = database('public_content')
            .where({ content_section: contentKey.content_section, publication_status: 'published' })
            .whereRaw('page_url = ? || business.business_id::text', [contentKey.page_url])
            .orderBy('content_version', 'desc', 'last').limit(1).select('content_body');

        // Publishing a description controls the copy. A business still needs an approved, consented report to appear.
        return database('business')
            .whereExists(publicBusinessReports().whereColumn('entry.business_id', 'business.business_id'))
            .select('business.business_id', 'business.name', 'business.community', publishedDescription.as('description'));
    }

    app.get('/business', (_req, res) => res.redirect('/businesses'));

    app.get('/business/:id', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const renderProfile = (status, business = null) => res.status(status)
            .render('public/business', { business, unavailable: status === 503 });
        const id = req.params.id;
        if (!validBigintId(id)) return renderProfile(404);
        if (!database) return renderProfile(503);

        try {
            const reports = () => publicBusinessReports().where('entry.business_id', id);
            const latestHeadcount = reports().whereNotNull('entry.date').where('entry.employee_count', '>=', 0)
                .orderBy('entry.date', 'desc').orderBy('entry.field_entry_id', 'desc').limit(1)
                .select('entry.business_id', 'entry.employee_count',
                    database.raw("to_char(entry.date, 'YYYY-MM-DD') as employment_date"));
            const reportDate = reports().select(database.raw("to_char(max(entry.date), 'YYYY-MM-DD')"));
            const mapLocation = reports().whereBetween('entry.latitude', [-90, 90])
                .whereBetween('entry.longitude', [-180, 180]).select(database.raw('true')).limit(1);

            const business = await publicBusinesses().where('business.business_id', id)
                .leftJoin(latestHeadcount.as('headcount'), 'headcount.business_id', 'business.business_id')
                .first('headcount.employee_count', 'headcount.employment_date', reportDate.as('report_date'),
                    mapLocation.as('has_map_location'));
            if (!business) return renderProfile(404);
            try {
                const photo = await publicFieldPhotos()
                    .where({ 'entry.business_id': id, 'entry.entry_type': 'business_report' })
                    .orderByRaw('entry.date DESC NULLS LAST')
                    .orderBy('entry.field_entry_id', 'desc').orderBy('media.media_id')
                    .first('publication.public_id', 'media.caption');
                if (photo) {
                    business.photoUrl = '/impact-map/photos/' + photo.public_id;
                    business.photoCaption = photo.caption;
                }
            } catch (error) {
                if (error.code !== '42P01') console.error('Business photo unavailable:', error.name, error.code);
            }
            addCuratedDetailPhoto(business, 'business-' + id);
            return renderProfile(200, business);
        } catch (error) {
            console.error('Public business profile unavailable:', error.name, error.code);
            return renderProfile(503);
        }
    });

    app.get('/privacy', (req, res) => {
        res.render('public/privacy', {
        });
    });

    app.get('/usage', (req, res) => {
        res.render('public/usage', {
        });
    });

    const inquiryPage = req => req.path.replace(/\/$/, '').toLowerCase();
    const inquiryPillars = () => database('pillars').select('pillar_id', 'name').orderBy('name');
    const inquiryLimiter = rateLimit({ windowMs: attemptWindow, limit: 10,
        message: 'Too many inquiry attempts. Wait 15 minutes and try again.' });

    function renderInquiryForm(req, res, { status = 200, form = inquiryForm(), pillars = [], errors = [], sent = false } = {}) {
        const page = inquiryPage(req);
        res.set('Cache-Control', 'no-store');
        return res.status(status).render(`public${page}`, {
            page, form, pillars, errors, sent, inquiryTypes, supportTypes, limits,
            csrfToken: req.session && pillars.length ? csrfToken(req) : null,
        });
    }

    app.get(inquiryPages, async (req, res) => {
        const form = inquiryForm({ inquiryType: req.query.type });
        const sent = req.session?.inquiryReceipt === inquiryPage(req);
        if (sent) delete req.session.inquiryReceipt;
        let pillars = [];
        if (req.session) {
            try {
                pillars = await inquiryPillars();
            } catch (error) {
                console.error('Inquiry form options unavailable:', error.name, error.code);
            }
        }
        return renderInquiryForm(req, res, { form, pillars, sent });
    });

    app.post(inquiryPages, requireCsrf, inquiryLimiter, async (req, res) => {
        const form = inquiryForm(req.body);
        let pillars = [];
        try {
            pillars = await inquiryPillars();
            const errors = inquiryErrors(form, new Set(pillars.map(pillar => String(pillar.pillar_id))));
            if (errors.length) return renderInquiryForm(req, res, { status: 400, form, pillars, errors });

            await database.transaction(async trx => {
                const values = Object.fromEntries(Object.keys(limits).map(key => [key, form[key] || null]));
                const [{ inquiry_id }] = await trx('inquiries').insert({
                    ...values, email: form.email.toLowerCase(), inquiry_type: form.inquiryType,
                    consent_to_be_contacted: form.contactConsent, newsletter_opt_in: form.newsletter,
                    source_page: inquiryPage(req), submission_date: trx.raw(localDate),
                }).returning('inquiry_id');
                await trx('inquiry_pillars').insert(form.pillars.map(pillar_id => ({ inquiry_id, pillar_id })));
                await trx('inquiry_support_types').insert({ inquiry_id, support_type: form.support });
                await trx('crm').insert({ inquiry_id, status: newStatus });
                await inquiryWorkflow.enqueueSubmission(trx, inquiry_id, form.email.toLowerCase());
            });
        } catch (error) {
            console.error('Inquiry submission failed:', error.name, error.code);
            return renderInquiryForm(req, res, { status: 503, form, pillars,
                errors: ['We could not send your inquiry. Please try again.'] });
        }
        req.session.inquiryReceipt = inquiryPage(req);
        return res.redirect(303, `${inquiryPage(req)}#inquiry`);
    });

    app.get(['/impactmap', '/impact-map', '/project/:id', '/impact-map/business/:id'], async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const points = [];
        const pointsByEntry = new Map();
        let mapUnavailable = false;
        if (database) {
            try {
                const entries = await publicFieldEntries()
                    .leftJoin('projects as project', 'project.project_id', 'entry.project_id')
                    .leftJoin('business', 'business.business_id', 'entry.business_id')
                    .leftJoin('pillars as pillar', 'pillar.pillar_id', 'entry.pillar_id')
                    .whereBetween('entry.latitude', [-90, 90])
                    .whereBetween('entry.longitude', [-180, 180])
                    .orderByRaw('entry.date DESC NULLS LAST')
                    .orderBy('entry.field_entry_id', 'desc')
                    .select('entry.field_entry_id', 'entry.project_id', 'entry.business_id', 'entry.latitude', 'entry.longitude',
                        'project.project_name', 'project.community as project_community',
                        'business.description as business_description', 'business.name as business_name', 'business.community as business_community',
                        'pillar.name as pillar_name');

                // The first qualifying entry for each project or business is its latest map location.
                const seen = new Set();
                for (const entry of entries) {
                    const isProject = entry.project_id != null;
                    const key = isProject ? `project-${entry.project_id}` : `business-${entry.business_id}`;
                    if (seen.has(key)) continue;
                    seen.add(key);
                    const point = {
                        key,
                        name: (isProject ? entry.project_name : entry.business_name) || (isProject ? 'Project' : 'Local business'),
                        category: entry.pillar_name || (isProject ? 'Project' : 'Local business'),
                        pillar: entry.pillar_name,
                        summary: isProject ? null : entry.business_description,
                        detailUrl: isProject
                            ? `/project/${encodeURIComponent(entry.project_id)}`
                            : `/impact-map/business/${encodeURIComponent(entry.business_id)}`,
                        community: (isProject ? entry.project_community : entry.business_community) || 'Solomon Islands',
                        latitude: Number(Number(entry.latitude).toFixed(2)),
                        longitude: Number(Number(entry.longitude).toFixed(2)),
                    };
                    points.push(point);
                    if (entry.field_entry_id != null) pointsByEntry.set(entry.field_entry_id, point);
                }

                if (req.params.id !== undefined && pointsByEntry.size) {
                    try {
                        const photos = await publicFieldPhotos().whereIn('photo.field_entry_id', [...pointsByEntry.keys()])
                            .orderBy('media.media_id')
                            .select('photo.field_entry_id', 'publication.public_id', 'media.caption');
                        for (const photo of photos) {
                            const point = pointsByEntry.get(photo.field_entry_id);
                            if (point.photoUrl) continue;
                            point.photoUrl = '/impact-map/photos/' + photo.public_id;
                            point.photoCaption = photo.caption;
                        }
                    } catch (error) {
                        // Keep locations available while the consent schema is being installed.
                        if (error.code !== '42P01') console.error('Map photos unavailable:', error.name, error.code);
                    }
                }
            } catch (error) {
                console.error('Impact map unavailable:', error.name, error.code);
                mapUnavailable = true;
            }
        }

        if (req.params.id !== undefined) {
            const kind = /^\/project\//i.test(req.path) ? 'project' : 'business';
            const point = points.find(item => item.key === `${kind}-${req.params.id}`);
            addCuratedDetailPhoto(point, point?.key);
            return res.status(mapUnavailable ? 503 : point ? 200 : 404)
                .render('public/impact-detail', { point, mapUnavailable });
        }

        const pillars = [...new Set(points.map(point => point.pillar).filter(Boolean))].sort();
        const requestedPillar = req.query.pillar;
        const selectedPillar = pillars.includes(requestedPillar) ? requestedPillar : '';
        const filteredPoints = selectedPillar
            ? points.filter(point => point.pillar === selectedPillar)
            : points;

        const pageSize = 3;
        const lastPage = Math.max(1, Math.ceil(filteredPoints.length / pageSize));
        const requestedPage = typeof req.query.page === 'string' ? Number(req.query.page) : 1;
        const page = Number.isSafeInteger(requestedPage)
            ? Math.min(lastPage, Math.max(1, requestedPage))
            : 1;
        const pageNumbers = lastPage <= 5
            ? Array.from({ length: lastPage }, (_, index) => index + 1)
            : [...new Set([1, page - 1, page, page + 1, lastPage])]
                .filter(number => number >= 1 && number <= lastPage)
                .sort((a, b) => a - b);

        res.status(mapUnavailable ? 503 : 200).render('public/impact-map', {
            points: filteredPoints,
            cards: filteredPoints.slice((page - 1) * pageSize, page * pageSize),
            page, lastPage, pageNumbers, mapUnavailable, pillars, selectedPillar,
        });
    });

    app.get('/ourwork', async (_req, res) => {
        const results = await loadImpactMetrics(true);
        const reports = Object.fromEntries(Object.entries(pillarImpactScopes)
            .map(([id, scope]) => [id, impactReport(results, scope)]));
        res.render('public/ourwork', { reports });
    });

    app.get('/pillar/:id', async (req, res) => {
        const pillarId = Object.hasOwn(pillarImpactScopes, req.params.id) ? req.params.id : 'education';
        const report = impactReport(await loadImpactMetrics(true), pillarImpactScopes[pillarId]);
        res.render('public/pillar', { pillarId, report });
    });

    app.get('/university-application', (req, res) => {
        res.render('public/university-application', {
        });
    });

    app.get('/university-projects', async (_req, res) => {
        let projects = null;
        if (database) {
            try {
                projects = await database('university_projects as project')
                    .leftJoin('pillars as pillar', 'pillar.pillar_id', 'project.pillar_id')
                    .where('project.public_listing', true)
                    .orderBy('project.university_project_id')
                    .select('project.project_title', 'project.description', 'pillar.name as pillar_name');
            } catch (error) {
                console.error('University project board unavailable:', error.name, error.code);
            }
        }
        res.status(projects === null ? 503 : 200).render('public/university-projects', { projects });
    });

    app.get('/businesses', async (_req, res) => {
        let businesses = null;
        if (database) {
            try {
                businesses = await publicBusinesses().orderBy('business.name').orderBy('business.business_id');
            } catch (error) {
                console.error('Public business directory unavailable:', error.name, error.code);
            }
        }
        res.status(businesses === null ? 503 : 200).render('public/businesses', { businesses });
    });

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
    return app;
}

if (require.main === module) {
    // Shell settings take priority, then .env, then local.env.
    require('dotenv').config({ path: [path.join(__dirname, '.env'), path.join(__dirname, 'local.env')] });
    const port = Number(process.env.PORT || 3000);
    const database = createDatabasePool();
    const app = createApp({ database });
    let inquiryTimer;
    const server = app.listen(port, error => {
        if (error) {
            console.error('Could not start server:', error.code || error.message);
            process.exitCode = 1;
            database?.destroy();
            return;
        }
        console.log(`Server listening on port ${port} (PID ${process.pid})`);
        if (database) {
            app.locals.inquiryWorker();
            inquiryTimer = setInterval(app.locals.inquiryWorker, 5000);
            inquiryTimer.unref();
        }
    });
    for (const signal of ['SIGTERM', 'SIGINT']) {
        process.once(signal, () => {
            clearInterval(inquiryTimer);
            server.close(async () => {
                await database?.destroy();
                process.exit(0);
            });
        });
    }
}

module.exports = { createApp, databaseConfig, createDatabasePool };
