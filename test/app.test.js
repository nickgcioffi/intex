import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp, databaseConfig, createDatabasePool } from '../index.js';

test('health works without a database and identifies deployed version', async () => {
  const response = await request(createApp({ version: 'abc123' })).get('/health').expect(200);
  assert.deepEqual(response.body, { status: 'ok', version: 'abc123' });
  assert.equal(response.headers['x-powered-by'], undefined);
});
test('root and missing routes have predictable responses', async () => {
  const app = createApp();
  await request(app).get('/').expect(200).expect('Content-Type', /html/);
  await request(app).get('/missing').expect(404, { error: 'Not found' });
});
test('database is opt-in and remote connections require verified TLS', () => {
  assert.equal(createDatabasePool({}), null);
  assert.equal(databaseConfig({ DATABASE_URL: 'postgres://u:p@localhost/db' }).ssl, false);
  assert.throws(() => databaseConfig({ DATABASE_URL: 'postgres://u:p@rds.example/db' }), /CA_FILE/);
  assert.throws(() => databaseConfig({ DATABASE_URL: 'postgres://u:p@localhost/db?sslmode=disable' }), /TLS/);
  assert.throws(() => databaseConfig({ DATABASE_URL: 'https://example.com' }), /PostgreSQL/);
});

test('remote database config verifies certificates and forbids host/TLS URL overrides', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'intex-db-'));
  try {
    const ca = path.join(dir, 'ca.pem');
    writeFileSync(ca, 'test-ca');
    const config = databaseConfig({ DATABASE_URL: 'postgres://u:p@database.example/db', DB_SSL_CA_FILE: ca });
    assert.equal(config.ssl.rejectUnauthorized, true);
    assert.equal(config.ssl.ca, 'test-ca');
    for (const query of ['ssl=0', 'sslmode=disable', 'host=remote.example']) {
      assert.throws(() => databaseConfig({ DATABASE_URL: `postgres://u:p@localhost/db?${query}` }), /overrides/);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a loopback tunnel can use TLS and verify the remote certificate name', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'intex-tunnel-'));
  try {
    const ca = path.join(dir, 'ca.pem');
    writeFileSync(ca, 'test-ca');
    const hostname = 'database.example';
    const config = databaseConfig({ DB_HOST: '127.0.0.1', DB_NAME: 'intex', DB_SSL: 'true',
      DB_SSL_CA: ca, DB_SSL_SERVERNAME: hostname });
    assert.equal(config.ssl.rejectUnauthorized, true);
    assert.equal(config.ssl.ca, 'test-ca');
    assert.equal(config.ssl.servername, hostname);
    assert.equal(config.ssl.checkServerIdentity('localhost', { subjectaltname: 'DNS:' + hostname }), undefined);
    assert.equal(config.ssl.checkServerIdentity('localhost', { subjectaltname: 'DNS:localhost' }).code,
      'ERR_TLS_CERT_ALTNAME_INVALID');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
