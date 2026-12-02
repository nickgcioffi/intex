// Run explicitly with PG_BIN and a local PLAYWRIGHT_MODULE (playwright-core).
// This harness creates its own empty cluster. It accepts no database URL.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { randomBytes, randomUUID } from 'node:crypto';
import knex from 'knex';
import bcrypt from 'bcrypt';
import { generate } from 'otplib';
import { createApp } from '../index.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const base = await mkdtemp(path.join(tmpdir(), 'field-sync-'));
const cluster = path.join(base, 'pg');
const socket = await mkdtemp('/tmp/field-pg-');
const pg = (program, args) => execFileSync(path.join(process.env.PG_BIN || '', program), args,
  { stdio: 'pipe', encoding: 'utf8' });
let started = false, db, server, context, page;
const staffName = 'fictional-river';
const password = 'fictional-login-password';
const passphrase = 'fictional offline passphrase';
try {
  pg('initdb', ['-D', cluster, '-U', 'field_test', '-A', 'trust', '--no-locale', '--encoding=UTF8']);
  pg('pg_ctl', ['-D', cluster, '-l', path.join(base, 'pg.log'), '-o',
    "-c listen_addresses='' -k " + socket, '-w', 'start']);
  started = true;
  db = knex({ client: 'pg', connection: { host: socket, database: 'postgres', user: 'field_test' } });
  for (const file of ['sql/intex_auth_schema.sql', 'sql/intex_mfa_migration.sql', 'test/field-schema.sql',
    'sql/intex_field_sync_migration.sql']) await db.raw(await readFile(file, 'utf8'));
  const [role, admin] = await db('roles').insert([{ role_name: 'field_staff' }, { role_name: 'admin' }]).returning('role_id');
  const [user] = await db('users').insert({ username: staffName, first_name: 'Test', last_name: 'River',
    email: 'river@example.invalid', password_hash: await bcrypt.hash(password, 4), role_id: role.role_id }).returning('user_id');
  await db('staff').insert({ username: staffName, is_active: true });
  await db('projects').insert({ project_name: 'Fictional River Orchard' });
  await db('business').insert({ name: 'Fictional Lagoon Mill' });

  server = createApp({ database: db, env: { MFA_ENCRYPTION_KEY: randomBytes(32).toString('hex') } }).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  async function launch(offline = false) {
    context = await chromium.launchPersistentContext(path.join(base, 'browser'), { headless: true, offline,
      viewport: { width: 390, height: 844 }, args: ['--no-proxy-server'] });
    page = context.pages()[0] || await context.newPage();
    page.setDefaultTimeout(8000);
  }
  const visit = route => page.goto(origin + route, { waitUntil: 'domcontentloaded' });
  const message = text => page.locator('[data-field-message]').filter({ hasText: text }).waitFor();
  const item = text => page.locator('.draft-list li').filter({ hasText: text });
  async function unlock() {
    if (await page.locator('#offline-username').count()) await page.fill('#offline-username', staffName);
    await page.fill('#offline-passphrase', passphrase);
    await page.locator('button', { hasText: 'Unlock drafts' }).click();
  }
  async function login(recovery) {
    await visit('/login');
    await page.fill('#username', staffName);
    await page.fill('#password', password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.waitForURL('**/mfa');
    const code = recovery || await generate({ secret: await page.locator('#setup-key').textContent() });
    await page.locator('[name=mfa_code]').fill(code);
    await page.locator('form button').click();
  }
  async function api(route, method, data, headers = {}) {
    return page.evaluate(async ({ route, method, data, headers, account }) => {
      const r = await fetch(route, { method, headers: { 'X-Field-Account': account, 'Content-Type': 'application/json', ...headers },
        body: data && JSON.stringify(data) });
      return { status: r.status, json: await r.json().catch(() => null) };
    }, { route, method, data, headers, account: String(user.user_id) });
  }

  await launch();
  await login();
  const recovery = await page.locator('code.text-break').allTextContents();
  await visit('/field/');
  await page.fill('#offline-passphrase', passphrase);
  await page.fill('#confirm-passphrase', passphrase);
  await page.getByRole('button', { name: 'Set up offline access' }).click();
  await message('References updated');
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await context.setOffline(true);
  await visit('/field/new-visit');
  await unlock();
  await page.selectOption('#reference-id', { label: 'Fictional River Orchard' });
  await page.fill('#draft-note', 'Fictional offline observation');
  await page.fill('#latitude', '-9.5');
  await page.fill('#longitude', '160.1');
  await page.locator('[name=consent_recorded]').check();
  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 40;
    canvas.getContext('2d').fillRect(5, 5, 20, 20);
    return canvas.toDataURL().split(',')[1];
  });
  await page.locator('#draft-photo').setInputFiles({ name: 'fictional.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
  await page.getByRole('button', { name: 'Save locally' }).click();
  await message('Saved locally');
  await context.close();
  await launch(true);
  await visit('/field/sync-status');
  assert.equal(await page.getByText('Fictional River Orchard').count(), 0);
  await unlock();
  await item('Fictional River Orchard').filter({ hasText: 'Pending' }).waitFor();
  const storage = await page.evaluate(async () => {
    const connection = await new Promise(resolve => {
      const request = indexedDB.open('intex-field-drafts');
      request.onsuccess = () => resolve(request.result);
    });
    const rows = await Promise.all([...connection.objectStoreNames].map(table => new Promise(resolve => {
      const query = connection.transaction(table).objectStore(table).getAll();
      query.onsuccess = () => resolve(query.result.map(row => ({ ciphertext: row.ciphertext instanceof ArrayBuffer,
        keys: Object.keys(row).sort(), metadata: JSON.stringify(row) })));
    })));
    connection.close();
    const cached = await (await caches.open((await caches.keys()).find(k => k.startsWith('src-field-')))).keys();
    return { rows: rows.flat(), paths: cached.map(r => new URL(r.url).pathname) };
  });
  assert.ok(storage.rows.every(row => row.ciphertext));
  assert.doesNotMatch(JSON.stringify(storage.rows), /fictional|Fictional|csrfToken|data:image|passphrase/);
  assert.ok(storage.paths.every(url => url.startsWith('/field/offline/') || url.endsWith('.mjs')));
  console.log('PASS offline creation with photo, closed browser, reopened encrypted vault offline');

  // A database-side photo failure after inserting the entry must roll back both.
  await db.raw('ALTER TABLE media ADD CONSTRAINT fictional_upload_failure CHECK (photo_bytes IS NULL)');
  await context.setOffline(false);
  await item('Fictional River Orchard').filter({ hasText: 'Failed' }).waitFor();
  assert.equal((await db('field_entries')).length, 0);
  assert.equal((await db('media')).length, 0);
  await db.raw('ALTER TABLE media DROP CONSTRAINT fictional_upload_failure');
  console.log('PASS automatic reconnect attempted upload, media failure rolled back entry and preserved draft');

  // Lose the successful HTTP response after the transaction has committed.
  let captured;
  await page.route('**/field/api/entries/*', async route => {
    captured = { url: new URL(route.request().url()).pathname, body: route.request().postDataJSON() };
    assert.equal((await route.fetch()).status(), 201);
    await route.abort('connectionreset');
  }, { times: 1 });
  await page.getByRole('button', { name: 'Sync now' }).click();
  await message('Connection interrupted');
  assert.equal((await db('field_entries')).length, 1);
  await page.getByRole('button', { name: 'Sync now' }).click();
  await item('Fictional River Orchard').filter({ hasText: 'Synchronized' }).waitFor();
  const [saved] = await db('field_entries');
  const [photo] = await db('media');
  assert.equal(saved.review_status, 'pending');
  assert.equal(saved.note, 'Fictional offline observation');
  assert.equal(photo.publication_status, 'unpublished');
  assert.equal(photo.consent_status, 'pending');
  assert.equal(photo.photo_bytes.readUInt16BE(0), 0xffd8);
  assert.equal((await db('field_entry_photos')).length, 1);
  assert.equal((await context.request.get(origin + photo.file_location)).status(), 403);
  console.log('PASS lost acknowledgement, manual retry, one linked private JPEG and one pending entry');

  const session = (await api('/field/api/references', 'GET')).json;
  const headers = { 'X-CSRF-Token': session.csrfToken };
  const url = '/field/api/entries/' + randomUUID();
  assert.equal((await api(url, 'PUT', captured.body)).status, 403);
  assert.equal((await api(url, 'PUT', captured.body, { ...headers, 'X-Field-Account': '999' })).status, 403);
  for (const changes of [{ project_id: '999' }, { project_id: null }, { date: '2026-02-31' },
    { latitude: '91' }, { review_status: 'approved' }, { consent_recorded: false }]) {
    assert.equal((await api(url, 'PUT', { ...captured.body, entry: { ...captured.body.entry, ...changes } }, headers)).status, 422);
  }
  const concurrent = await Promise.all([api(url, 'PUT', captured.body, headers), api(url, 'PUT', captured.body, headers)]);
  assert.deepEqual(concurrent.map(r => r.status).sort(), [200, 201]);
  assert.equal((await db('field_entries')).length, 2);
  assert.equal((await db('media')).length, 2);
  console.log('PASS concurrent first submission, account binding, CSRF, invalid references, consent and input validation');

  await context.setOffline(true);
  await visit('/field/business-report');
  await unlock();
  await page.fill('#reference-name', 'Fictional incomplete report');
  await page.fill('#monthly-revenue', '154.25');
  await page.getByRole('button', { name: 'Save locally' }).click();
  await message('Saved locally');
  await visit('/field/sync-status');
  await unlock();
  await item('Fictional incomplete report').waitFor();
  await context.clearCookies();
  await context.setOffline(false);
  await page.getByRole('link', { name: 'Sign in again' }).waitFor();
  await item('Fictional incomplete report').filter({ hasText: 'Failed' }).waitFor();
  await login(recovery[0]);
  await visit('/field/sync-status');
  await unlock();
  await item('Fictional incomplete report').filter({ hasText: 'Select a valid business' }).waitFor();
  await item('Fictional incomplete report').getByRole('link').click();
  await unlock();
  await page.selectOption('#reference-id', { label: 'Fictional Lagoon Mill' });
  await page.getByRole('button', { name: 'Save locally' }).click();
  await message('Saved locally');
  await visit('/field/offline/sync-status.html');
  await db('users').where(user).update({ is_active: false });
  await unlock();
  await page.getByRole('link', { name: 'Sign in again' }).waitFor();
  await item('Fictional incomplete report').filter({ hasText: 'Failed' }).waitFor();
  assert.equal((await db('field_entries')).length, 2);
  console.log('PASS expired session, reauthentication, missing reference corrected, disabled account retained draft');

  await db('users').where(user).update({ is_active: true });
  await login(recovery[1]);
  await visit('/field/sync-status');
  await unlock();
  await item('Fictional incomplete report').filter({ hasText: 'Synchronized' }).waitFor();
  assert.equal((await db('field_entries').where({ business_id: '1' }).first()).monthly_revenue, '154.25');
  console.log('PASS repaired business report persisted after account reactivation and MFA');

  await context.setOffline(true);
  await visit('/field/new-visit');
  await unlock();
  await page.selectOption('#reference-id', '1');
  await page.fill('#reference-name', 'Fictional comparison');
  await page.fill('#draft-note', 'Version on device');
  await page.getByRole('button', { name: 'Save locally' }).click();
  await message('Saved locally');
  await visit('/field/sync-status');
  await unlock();
  const editHref = await item('Fictional comparison').getByRole('link').getAttribute('href');
  const id = new URL(editHref, origin).searchParams.get('edit');
  // Seed a different server version while the browser is still offline.
  await db('field_entries').insert({ ...saved, field_entry_id: undefined, client_uuid: id, note: 'Version on server' });
  await context.setOffline(false);
  await item('Fictional comparison').getByRole('link', { name: 'Compare versions' }).click();
  await unlock();
  await page.getByText('Version on device', { exact: true }).waitFor();
  await page.getByText('Version on server', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Accept saved server version' }).click();
  await page.waitForFunction(() => !document.body.textContent.includes('Accept saved server version'));
  assert.equal((await db('field_entries').where({ client_uuid: id })).length, 1);
  console.log('PASS conflicting versions compared and acknowledged without overwriting or duplicating the server entry');

  // Remove a previously cached project while the browser is offline.
  const [temporary] = await db('projects').insert({ project_name: 'Fictional Temporary Plot' }).returning('project_id');
  await visit('/field/new-visit');
  await unlock();
  await message('References updated');
  await context.setOffline(true);
  await page.selectOption('#reference-id', String(temporary.project_id));
  await page.fill('#reference-name', 'Fictional revised visit');
  await page.getByRole('button', { name: 'Save locally' }).click();
  await message('Saved locally');
  await visit('/field/sync-status');
  await unlock();
  await db('projects').where(temporary).del();
  await context.setOffline(false);
  await item('Fictional revised visit').filter({ hasText: 'selected project is unavailable' }).waitFor();
  await item('Fictional revised visit').getByRole('link').click();
  await unlock();
  await message('References updated');
  await context.setOffline(true);
  await page.selectOption('#reference-id', '1');
  await page.getByRole('button', { name: 'Save locally' }).click();
  await message('Saved locally');
  await context.setOffline(false);
  await message('This entry is on the server');
  assert.equal((await db('field_entries')).length, 5);
  console.log('PASS stale project retained offline, corrected visit synchronized automatically on reconnect');

  await db('staff').where({ username: staffName }).update({ is_active: false });
  assert.equal((await api('/field/api/references', 'GET')).status, 403);
  await db('staff').where({ username: staffName }).update({ is_active: true });
  await db('users').where(user).update({ role_id: (await db('roles').insert({ role_name: 'Viewer' }).returning('role_id'))[0].role_id });
  assert.equal((await api('/field/api/references', 'GET')).status, 403);

  assert.doesNotMatch(await (await context.request.get(origin + '/impact-map')).text(), /Fictional River Orchard/);
  await db('users').where(user).update({ role_id: admin.role_id });
  await visit('/admin/field-review');
  const article = page.locator('article').filter({ hasText: 'Fictional offline observation' }).first();
  await article.getByRole('button', { name: 'Approve entry' }).click();
  assert.equal((await db('field_entries').where({ review_status: 'approved' })).length, 1);
  assert.match(await (await context.request.get(origin + '/impact-map')).text(), /Fictional River Orchard/);
  assert.equal((await context.request.get(origin + photo.file_location)).status(), 200);
  assert.equal((await db('media').first()).publication_status, 'unpublished');
  console.log('PASS revoked role and inactive profile denied, staff review and consent gated map, media remained private');

  const second = 'fictional-fern';
  await db('users').insert({ username: second, first_name: 'Test', last_name: 'Fern', email: 'fern@example.invalid',
    password_hash: await bcrypt.hash(password, 4), role_id: role.role_id });
  await db('staff').insert({ username: second, is_active: true });
  await visit('/login');
  await page.fill('#username', second);
  await page.fill('#password', password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL('**/mfa');
  await page.fill('[name=mfa_code]', await generate({ secret: await page.locator('#setup-key').textContent() }));
  await page.locator('form button').click();
  await visit('/field/');
  await page.fill('#offline-passphrase', 'second fictional passphrase');
  await page.fill('#confirm-passphrase', 'second fictional passphrase');
  await page.getByRole('button', { name: 'Set up offline access' }).click();
  await message('References updated');
  await page.getByText('No entries on this device').waitFor();
  await visit('/field/offline/sync-status.html');
  await unlock(); // First vault + second user's real cookie.
  await page.getByRole('link', { name: 'Sign in again' }).waitFor();
  assert.equal((await db('field_entries')).length, 5);
  console.log('PASS second account saw an empty vault and could not sync the first account’s drafts');
} finally {
  await context?.close();
  if (server) await new Promise(resolve => server.close(resolve));
  await db?.destroy();
  if (started) pg('pg_ctl', ['-D', cluster, '-w', 'stop']);
  await rm(base, { recursive: true, force: true });
  await rm(socket, { recursive: true, force: true });
}
