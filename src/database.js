// Build PostgreSQL connections and share query filters used by several routes.
const knex = require('knex');
const { readFileSync } = require('node:fs');
const { checkServerIdentity } = require('node:tls');

// Read either a complete database URL or individual environment settings.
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
    // Require certificate verification for remote PostgreSQL connections.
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

// Create a reusable Knex connection pool when the environment has database settings.
function createDatabasePool(env = process.env) {
    const connection = databaseConfig(env);
    return connection ? knex({ client: 'pg', connection, searchPath: ['public'] }) : null;
}

// Verify the active administrator and hold a shared row lock during a write transaction.
function lockActiveAdmin(trx, userID) {
    return trx('users').join('roles', 'roles.role_id', 'users.role_id')
        .where({ 'users.user_id': userID, 'users.is_active': true })
        .whereRaw("lower(roles.role_name) = 'admin'").forShare().first('users.user_id', 'users.username');
}

// Look up the current role and editing permission for an active staff account.
function lockContentActor(trx, userID) {
    return trx('users').join('roles', 'roles.role_id', 'users.role_id')
        .join('staff', 'staff.username', 'users.username')
        .where({ 'users.user_id': userID, 'users.is_active': true, 'staff.is_active': true })
        .forShare().first('users.username', 'roles.role_name', 'users.can_edit_content');
}

// Select uploaded entries that still need staff review.
function pendingFieldReviews(database) {
    return database('field_entries as e').where({ 'e.review_status': 'pending' }).whereNotNull('e.client_uuid');
}

// Public views share the same approval and consent requirements.
function publicFieldEntries(database) {
    return database('field_entries as entry')
        .where({ 'entry.review_status': 'approved', 'entry.consent_recorded': true });
}

module.exports = { databaseConfig, createDatabasePool, lockActiveAdmin, lockContentActor, pendingFieldReviews, publicFieldEntries };
