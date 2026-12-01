import { createApp } from './app.js';
import { createDatabasePool } from './database.js';

// Load local settings using Node's built-in .env support. Deployed env vars win.
try { process.loadEnvFile(); } catch (err) {
  if (err.code !== 'ENOENT') throw err;
}

// app.js configures middleware/routes; server.js owns startup and shutdown.
const port = Number(process.env.PORT || 5000);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
const database = createDatabasePool();
database?.on('error', err => console.error('Idle database connection error:', err));
const server = createApp({ database }).listen(port, '0.0.0.0', () => {
  console.log(JSON.stringify({ event: 'listening', port }));
});

// Let current requests finish, then release database connections before exiting.
let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    server.close(async () => {
      try { await database?.end(); process.exit(0); }
      catch (err) { console.error(err); process.exit(1); }
    });
    setTimeout(() => process.exit(1), 10000).unref();
  });
}
