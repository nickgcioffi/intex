// Start the server when Node runs this file directly. Imports can use the app helpers without opening a port.
if (require.main === module) {
    require('./src/server').startServer();
}

module.exports = require('./src');
