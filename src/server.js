// Start the HTTP listener and manage the background inquiry worker.
const path = require('node:path');
const { projectRoot } = require('./const');
const { createApp } = require('./app');
const { createDatabasePool } = require('./database');

function startServer() {
    // Shell settings take priority, then .env, then local.env.
    require('dotenv').config({ path: [path.join(projectRoot, '.env'), path.join(projectRoot, 'local.env')] });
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
        // Process queued inquiries once at startup, then every five seconds.
        if (database) {
            app.locals.inquiryWorker();
            inquiryTimer = setInterval(app.locals.inquiryWorker, 5000);
            inquiryTimer.unref();
        }
    });
    // On shutdown, stop polling, close the listener, and release the database connections.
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

module.exports = { startServer };
