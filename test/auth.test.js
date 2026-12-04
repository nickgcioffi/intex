// Exercise password sign-in, MFA enrollment, and returning sessions with a test database and cookie store.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import session from 'express-session';
import bcrypt from 'bcrypt';
import { generate } from 'otplib';
import { createApp } from '../index.js';

const password = 'test-password';
const password_hash = await bcrypt.hash(password, 4);
const token = response => response.text.match(/name="_csrf" value="([^"]+)"/)[1];
const setupKey = response => response.text.match(/id="setup-key"[^>]*>([^<]+)/)[1];

// Model the rows and transaction boundary in memory. The HTTP flow and crypto are real.
// Build a small database stand-in and test app so each scenario controls its accounts and MFA state.
function fixture(t, overrides = {}) {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const user = { user_id: 1, username: 'test-user', password_hash, is_active: true,
    role_name: 'Admin', ...overrides };
  let mfa;
  const audit = [];
  function database(table) {
    assert.ok(['users', 'user_mfa', 'inquiries', 'field_entries as e', 'audit_history'].includes(table));
    let conditions;
    let includeEnrollment = false;
    let counting = false;
    function save(row) {
      // Match the PostgreSQL constraint tying the encrypted secret to the accepted step.
      assert.equal(row.encrypted_secret == null, row.last_totp_step == null);
      if (typeof row.recovery_code_hashes === 'string') {
        row.recovery_code_hashes = JSON.parse(row.recovery_code_hashes);
      }
      mfa = row;
    }
    const query = {
      where(filter) { conditions = filter; return query; },
      join() { return query; },
      leftJoin() { includeEnrollment = true; return query; },
      whereIn(column, ids) {
        assert.equal(column, 'users.user_id');
        assert.deepEqual(ids, [user.user_id, user.user_id]);
        return query;
      },
      orderBy() { return query; },
      whereRaw() { return query; },
      whereNotNull() { return query; },
      count() { counting = true; return query; },
      forUpdate() { return query; },
      async first() {
        if (counting) return { total: '0' };
        const row = table === 'users' ? { ...user, ...(includeEnrollment && { encrypted_secret: mfa?.encrypted_secret }) } : mfa;
        if (!row) return undefined;
        const matches = Object.entries(conditions).every(([key, value]) =>
          row[key.replace(/^users\./, '')] === value);
        return matches ? structuredClone(row) : undefined;
      },
      async insert(row) {
        if (table === 'audit_history') {
          audit.push(structuredClone(row));
          return;
        }
        assert.equal(mfa, undefined);
        save({ recovery_code_hashes: [], ...row });
      },
      async update(changes) {
        assert.equal(conditions.user_id, mfa.user_id);
        save({ ...mfa, ...changes });
      },
      async select() {
        assert.equal(table, 'users');
        return [structuredClone(user)];
      },
      async del(returning) {
        assert.equal(table, 'user_mfa');
        assert.equal(conditions.user_id, mfa.user_id);
        assert.equal(returning, 'encrypted_secret IS NOT NULL AS enrolled');
        const enrolled = mfa.encrypted_secret != null;
        mfa = undefined;
        return [{ enrolled }];
      },
    };
    return query;
  }
  database.raw = sql => sql;
  database.fn = { now: () => new Date(now) };
  let queue = Promise.resolve();
  database.transaction = work => {
    const transaction = queue.then(() => work(database));
    queue = transaction.catch(() => {});
    return transaction;
  };
  const store = new session.MemoryStore();
  const app = createApp({ database, sessionStore: store,
    env: { SESSION_SECRET: 'test-only-session-secret', MFA_ENCRYPTION_KEY: randomBytes(32).toString('hex') } });
  return { app, store, user, audit, row: () => mfa, advance: ms => { now += ms; } };
}

// Open the login form and submit credentials with the form's CSRF token.
async function passwordStep(agent, credentials = {}) {
  const form = await agent.get('/login').expect(200);
  return agent.post('/login').type('form').send({
    _csrf: token(form), username: 'test-user', password, ...credentials,
  });
}

async function challenge(agent) {
  const signedIn = await passwordStep(agent);
  assert.equal(signedIn.status, 302);
  assert.equal(signedIn.headers.location, '/mfa');
  return { signedIn, form: await agent.get('/mfa').expect(200) };
}

function submit(agent, form, code, fields = {}) {
  return agent.post('/mfa').type('form').send({ _csrf: token(form), mfa_code: code, ...fields });
}

function currentCode(secret) {
  return generate({ secret, epoch: Math.floor(Date.now() / 1000) });
}

