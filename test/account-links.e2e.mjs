// Run with PG_BIN pointing to the PostgreSQL tools. The suite creates its own local cluster.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import bcrypt from 'bcrypt';
import knex from 'knex';
import { generate } from 'otplib';
import request from 'supertest';
import { createApp } from '../index.js';

const directory = await mkdtemp('/tmp/account-links-');
const cluster = join(directory, 'pg');
const pg = (command, args) => execFileSync(join(process.env.PG_BIN || '', command), args);
const csrf = response => response.text.match(/name="_csrf" value="([^"]+)"/)[1];
const tokenHash = token => createHash('sha256').update(token).digest('hex');
const setupPath = '/setup-account';
const resetPath = '/reset-password';
let database, server, started = false;
try {
  pg('initdb', ['-D', cluster, '-U', 'account_test', '-A', 'trust', '--no-locale', '--encoding=UTF8']);
  pg('pg_ctl', ['-D', cluster, '-l', join(directory, 'pg.log'), '-o',
    `-c listen_addresses='' -k ${directory}`, '-w', 'start']);
  started = true;
  database = knex({ client: 'pg', connection: { host: directory, database: 'postgres', user: 'account_test' } });
  for (const file of ['sql/intex_auth_schema.sql', 'sql/intex_mfa_migration.sql', 'sql/intex_content_editor_access.sql',
    'sql/intex_password_reset_requests.sql', 'test/field-schema.sql']) {
    await database.raw(await readFile(file, 'utf8'));
  }
  const [adminRole, viewerRole] = await database('roles').insert([
    { role_name: 'admin' }, { role_name: 'viewer' },
  ]).returning('role_id');
  const administrator = { username: 'fictional-admin', first_name: 'Fictional', last_name: 'Admin',
    email: 'admin@example.invalid', role_id: adminRole.role_id };
  const adminPassword = 'fictional-existing-password';
  const adminHash = await bcrypt.hash(adminPassword, 4);
  await database('users').insert({ ...administrator, password_hash: adminHash });
  await database('staff').insert({ username: administrator.username, is_active: true });
  await database.raw(await readFile('sql/intex_account_password_links.sql', 'utf8'));
  assert.equal((await database('users').where({ username: administrator.username }).first()).password_hash, adminHash);

  const emails = [];
  let rejectEmail = false;
  const emailFetch = async (_url, { body }) => {
    const email = JSON.parse(body);
    emails.push(email);
    return rejectEmail ? Response.json({ error: email.text }, { status: 503 }) : Response.json({ id: randomUUID() });
  };
  const app = createApp({ database, emailFetch, env: { APP_URL: 'http://localhost:3000',
    MFA_ENCRYPTION_KEY: randomBytes(32).toString('hex'), RESEND_API_KEY: 'fictional-provider-key' } });
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const admin = request.agent(server);
  const contenders = [request.agent(server), request.agent(server)];
  const asForm = (agent, path, values) => agent.post(path).type('form').send(values);
  async function enroll(agent) {
    const form = await agent.get('/mfa').expect(200);
    const secret = form.text.match(/id="setup-key"[^>]*>([^<]+)/)[1];
    const result = await asForm(agent, '/mfa', { _csrf: csrf(form), mfa_code: await generate({ secret }) }).expect(200);
    assert.match(result.text, /Save your recovery codes/);
  }
  const login = await admin.get('/login').expect(200);
  await asForm(admin, '/login', { _csrf: csrf(login), username: administrator.username, password: adminPassword }).expect(302);
  await enroll(admin);

  const member = { username: 'fictional-viewer', first_name: 'Fictional', last_name: 'Viewer',
    email: 'viewer@example.invalid', role_id: String(viewerRole.role_id) };
  const adminCsrf = csrf(await admin.get('/staff/create').expect(200));
  await asForm(admin, '/staff/create', { _csrf: adminCsrf, ...member }).expect(303);
  const original = await database('users').where({ username: member.username }).first();
  assert.equal(original.password_hash, null);
  const { user_id } = original;
  const links = purpose => database('account_password_links').where({ user_id, purpose });
  function latestToken(path) {
    const email = emails.at(-1);
    assert.deepEqual(email.to, [member.email]);
    const url = new URL(email.text.match(/https?:\/\/[^\s]+/)[0]);
    assert.equal(url.pathname, path);
    assert.equal(url.search, '');
    return new URLSearchParams(url.hash.slice(1)).get('token');
  }
  const firstToken = latestToken(setupPath);
  assert.equal((await links('setup').first()).token_hash, tokenHash(firstToken));
  assert.doesNotMatch(emails.at(-1).text, /^Password:/mi);
  const [first, second] = contenders;
  const linkCsrf = await Promise.all(contenders.map(agent => agent.get(setupPath).expect(200).then(csrf)));
  const chosenPassword = 'fictional-recipient-chosen-password';
  const redeem = (index, token) => asForm(contenders[index], setupPath, { _csrf: linkCsrf[index], token,
    password: chosenPassword, password_confirmation: chosenPassword });
  const resend = (status = 303) => asForm(admin, `/staff/${user_id}/reissue-invitation`, { _csrf: adminCsrf }).expect(status);
  rejectEmail = true;
  await resend(502);
  rejectEmail = false;
  assert.equal((await links('setup').first()).token_hash, tokenHash(firstToken));

  let currentToken = firstToken;
  for (const changes of [{ role_id: adminRole.role_id }, { email: 'changed@example.invalid' }, { is_active: false }]) {
    const restore = Object.fromEntries(Object.keys(changes).map(key => [key, original[key]]));
    await database('users').where({ user_id }).update(changes);
    await database('users').where({ user_id }).update(restore);
    await redeem(0, currentToken).expect(400);
    await resend();
    currentToken = latestToken(setupPath);
  }
  await links('setup').update({ expires_at: database.raw("clock_timestamp() - interval '1 second'") });
  await redeem(0, currentToken).expect(400);
  await resend();
  const setupToken = latestToken(setupPath);
  const redemption = await Promise.all([redeem(0, setupToken), redeem(1, setupToken)]);
  assert.deepEqual(redemption.map(response => response.status).sort(), [303, 400]);
  const enrolled = redemption[0].status === 303 ? first : second;
  await enrolled.get('/dashboard').expect(302).expect('Location', '/login');
  await enroll(enrolled);
  await enrolled.get('/dashboard').expect(302).expect('Location', '/admin/content-editor');
  assert.equal(await links('setup').first(), undefined);
  await resend(409);

  const resetCsrf = csrf(await enrolled.get(resetPath).expect(200));
  const requestReset = (status = 303) => asForm(enrolled, '/change-password', { _csrf: resetCsrf }).expect(status);
  await requestReset();
  const supersededResetToken = latestToken(resetPath);
  await requestReset();
  const resetToken = latestToken(resetPath);
  assert.notEqual(resetToken, supersededResetToken);
  const storedReset = await links('reset').first();
  assert.equal(storedReset.token_hash, tokenHash(resetToken));
  rejectEmail = true;
  await requestReset(502);
  assert.deepEqual(await links('reset').first(), storedReset);
  const resetAgent = request.agent(server);
  const newPassword = 'fictional-replacement-password';
  const resetForm = csrf(await resetAgent.get(resetPath).expect(200));
  const reset = token => asForm(resetAgent, resetPath, { _csrf: resetForm, token,
    password: newPassword, password_confirmation: newPassword });
  await reset(supersededResetToken).expect(400);
  await reset(resetToken).expect(303).expect('Location', '/login?result=password-changed');
  const updated = await database('users').where({ user_id }).first('password_hash');
  assert.equal(await bcrypt.compare(newPassword, updated.password_hash), true);
  await enrolled.get('/dashboard').expect(302).expect('Location', '/login');
  assert.equal(await links('reset').first(), undefined);

  console.log('PASS account links revoke on changes, retry safely after provider failures, and redeem once under concurrent requests');
} finally {
  if (server) await new Promise(resolve => server.close(resolve));
  if (database) await database.destroy();
  if (started) pg('pg_ctl', ['-D', cluster, '-m', 'fast', '-w', 'stop']);
  await rm(directory, { recursive: true, force: true });
}
