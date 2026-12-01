import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import session from 'express-session';
import bcrypt from 'bcrypt';
import { createApp } from '../index.js';

const password = 'test-password';
const password_hash = await bcrypt.hash(password, 4);
const token = response => response.text.match(/name="_csrf" value="([^"]+)"/)[1];

function fixture(role_name = 'admin') {
  const user = { user_id: 1, first_name: 'Test', last_name: 'User', email: 'test@example.com',
    is_active: true, password_hash, role_name };
  const database = { query: async (sql, params) => {
    assert.match(sql, /\$1/);
    const found = sql.includes('password_hash') ? params[0] === user.email :
      params[0] === user.user_id && user.is_active;
    return { rows: found ? [{ ...user }] : [] };
  } };
  const app = createApp({ database, sessionStore: new session.MemoryStore(),
    env: { SESSION_SECRET: 'test-only-session-secret' } });
  return { app, user, agent: request.agent(app) };
}
async function login(agent, values = {}) {
  const form = await agent.get('/login').expect(200);
  return agent.post('/login').type('form').send({
    _csrf: token(form), email: 'test@example.com', password, ...values,
  });
}

test('anonymous users cannot open any protected page', async () => {
  const { app } = fixture();
  for (const route of ['/admin', '/admin/dashboard', '/admin/content-editor',
    '/admin/field-review', '/admin/inquiries', '/admin/inquiry-detail',
    '/admin/university-review', '/admin/university-milestones',
    '/field/new-visit', '/field/business-report', '/field/sync-status', '/field/sync-conflict']) {
    await request(app).get(route).expect(302).expect('Location', '/login');
  }
});

test('login rotates session, authenticates, and logout revokes access', async () => {
  const { agent } = fixture();
  const form = await agent.get('/login').expect(200);
  const originalCookie = form.headers['set-cookie'][0].split(';')[0];
  const signedIn = await agent.post('/login').type('form').send({
    _csrf: token(form), email: 'test@example.com', password,
  }).expect(302).expect('Location', '/admin/dashboard');
  assert.notEqual(signedIn.headers['set-cookie'][0].split(';')[0], originalCookie);
  assert.match(signedIn.headers['set-cookie'][0], /HttpOnly/);
  assert.match(signedIn.headers['set-cookie'][0], /SameSite=Lax/);
  const dashboard = await agent.get('/admin/dashboard').expect(200);
  assert.match(dashboard.text, /Welcome, Test/);
  await agent.post('/logout').type('form').send({ _csrf: token(dashboard) })
    .expect(302).expect('Location', '/');
  await agent.get('/admin/dashboard').expect(302).expect('Location', '/login');
});

test('invalid, unknown and inactive users receive the same login error', async () => {
  const { agent, user } = fixture();
  const wrong = await login(agent, { password: 'wrong' });
  assert.equal(wrong.status, 401);
  const unknown = await login(agent, { email: "' OR true --" });
  assert.equal(unknown.status, 401);
  user.is_active = false;
  const disabled = await login(agent);
  assert.equal(disabled.status, 401);
  for (const response of [wrong, unknown, disabled]) {
    assert.match(response.text, /Invalid email or password/);
  }
});

test('disabled accounts lose existing sessions and field reps cannot use admin pages', async () => {
  const { agent, user } = fixture('field_rep');
  const response = await login(agent);
  assert.equal(response.headers.location, '/field/new-visit');
  await agent.get('/field/new-visit').expect(200);
  await agent.get('/admin/dashboard').expect(403);
  user.is_active = false;
  await agent.get('/field/new-visit').expect(302).expect('Location', '/login');
});

test('POST forms require CSRF tokens and validate field types', async () => {
  const { agent } = fixture();
  await agent.post('/login').send({ email: 'test@example.com', password }).expect(403);
  const form = await agent.get('/login');
  await agent.post('/login').send({ _csrf: token(form), email: {}, password }).expect(400);
  await login(agent);
  await agent.post('/logout').expect(403);
  await agent.get('/admin/dashboard').expect(200);
});

test('login throttles repeated attempts', async () => {
  const { agent } = fixture();
  const form = await agent.get('/login');
  for (let i = 0; i < 10; i++) {
    await agent.post('/login').send({ _csrf: token(form), email: 'test@example.com', password: 'wrong' }).expect(401);
  }
  await agent.post('/login').send({ _csrf: token(form), email: 'test@example.com', password }).expect(429);
});

test('public routes and health work without a database; login explains missing configuration', async () => {
  const agent = request.agent(createApp({ env: {} }));
  for (const route of ['/', '/about', '/ourwork', '/pillar/1', '/impact-map',
    '/accountability', '/getinvolved', '/contact', '/businesses', '/business/1',
    '/university-projects', '/university-application', '/css/styles.css', '/health']) {
    await agent.get(route).expect(200);
  }
  assert.equal((await login(agent)).status, 503);
});

test('production serves public pages while authentication is unconfigured', async () => {
  const app = createApp({ env: { NODE_ENV: 'production' } });
  await request(app).get('/').expect(200);
  await request(app).get('/health').expect(200);
  await request(app).get('/login').expect(503);
  await request(app).post('/login').expect(503);
  await request(app).get('/admin/dashboard').expect(302).expect('Location', '/login');
});
