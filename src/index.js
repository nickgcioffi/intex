const { createApp } = require('./app');
const { databaseConfig, createDatabasePool } = require('./database');

if (require.main === module) {
    require('./server').startServer();
}

module.exports = { createApp, databaseConfig, createDatabasePool };
