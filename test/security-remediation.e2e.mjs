// PG_BIN=/path/to/postgres/bin node --test test/security-remediation.e2e.mjs
// Creates its own private PostgreSQL cluster and sends all mail to an in-memory double.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { before, after, test } from 'node:test';
import bcrypt from 'bcrypt';
import knex from 'knex';
import { generate } from 'otplib';
import request from 'supertest';
import { createApp } from '../index.js';

const directory = await mkdtemp('/tmp/intex-security-');
const cluster = join(directory, 'pg');
const pg = (name, args) => execFileSync(join(process.env.PG_BIN || '', name), args, { stdio: 'pipe' });
const connect = user => knex({ client: 'pg', connection: { user, host: directory, database: 'postgres' } });
const owner = connect('verification_owner');
const db = connect('intex_app');
const mail = [];
const adminName = 'fictional-account-admin';
const initialPassword = 'fictional original password';
const newPassword = 'fictional recipient password';
const roles = {};
let started, adminCsrf, userCsrf, rejectMail = false;
const env = { APP_URL: 'https://local.example.invalid', RESEND_API_KEY: 'fake-test-key',
  SESSION_SECRET: randomBytes(32).toString('hex'), MFA_ENCRYPTION_KEY: randomBytes(32).toString('hex') };
const app = createApp({ database: db, env, emailFetch: async (_url, options) => {
  mail.push(JSON.parse(options.body));
  return rejectMail ? new Response(null, { status: 503 }) : Response.json({ id: 'simulated-email' });
}, openaiFetch: async () => { throw new Error('Unexpected provider call'); } });
const admin = request.agent(app);
const viewer = request.agent(app);

const csrf = response => response.text.match(/name="_csrf" value="([^"]+)"/)[1];
const post = (agent, path, token, fields = {}) => agent.post(path).type('form').send({ _csrf: token, ...fields });
const fields = (username, role = 'viewer') => ({
  username, first_name: 'Fictional', last_name: 'Recipient',
  email: username + '@example.invalid', role_id: String(roles[role]),
});
const events = () => owner('audit_history').orderBy('audit_event_id');
const emitSetup = (agent, token, expected) => agent.get('/setup-account').expect(200).then(form =>
  post(agent, '/setup-account', csrf(form), { token, password: newPassword, password_confirmation: newPassword }).expect(expected));

async function completeMfa(agent) {
  const mfa = await agent.get('/mfa').expect(200);
  const secret = mfa.text.match(/id="setup-key"[^>]*>([^<]+)/)[1];
  await post(agent, '/mfa', csrf(mfa), { mfa_code: await generate({ secret }) }).expect(200);
  return csrf(await agent.get('/login').expect(200));
}

async function firstLogin(agent, username) {
  const login = await agent.get('/login').expect(200);
  await post(agent, '/login', csrf(login), { username, password: initialPassword }).expect(302).expect('Location', '/mfa');
  return completeMfa(agent);
}

function lastToken(username) {
  const message = mail.at(-1);
  assert.deepEqual(message.to, [fields(username).email]);
  assert.doesNotMatch(message.text, /password\s*:|\$2[aby]\$\d\d\$/i);
  const url = new URL(message.text.match(/https:\/\/[^\s]+/)[0]);
  assert.equal(url.origin, env.APP_URL);
  assert.equal(url.pathname, '/setup-account');
  assert.equal(url.search, '');
  const token = new URLSearchParams(url.hash.slice(1)).get('token');
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  return token;
}

async function invite(username) {
  await post(admin, '/staff/create', adminCsrf, fields(username)).expect(303);
  const target = await owner('users').where({ username }).first();
  assert.equal(target.password_hash, null);
  const token = lastToken(username);
  const link = await owner('account_password_links').where({ user_id: target.user_id, purpose: 'setup' }).first();
  assert.equal(link.token_hash, createHash('sha256').update(token).digest('hex'));
  assert.ok(!JSON.stringify(link).includes(token));
  return { target, token };
}

