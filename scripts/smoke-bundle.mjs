// Start the packaged app and make basic HTTP requests to verify that the bundle can run.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const version = process.argv[2] ?? 'local';
const dir = mkdtempSync(path.join(tmpdir(), 'intex-bundle-'));
let server;
let output = '';
try {
  execFileSync('unzip', ['-q', 'dist/application.zip', '-d', dir]);
  symlinkSync(path.resolve('node_modules'), path.join(dir, 'node_modules'), 'dir');
  // Use the same start command as the Procfile with an isolated production environment.
  const procfile = readFileSync(path.join(dir, 'Procfile'), 'utf8');
  assert.match(procfile, /^web:\s+npm start\s*$/m);
  const port = 5199;
  server = spawn('npm', ['start'], {
    cwd: dir,
    env: { PATH: process.env.PATH, NODE_ENV: 'production', PORT: String(port) },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let startError;
  server.on('error', error => { startError = error; });
  server.stdout.on('data', chunk => { output += chunk; });
  server.stderr.on('data', chunk => { output += chunk; });

  let response;
  let lastConnectionError;
  for (let attempt = 0; attempt < 50; attempt++) {
    if (startError) throw startError;
    if (server.exitCode !== null || server.signalCode !== null) break;
    try {
      response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(500) });
      break;
    } catch (error) {
      lastConnectionError = error;
      await sleep(100);
    }
  }
  if (!response) throw new Error('The unpacked bundle did not respond at /health', { cause: lastConnectionError });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ok', version });
  console.log(`Verified /health from the unpacked bundle for ${version}`);
} catch (error) {
  console.error(output);
  throw error;
} finally {
  if (server?.pid && server.exitCode === null) {
    process.kill(-server.pid, 'SIGTERM');
  }
  rmSync(dir, { recursive: true, force: true });
}
