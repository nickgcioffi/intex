const express = require('express');
const session = require('express-session');
const PgStore = require('connect-pg-simple')(session);
const bcrypt = require('bcrypt');
const knex = require('knex');
const { rateLimit } = require('express-rate-limit');
const { generateSecret, generateURI, verify } = require('otplib');
const QRCode = require('qrcode');
const { createCipheriv, createDecipheriv, createHash, randomBytes } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { checkServerIdentity } = require('node:tls');
const path = require('node:path');
const release = require('./version.json');

const challengeLifetime = 5 * 60 * 1000;
const attemptWindow = 15 * 60 * 1000;
const attemptLimit = 5;
const staffRoles = ['admin', 'staff'];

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

// Wrap setup so HTTP tests can supply a test database without starting a listener.
function createApp({ database, env = process.env, version = release.version, sessionStore } = {}) {
    const app = express();
    const production = env.NODE_ENV === 'production';
    const keyHex = env.MFA_ENCRYPTION_KEY || '';
    if (keyHex && !/^[0-9a-f]{64}$/i.test(keyHex)) {
        throw new Error('MFA_ENCRYPTION_KEY must contain exactly 64 hexadecimal characters.');
    }
    const encryptionKey = keyHex ? Buffer.from(keyHex, 'hex') : null;
    const authReady = database && encryptionKey && (!production || env.SESSION_SECRET);
    const cookieName = 'intex.sid';
    const cookieOptions = { httpOnly: true, sameSite: 'lax', secure: production };

    app.disable('x-powered-by');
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
    app.use(express.static(path.join(__dirname, 'public')));
    app.use(express.urlencoded({ extended: false, limit: '16kb' }));
    app.use(express.json({ limit: '16kb' }));

    const store = sessionStore || (authReady && production
        ? new PgStore({ conObject: databaseConfig(env), schemaName: 'public' })
        : undefined);
    if (authReady) {
        app.use(session({
            name: cookieName,
            store,
            secret: env.SESSION_SECRET || randomBytes(32).toString('hex'),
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

    async function requireLogin(req, res, next) {
        res.set('Cache-Control', 'no-store');
        if (!req.session?.userID || req.session.mfaVerified !== true) return res.redirect('/login');
        const user = await database('users')
            .join('roles', 'roles.role_id', 'users.role_id')
            .where({ 'users.user_id': req.session.userID, 'users.is_active': true })
            .first('users.username', 'roles.role_name');
        if (!user) return req.session.destroy(error => error ? next(error) : res.redirect('/login'));
        res.locals.user = user;
        next();
    }

    function requireStaff(_req, res, next) {
        if (!staffRoles.includes(res.locals.user.role_name.toLowerCase())) {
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

    app.use(['/login', '/mfa'], (_req, res, next) => {
        res.set('Cache-Control', 'no-store');
        if (!authReady) return res.status(503).send('Authentication is not configured.');
        next();
    });

    app.get('/login', (req, res) => {
        res.render('login/login', { error: null, csrfToken: csrfToken(req) });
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
                .forUpdate().first('user_id');
            if (!user || pending.expiresAt <= Date.now()) return { restart: true };

            const mfa = await trx('user_mfa').where({ user_id: pending.userID }).first();
            const enrolling = !!pending.enrollmentSecret;
            if (enrolling === !!mfa?.encrypted_secret) return { restart: true };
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
            return { invalid: update.failed_attempts > 0, recoveryCodes };
        });

        if (result.restart) return res.redirect('/login');
        if (result.limited) return renderMfa(req, res, 429, 'Too many attempts. Wait 15 minutes before trying again.');
        if (result.invalid) return renderMfa(req, res, 401, 'Invalid, expired, or already used code.');

        await startSession(req, { userID: pending.userID, mfaVerified: true });
        if (result.recoveryCodes) {
            // Plaintext codes are shown once in this response. Only their hashes go into PostgreSQL.
            return res.render('login/recovery', { codes: result.recoveryCodes });
        }
        res.redirect('/dashboard');
    });

    app.get('/dashboard', requireLogin, requireStaff, (req, res) => {
        res.render('admin/dashboard', { csrfToken: csrfToken(req) });
    });

    app.post('/logout', requireCsrf, (req, res, next) => {
        req.session.destroy(error => {
            if (error) return next(error);
            res.clearCookie(cookieName, cookieOptions);
            res.redirect('/');
        });
    });

    app.get('/', (req, res) => {
        res.render('public/index', {
        });
    });

    app.get('/about', (req, res) => {
        res.render('public/about', {
        });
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

    app.get(['/business', '/business/:id'], (req, res) => {
        res.render('public/business', {
            businessId: req.params.id || 'solomon-stitchworks',
        });
    });

    app.get('/contact', (req, res) => {
        res.render('public/contact', {
        });
    });

    app.get('/privacy', (req, res) => {
        res.render('public/privacy', {
        });
    });

    app.get('/usage', (req, res) => {
        res.render('public/usage', {
        });
    });

    app.get('/getinvolved', (req, res) => {
        res.render('public/getinvolved', {
        });
    });

    app.get(['/impactmap', '/impact-map', '/project/:id', '/impact-map/business/:id'], async (req, res) => {
        const points = [];
        let mapUnavailable = false;
        if (database) {
            try {
                const entries = await database('field_entries as entry')
                    .leftJoin('projects as project', 'project.project_id', 'entry.project_id')
                    .leftJoin('business', 'business.business_id', 'entry.business_id')
                    .leftJoin('pillars as pillar', 'pillar.pillar_id', 'entry.pillar_id')
                    .where({ 'entry.review_status': 'approved', 'entry.consent_recorded': true })
                    .whereBetween('entry.latitude', [-90, 90])
                    .whereBetween('entry.longitude', [-180, 180])
                    .orderByRaw('entry.date DESC NULLS LAST')
                    .orderBy('entry.field_entry_id', 'desc')
                    .select('entry.project_id', 'entry.business_id', 'entry.latitude', 'entry.longitude',
                        'project.project_name', 'project.community as project_community',
                        'business.name as business_name', 'business.community as business_community',
                        'pillar.name as pillar_name');

                // The first qualifying entry for each project or business is its latest map location.
                const seen = new Set();
                for (const entry of entries) {
                    const isProject = entry.project_id != null;
                    const key = isProject ? `project-${entry.project_id}` : `business-${entry.business_id}`;
                    if (seen.has(key)) continue;
                    seen.add(key);
                    points.push({
                        key,
                        name: (isProject ? entry.project_name : entry.business_name) || (isProject ? 'Project' : 'Local business'),
                        category: entry.pillar_name || (isProject ? 'Project' : 'Local business'),
                        pillar: entry.pillar_name,
                        detailUrl: isProject
                            ? `/project/${encodeURIComponent(entry.project_id)}`
                            : `/impact-map/business/${encodeURIComponent(entry.business_id)}`,
                        community: (isProject ? entry.project_community : entry.business_community) || 'Solomon Islands',
                        latitude: Number(Number(entry.latitude).toFixed(2)),
                        longitude: Number(Number(entry.longitude).toFixed(2)),
                    });
                }
            } catch (error) {
                console.error('Impact map unavailable:', error.name, error.code);
                mapUnavailable = true;
            }
        }

        if (req.params.id !== undefined) {
            const kind = /^\/project\//i.test(req.path) ? 'project' : 'business';
            const point = points.find(item => item.key === `${kind}-${req.params.id}`);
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

    app.get('/ourwork', (req, res) => {
        res.render('public/ourwork', {
        });
    });

    app.get('/pillar/:id', (req, res) => {
        const pillarId = req.params.id;
        res.render('public/pillar', {
            pillarId: pillarId
        });
    });

    app.get('/university-application', (req, res) => {
        res.render('public/university-application', {
        });
    });

    app.get('/university-projects', (req, res) => {
        res.render('public/university-projects', {
        });
    });

    app.get('/businesses', (_req, res) => {
        res.render('public/businesses');
    });

    app.use((_req, res) => res.status(404).json({ error: 'Not found' }));
    app.use((error, _req, res, next) => {
        // Database errors can include query values. Log only the type and error code.
        console.error('Request failed:', error.name, error.code);
        if (res.headersSent) return next(error);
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
    const server = createApp({ database }).listen(port, error => {
        if (error) {
            console.error('Could not start server:', error.code || error.message);
            process.exitCode = 1;
            database?.destroy();
            return;
        }
        console.log(`Server listening on port ${port} (PID ${process.pid})`);
    });
    for (const signal of ['SIGTERM', 'SIGINT']) {
        process.once(signal, () => {
            server.close(async () => {
                await database?.destroy();
                process.exit(0);
            });
        });
    }
}

module.exports = { createApp, databaseConfig, createDatabasePool };