before(async () => {
  pg('initdb', ['-D', cluster, '-U', 'verification_owner', '-A', 'trust', '--no-locale', '--encoding=UTF8']);
  pg('pg_ctl', ['-D', cluster, '-l', join(directory, 'pg.log'), '-o', "-c listen_addresses='' -k " + directory, '-w', 'start']);
  started = true;
  for (const file of ['sql/intex_auth_schema.sql', 'sql/intex_mfa_migration.sql', 'sql/intex_content_editor_access.sql',
    'sql/intex_password_reset_requests.sql', 'sql/intex_account_password_links.sql', 'test/field-schema.sql']) {
    await owner.raw(await readFile(file, 'utf8'));
  }
  // This variant exercises a restrictive audit-to-staff FK and a distinct application login.
  await owner.raw(`ALTER TABLE public.audit_history ADD FOREIGN KEY (staff_username) REFERENCES public.staff(username);
    CREATE ROLE intex_app LOGIN; GRANT ALL ON ALL TABLES IN SCHEMA public TO intex_app;
    GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO intex_app;`);
  const privileges = await readFile('sql/intex_audit_history_permissions.sql', 'utf8');
  await owner.raw(privileges);
  await owner.raw(privileges);
  for (const name of ['admin', 'viewer', 'staff']) {
    const [role] = await owner('roles').insert({ role_name: name }).returning('role_id');
    roles[name] = role.role_id;
  }
  for (const [username, role] of [[adminName, 'admin'], ['fictional-unprivileged', 'viewer']]) {
    const f = fields(username, role);
    await owner('users').insert({ ...f, password_hash: await bcrypt.hash(initialPassword, 4) });
    await owner('staff').insert({ username, is_active: true });
  }
  adminCsrf = await firstLogin(admin, adminName);
  userCsrf = await firstLogin(viewer, 'fictional-unprivileged');
});

after(async () => {
  await Promise.all([owner.destroy(), db.destroy()]);
  if (started) pg('pg_ctl', ['-D', cluster, '-w', 'stop']);
  await rm(directory, { recursive: true, force: true });
});

test('runtime role can append/read generated audit IDs and cannot change or remove prior rows', async () => {
  const [inserted] = await db('audit_history').insert({
    staff_username: adminName, action: 'qa', affected_table: 'qa', affected_record_key: '0', affected_field: 'qa',
  }).returning('audit_event_id');
  assert.ok(await db('audit_history').where(inserted).first());
  await assert.rejects(db('audit_history').where(inserted).update({ action: 'changed' }), { code: '42501' });
  await assert.rejects(db('audit_history').where(inserted).del(), { code: '42501' });
  await assert.rejects(db.raw('TRUNCATE public.audit_history'), { code: '42501' });
  assert.equal((await db('audit_history').where(inserted).first()).action, 'qa');
});

test('unauthorized invitation and failed mail leave no account, profile, link or audit event', async () => {
  const name = 'fictional-denied';
  const previous = await events();
  const mailCount = mail.length;
  await post(viewer, '/staff/create', userCsrf, fields(name)).expect(403);
  await post(admin, '/staff/create', '', fields(name)).expect(403);
  assert.equal(mail.length, mailCount);
  rejectMail = true;
  try {
    await post(admin, '/staff/create', adminCsrf, fields(name)).expect(502);
  } finally { rejectMail = false; }
  assert.equal(await owner('users').where({ username: name }).first(), undefined);
  assert.equal(await owner('staff').where({ username: name }).first(), undefined);
  assert.equal(await owner('account_password_links').first(), undefined);
  assert.deepEqual(await events(), previous);
  await emitSetup(request.agent(app), lastToken(name), 400);
});

test('expiry, replacement and deactivation/re-activation each invalidate prior invitations', async () => {
  const name = 'fictional-replaced';
  const { target, token } = await invite(name);
  const client = request.agent(app);
  const path = '/staff/' + target.user_id;
  await owner('account_password_links').where({ user_id: target.user_id }).update({ expires_at: new Date(0) });
  await emitSetup(client, token, 400);
  await post(viewer, path + '/reissue-invitation', userCsrf).expect(403);
  await post(admin, path + '/reissue-invitation', adminCsrf).expect(303);
  const replacement = lastToken(name);
  await post(admin, path + '/reissue-invitation', adminCsrf).expect(303);
  const revoked = lastToken(name);
  assert.notEqual(replacement, revoked);
  await emitSetup(client, replacement, 400);
  for (const is_active of ['false', 'true']) {
    await post(admin, path + '/edit', adminCsrf, { ...fields(name), is_active }).expect(303);
  }
  await emitSetup(client, revoked, 400);
  assert.equal((await owner('users').where({ user_id: target.user_id }).first()).password_hash, null);
  assert.equal(await owner('account_password_links').where({ user_id: target.user_id }).first(), undefined);
  await client.get('/change-password?result=sent').expect(302).expect('Location', '/login');
});

