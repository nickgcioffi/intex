// Assemble the Express app, its view engine, sessions, and routes.
const express = require('express');
const session = require('express-session');
const PgStore = require('connect-pg-simple')(session);
const path = require('node:path');
const { projectRoot, release, staffRoleLabels, cookieName, getAppSettings } = require('./const');
const { databaseConfig } = require('./database');
const { registerBeforeSession, registerRoutes } = require('./routes');

// Wrap setup so HTTP tests can supply a test database and email transport.
function createApp({ database, env = process.env, version = release.version, sessionStore, emailFetch = globalThis.fetch,
    openaiFetch = globalThis.fetch } = {}) {
    const app = express();
    const settings = getAppSettings(database, env);
    const { production, sessionReady, sessionSecret, cookieOptions } = settings;

    // Configure EJS templates and expose a shared role label helper to the views.
    app.disable('x-powered-by');
    app.locals.assetVersion = encodeURIComponent(version);
    app.locals.staffRoleLabel = name => staffRoleLabels.get(name.toLowerCase()) || name;
    app.set('view engine', 'ejs');
    app.set('views', path.join(projectRoot, 'views'));
    if (env.TRUST_PROXY_HOPS) {
        const hops = Number(env.TRUST_PROXY_HOPS);
        if (!Number.isInteger(hops) || hops < 1) throw new Error('Invalid TRUST_PROXY_HOPS');
        app.set('trust proxy', hops);
    }

    // Serve health checks and static assets before session middleware runs.
    registerBeforeSession(app, version, database);

    // Production sessions use PostgreSQL unless the caller supplies a session store.
    const store = sessionStore || (sessionReady && production
        ? new PgStore({ conObject: databaseConfig(env), schemaName: 'public' })
        : undefined);
    if (sessionReady) {
        // Load the staff or visitor session before handling session-dependent routes.
        app.use(session({
            name: cookieName,
            store,
            secret: sessionSecret,
            resave: false,
            saveUninitialized: false,
            cookie: { ...cookieOptions, maxAge: 8 * 60 * 60 * 1000 },
        }));
    }

    // Register page and API handlers after Express has been set up to read sessions.
    registerRoutes(app, { database, env, emailFetch, openaiFetch, ...settings });
    return app;
}

module.exports = { createApp };
