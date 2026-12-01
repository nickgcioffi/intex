import express from 'express';
import session from 'express-session';
import connectPgSimple from 'connect-pg-simple';
import bcrypt from 'bcrypt';
import { rateLimit } from 'express-rate-limit';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import release from './version.json' with { type: 'json' };

const root = fileURLToPath(new URL('../', import.meta.url));
const cookieName = 'intex.sid';

// Build the app separately from listening so tests don't have to start a server.
export function createApp({ version = release.version, database = null,
  sessionStore, env = process.env } = {}) {
  const app = express();
  const production = env.NODE_ENV === 'production';
  if (production && !env.SESSION_SECRET) throw new Error('SESSION_SECRET is required in production');
  if (production && !database && !sessionStore) throw new Error('Production sessions require a database');
  app.disable('x-powered-by');
  // Set this only when running behind a known proxy, such as Beanstalk's nginx.
  if (env.TRUST_PROXY_HOPS) {
    const hops = Number(env.TRUST_PROXY_HOPS);
    if (!Number.isInteger(hops) || hops < 1) throw new Error('Invalid TRUST_PROXY_HOPS');
    app.set('trust proxy', hops);
  }
  app.set('view engine', 'ejs');
  app.set('views', path.join(root, 'views'));
  app.use((req, res, next) => {
    const started = Date.now();
    const requestPath = req.path;
    res.on('finish', () => console.log(JSON.stringify({
      event: 'request', method: req.method, path: requestPath,
      status: res.statusCode, durationMs: Date.now() - started,
    })));
    next();
  });

  // Liveness and static assets don't depend on a working database or session.
  app.get('/health', (_req, res) => res.json({ status: 'ok', version }));
  app.use('/css', express.static(path.join(root, 'css')));
  app.use(express.static(path.join(root, 'public')));
  app.use(express.urlencoded({ extended: false, limit: '16kb' }));
  app.use(express.json({ limit: '16kb' }));

  const PgStore = connectPgSimple(session);
  app.use(session({
    name: cookieName,
    // A temporary local secret is fine for development; production must supply one.
    secret: env.SESSION_SECRET || randomBytes(32).toString('hex'),
    store: sessionStore || (database ? new PgStore({ pool: database, schemaName: 'public' }) : undefined),
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: 'lax', secure: production, maxAge: 8 * 60 * 60 * 1000 },
  }));

  // Check the DB on each protected request so disabled users lose access immediately.
  async function requireLogin(req, res, next) {
    res.set('Cache-Control', 'no-store');
    if (!req.session.userID) return res.redirect('/login');
    if (!database) return res.status(503).send('Authentication is not configured.');
    const { rows } = await database.query(
      `SELECT u.user_id, u.first_name, u.last_name, u.email, r.role_name
       FROM public.users u JOIN public.roles r ON r.role_id = u.role_id
       WHERE u.user_id = $1 AND u.is_active = true`, [req.session.userID]);
    if (!rows[0]) return req.session.destroy(err => err ? next(err) : res.redirect('/login'));
    res.locals.user = rows[0];
    next();
  }
  const requireRole = (...roles) => (_req, res, next) => {
    if (!roles.includes(res.locals.user.role_name)) return res.status(403).send('Access denied.');
    next();
  };
  function csrfToken(req) {
    req.session.csrfToken ||= randomBytes(32).toString('hex');
    return req.session.csrfToken;
  }
  // Include this token in every future form that changes server-side data.
  function requireCsrf(req, res, next) {
    if (!req.session.csrfToken || req.body?._csrf !== req.session.csrfToken) {
      return res.status(403).send('Invalid form token. Reload the page and try again.');
    }
    next();
  }

  // Explicit mappings keep arbitrary templates from being exposed through URLs.
  const publicPages = {
    '/': 'index', '/about': 'about', '/ourwork': 'ourwork', '/pillar/:id': 'pillar',
    '/impact-map': 'impact-map', '/accountability': 'accountability',
    '/getinvolved': 'getinvolved', '/contact': 'contact', '/businesses': 'businesses',
    '/business/:id': 'business', '/university-projects': 'university-projects',
    '/university-application': 'university-application',
  };
  for (const [route, page] of Object.entries(publicPages)) {
    app.get(route, (req, res) => res.render(`public/${page}`, { loggedIn: !!req.session.userID }));
  }
  app.get(['/login', '/admin/login'], (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.render('admin/login', { error: null, csrfToken: csrfToken(req) });
  });
  const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10,
    standardHeaders: 'draft-8', legacyHeaders: false });
  app.post(['/login', '/admin/login'], loginLimiter, requireCsrf, async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!database) return res.status(503).send('Authentication is not configured.');
    const { email, password } = req.body;
    if (typeof email !== 'string' || typeof password !== 'string' ||
        !email.trim() || email.length > 255 || !password || Buffer.byteLength(password) > 72) {
      return res.status(400).render('admin/login', {
        error: 'Enter a valid email and password.', csrfToken: csrfToken(req),
      });
    }
    const { rows } = await database.query(
      `SELECT u.user_id, u.password_hash, u.is_active, r.role_name
       FROM public.users u JOIN public.roles r ON r.role_id = u.role_id
       WHERE lower(u.email) = lower($1) LIMIT 1`, [email.trim()]);
    const user = rows[0];
    if (!user?.is_active || !(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).render('admin/login', {
        error: 'Invalid email or password.', csrfToken: csrfToken(req),
      });
    }
    // Rotate the session ID after login, then persist before redirecting.
    req.session.regenerate(err => {
      if (err) return next(err);
      req.session.userID = user.user_id;
      req.session.save(err => err ? next(err) : res.redirect(
        user.role_name === 'field_rep' ? '/field/new-visit' : '/admin/dashboard'));
    });
  });
  app.post('/logout', requireCsrf, (req, res, next) => {
    req.session.destroy(err => {
      if (err) return next(err);
      res.clearCookie(cookieName, { path: '/', httpOnly: true, sameSite: 'lax', secure: production });
      res.redirect('/');
    });
  });

  // Prefix middleware protects all current and future pages in each area.
  app.use('/admin', requireLogin, requireRole('admin', 'staff'));
  app.get('/admin', (_req, res) => res.redirect('/admin/dashboard'));
  for (const page of ['dashboard', 'content-editor', 'field-review', 'inquiries',
    'inquiry-detail', 'university-review', 'university-milestones']) {
    app.get(`/admin/${page}`, (req, res) => res.render(`admin/${page}`, { csrfToken: csrfToken(req) }));
  }
  app.use('/field', requireLogin, requireRole('admin', 'staff', 'field_rep'));
  for (const page of ['new-visit', 'business-report', 'sync-status', 'sync-conflict']) {
    app.get(`/field/${page}`, (req, res) => res.render(`field/${page}`, { csrfToken: csrfToken(req) }));
  }
  app.use((_req, res) => res.status(404).json({ error: 'Not found' }));
  // Express 5 forwards async errors here; keep SQL and stack traces out of responses.
  app.use((err, _req, res, next) => {
    console.error(err);
    if (res.headersSent) return next(err);
    const status = [400, 413].includes(err.status) ? err.status : 500;
    res.status(status).json({ error: status === 500 ? 'Internal server error' : 'Invalid request' });
  });
  return app;
}