// Complete first-time MFA enrollment and read the recovery codes from the response.
async function enroll(agent) {
  const { signedIn, form } = await challenge(agent);
  const secret = setupKey(form);
  const response = await submit(agent, form, await currentCode(secret)).expect(200);
  const codes = [...response.text.matchAll(/<code class="text-break">([a-f0-9]{32})<\/code>/g)]
    .map(match => match[1]);
  return { signedIn, form, response, secret, codes };
}

test('enrollment requires an authenticator code and stores encrypted secrets and hashed recovery codes', async t => {
  const { app, row } = fixture(t);
  const agent = request.agent(app);
  const { form, response, signedIn, secret, codes } = await enroll(agent);
  assert.match(form.text, /data:image\/png;base64,/);
  assert.match(form.headers['cache-control'], /no-store/);
  assert.equal(codes.length, 8);
  assert.equal(new Set(codes).size, 8);
  assert.equal(row().recovery_code_hashes.length, 8);
  assert.ok(row().recovery_code_hashes.every(hash => /^[a-f0-9]{64}$/.test(hash)));
  assert.equal(row().encrypted_secret.includes(secret), false);
  assert.equal(JSON.stringify(row()).includes(codes[0]), false);
  assert.ok(row().last_totp_step > 0);
  assert.notEqual(response.headers['set-cookie'][0].split(';')[0], signedIn.headers['set-cookie'][0].split(';')[0]);
  await agent.get('/dashboard').expect(200);
  await agent.get('/mfa').expect(302).expect('Location', '/login');
});

test('an administrator self-reset forwards an asynchronous session-store error after deleting and auditing MFA', async t => {
  const { app, store, user, row, audit } = fixture(t);
  const agent = request.agent(app);
  await enroll(agent);
  const dashboard = await agent.get('/dashboard').expect(200);
  const destroy = t.mock.method(store, 'destroy', (_id, callback) => {
    setImmediate(callback, new Error('Test session store failure'));
  });

  await agent.post(`/staff/${user.user_id}/reset-mfa`).type('form').send({ _csrf: token(dashboard) })
    .timeout(5000).expect(500, 'An error occurred. Please try again.');
  assert.equal(destroy.mock.callCount(), 1);
  assert.equal(row(), undefined);
  assert.deepEqual(audit, [{ staff_username: user.username, action: 'reset', affected_table: 'user_mfa',
    affected_record_key: String(user.user_id), affected_field: 'enrollment',
    previous_value: '{"enrollment_present":true}', new_value: '{"enrollment_present":false}', timestamp: new Date(Date.now()),
  }]);
});

test('a returning user must verify a new code and is redirected to the dashboard', async t => {
  const { app, advance } = fixture(t);
  const { secret } = await enroll(request.agent(app));
  const agent = request.agent(app);
  advance(30_000);
  const { form } = await challenge(agent);
  assert.doesNotMatch(form.text, /setup-key|data:image/);
  await agent.get('/dashboard').expect(302).expect('Location', '/login');
  await submit(agent, form, await currentCode(secret)).expect(302).expect('Location', '/dashboard');
  const dashboard = await agent.get('/dashboard').expect(200);
  await agent.post('/logout').type('form').send({ _csrf: token(dashboard) }).expect(302);
  await agent.get('/dashboard').expect(302).expect('Location', '/login');
});

test('invalid codes cannot complete enrollment and the account limit survives a new session', async t => {
  const { app, row } = fixture(t);
  const agent = request.agent(app);
  const { form } = await challenge(agent);
  const correct = await currentCode(setupKey(form));
  const wrong = correct === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i++) await submit(agent, form, wrong).expect(401);
  assert.equal(row().encrypted_secret, undefined);
  const second = request.agent(app);
  const { form: next } = await challenge(second);
  await submit(second, next, await currentCode(setupKey(next))).expect(429);
  await second.get('/dashboard').expect(302);
});

test('expired authenticator codes and expired MFA challenges are rejected', async t => {
  const { app, advance } = fixture(t);
  const agent = request.agent(app);
  const { form } = await challenge(agent);
  const secret = setupKey(form);
  const stale = await currentCode(secret);
  advance(90_000);
  await submit(agent, form, stale).expect(401);
  advance(5 * 60_000);
  await submit(agent, form, await currentCode(secret)).expect(302).expect('Location', '/login');
  await agent.get('/dashboard').expect(302);
});

