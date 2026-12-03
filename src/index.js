// Expose the app factory and database helpers to callers such as the test suite.
const { createApp } = require('./app');
const { databaseConfig, createDatabasePool } = require('./database');

// Only listen for HTTP traffic when this file is run directly.
if (require.main === module) {
    require('./server').startServer();
}

module.exports = { createApp, databaseConfig, createDatabasePool };
