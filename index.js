if (require.main === module) {
    require('./src/server').startServer();
}

module.exports = require('./src');