test('a TOTP step can only be used once across concurrent challenges', async t => {
  const { app, advance } = fixture(t);
  const { secret } = await enroll(request.agent(app));
  advance(30_000);
  const agents = [request.agent(app), request.agent(app)];
  const challenges = await Promise.all(agents.map(challenge));
  const code = await currentCode(secret);
  const responses = await Promise.all(agents.map((agent, i) => submit(agent, challenges[i].form, code)));
  assert.deepEqual(responses.map(result => result.status).sort(), [302, 401]);
});

test('a recovery code works once, even when two pending sessions submit it', async t => {
  const { app, row } = fixture(t);
  const { codes } = await enroll(request.agent(app));
  const agents = [request.agent(app), request.agent(app)];
  const challenges = await Promise.all(agents.map(challenge));
  const responses = await Promise.all(agents.map((agent, i) => submit(agent, challenges[i].form, codes[0])));
  assert.deepEqual(responses.map(result => result.status).sort(), [302, 401]);
  assert.equal(row().recovery_code_hashes.length, 7);
});

test('password-only sessions, missing CSRF tokens, and wrong credentials cannot bypass MFA', async t => {
  const { app } = fixture(t);
  const agent = request.agent(app);
  await agent.post('/mfa').send({ mfa_code: '123456', userID: 1, mfaVerified: true }).expect(302);
  assert.equal((await passwordStep(agent, { password: 'wrong' })).status, 401);
  const { form } = await challenge(agent);
  await agent.get('/dashboard').expect(302).expect('Location', '/login');
  await submit(agent, form, await currentCode(setupKey(form)), { _csrf: '' }).expect(403);
  await agent.get('/dashboard').expect(302);
});

test('field staff can open the field menu after MFA without access to the staff dashboard', async t => {
  const { app, user } = fixture(t, { role_name: 'field_staff' });
  const agent = request.agent(app);
  await agent.get('/field').expect(302).expect('Location', '/login');
  await agent.get('/field/new-visit').expect(302).expect('Location', '/login');
  await enroll(agent);
  await agent.get('/dashboard').expect(302).expect('Location', '/field/');
  await agent.get('/field').expect(302).expect('Location', '/field/');
  const menu = await agent.get('/field/').expect(200);
  assert.match(menu.text, /data-field-mode="setup" data-account-id="1" data-username="test-user"/);
  assert.equal(menu.headers['cache-control'], 'no-store');
  assert.doesNotMatch(menu.text, /href="\/dashboard"/);
  assert.match(menu.text, /<script src="\/field\/register-sw\.js" defer><\/script>/);
  await request(app).get('/field/register-sw.js').expect(200).expect('Content-Type', /javascript/);
  await request(app).get('/field/sw.js').expect(200).expect('Content-Type', /javascript/);
  for (const [route, label] of [['/field/new-visit', 'Record a visit'],
    ['/field/business-report', 'Update a business'], ['/field/sync-status', 'Saved work and sending']]) {
    const linkStart = menu.text.indexOf('href="' + route + '"');
    assert.notEqual(linkStart, -1, 'Missing field route: ' + route);
    const linkEnd = menu.text.indexOf('</a>', linkStart);
    assert.notEqual(linkEnd, -1, 'Missing closing link for: ' + route);
    assert.ok(menu.text.slice(linkStart, linkEnd).includes(label), 'Missing label for: ' + route);
    const destination = await agent.get(route).expect(200);
    assert.match(destination.text, /href="\/field\/">Back to field menu/);
  }
  await agent.get('/admin/content-editor').expect(403);
  await agent.get('/admin/editor-access').expect(403);
  user.can_edit_content = true;
  assert.match((await agent.get('/field/').expect(200)).text, /href="\/admin\/content-editor"/);
  user.can_edit_content = false;
  assert.doesNotMatch((await agent.get('/field/').expect(200)).text, /href="\/admin\/content-editor"/);
  user.role_name = 'Viewer';
  await agent.get('/dashboard').expect(302).expect('Location', '/admin/content-editor');
  await agent.get('/field').expect(403);
  const fieldMenuToken = token(menu);
  await agent.post('/admin/content-editor/1').type('form').send({
    _csrf: fieldMenuToken, action: 'save', description: 'Viewer cannot save this',
  }).expect(403);
  user.role_name = 'staff';
  await agent.get('/dashboard').expect(200);
  const staffMenu = await agent.get('/field/').expect(200);
  assert.match(staffMenu.text, /href="\/dashboard"[^>]*>.*Staff dashboard/);
  assert.match(staffMenu.text, /href="\/css\/field-workspace\.css"/);
  user.is_active = false;
  await agent.get('/dashboard').expect(302).expect('Location', '/login');
  await agent.get('/field').expect(302).expect('Location', '/login');
});