test('one concurrent redemption succeeds, and protected routes require MFA after setup', async () => {
  const name = 'fictional-enrollment';
  const { target, token } = await invite(name);
  const agents = [request.agent(app), request.agent(app)];
  const forms = await Promise.all(agents.map(agent => agent.get('/setup-account').expect(200)));
  const attempts = await Promise.all(agents.map((agent, i) => post(agent, '/setup-account', csrf(forms[i]),
    { token, password: newPassword, password_confirmation: newPassword })));
  assert.deepEqual(attempts.map(r => r.status).sort(), [303, 400]);
  const i = attempts.findIndex(r => r.status === 303);
  assert.equal(attempts[i].headers.location, '/mfa');
  for (const agent of agents) await agent.get('/change-password?result=sent').expect(302).expect('Location', '/login');
  await emitSetup(request.agent(app), token, 400);
  const saved = await owner('users').where({ user_id: target.user_id }).first();
  assert.ok(await bcrypt.compare(newPassword, saved.password_hash));
  assert.equal(await owner('account_password_links').where({ user_id: target.user_id }).first(), undefined);
  await completeMfa(agents[i]);
  await agents[i].get('/change-password?result=sent').expect(200);
  await agents[i].get('/staff/create').expect(403);
  const matching = (await events()).filter(row => row.action === 'create' && row.affected_table === 'users'
    && row.affected_record_key === String(target.user_id));
  assert.equal(matching.length, 1);
  assert.equal(matching[0].staff_username, adminName);
  for (const secret of [token, newPassword, saved.password_hash, saved.email]) {
    assert.ok(!JSON.stringify(await events()).includes(secret));
  }
});

test('an audit failure rolls back a role change and CRM changes retain the signed-in actor without private notes', async () => {
  const name = 'fictional-role-change';
  const { target } = await invite(name);
  const previous = await events();
  await owner.raw("ALTER TABLE audit_history ADD CONSTRAINT qa_no_role_audit CHECK (affected_field <> 'role_id') NOT VALID");
  try {
    await post(admin, '/staff/' + target.user_id + '/edit', adminCsrf, { ...fields(name, 'staff'), is_active: 'true' }).expect(500);
    assert.equal((await owner('users').where({ user_id: target.user_id }).first()).role_id, roles.viewer);
    assert.deepEqual(await events(), previous);
  } finally {
    await owner.raw('ALTER TABLE audit_history DROP CONSTRAINT qa_no_role_audit');
  }
  await post(admin, '/staff/' + target.user_id + '/edit', adminCsrf, { ...fields(name, 'staff'), is_active: 'true' }).expect(303);
  const changed = await owner('audit_history').where({
    affected_table: 'users', affected_record_key: String(target.user_id), affected_field: 'role_id',
  }).first();
  assert.equal(changed.staff_username, adminName);
  assert.equal(changed.action, 'update');
  const [inquiry] = await owner('inquiries').insert({ first_name: 'Fictional' }).returning('inquiry_id');
  await owner('crm').insert({ ...inquiry, status: 'New' });
  const crmPath = '/admin/inquiries/' + inquiry.inquiry_id;
  const notes = 'Fictional confidential notes for one inquiry.';
  const change = { owner: '', notes, status: 'Closed' };
  await post(viewer, crmPath, userCsrf, change).expect(403);
  await post(admin, crmPath, adminCsrf, change).expect(303);
  const audited = await owner('audit_history').where({ affected_table: 'crm', affected_record_key: String(inquiry.inquiry_id) });
  assert.deepEqual(audited.map(r => r.affected_field).sort(), ['internal_notes', 'status']);
  assert.ok(audited.every(r => r.staff_username === adminName && r.action === 'update' && r.timestamp));
  assert.ok(!JSON.stringify(audited).includes(notes));
  assert.equal((await owner('crm').where(inquiry).first()).internal_notes, notes);
});
