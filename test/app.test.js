// Use HTTP requests against the Express app to check public responses and database settings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import knex from 'knex';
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
  const app = createApp({ env: { PUBLIC_FIELD_RESULTS: 'true' } });
  const home = await request(app).get('/').expect(200).expect('Content-Type', /html/);
  assert.match(home.text, /Impact highlights will appear/);
  assert.doesNotMatch(home.text, /home-outcome-grid|Data unavailable/);
  await request(app).get('/missing').expect(404, { error: 'Not found' });
});
test('Our Work omits report summaries and pillar pages handle unavailable impact', async () => {
  const client = request(createApp({ env: { PUBLIC_FIELD_RESULTS: 'true' } }));
  const overview = await client.get('/ourwork').expect(200);
  assert.doesNotMatch(overview.text, /class="metric-grid"|class="pillar-report-date"|Data unavailable/);
  for (const [route, metricCount] of [['/pillar/education', 1], ['/pillar/basic-needs', 1], ['/pillar/job-creation', 4]]) {
    const page = await client.get(route).expect(200);
    assert.match(page.text, /class="button button-outline" href="\/ourwork"[^\n]+Back to Our Work/);
    assert.equal((page.text.match(/<strong>—<\/strong>/g) || []).length, metricCount);
    assert.equal((page.text.match(/Data unavailable/g) || []).length, metricCount);
    assert.doesNotMatch(page.text, /No visits recorded|<time datetime=/);
  }
});
test('public documents retain their existing copy and back links without database versions', async () => {
  const client = request(createApp({ env: {} }));
  const documents = [
    ['/annual-report', /annual report will be posted/, /href="\/accountability"[^>]*>.*Back to Accountability/],
    ['/privacy', /<h2>2\. Information we collect<\/h2>[\s\S]*<li>Your name and contact information\.<\/li>/,
      /href="\/accountability"[^>]*>.*Back to Accountability/],
    ['/usage', /<a href="\/privacy">Privacy Policy<\/a>/, /href="\/" data-go-back/],
  ];
  for (const [route, copy, backLink] of documents) {
    const response = await client.get(route).expect(200);
    assert.match(response.text, copy);
    assert.match(response.text, backLink);
    assert.doesNotMatch(response.text, /Last updated <time/);
    await client.get(`/admin/content-editor/pages${route}`).expect(302).expect('Location', '/login');
  }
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

test('impact map keeps all approved pins while showing three unique projects per page', async (t) => {
  const database = knex({ client: 'pg' });
  t.after(() => database.destroy());
  const rows = Array.from({ length: 10 }, (_, index) => ({
    project_id: index + 1, project_name: `Project ${index + 1}`, project_community: 'Sample community',
    latitude: '-9.4456', longitude: '159.9729',
  }));
  rows.splice(1, 0, { ...rows[0], project_name: 'Older duplicate location' });
  t.mock.method(database.client, 'acquireConnection', async () => ({}));
  t.mock.method(database.client, 'releaseConnection', async () => {});
  t.mock.method(database.client, '_query', async (_connection, query) => {
    if (query.bindings.includes('presentation_profile')) {
      query.response = { command: 'SELECT', rows: [] };
      return query;
    }
    assert.match(query.sql, /"entry"\."review_status" = \$\d+ and "entry"\."consent_recorded" = \$\d+/);
    assert.deepEqual(query.bindings.slice(-6), ['approved', true, -90, 90, -180, 180]);
    query.response = { command: 'SELECT', rows };
    return query;
  });

  const client = request(createApp({ database, env: { PUBLIC_FIELD_RESULTS: 'true' } }));
  const first = await client.get('/impact-map').expect(200);
  assert.equal((first.text.match(/class="map-list-card"/g) || []).length, 3);
  assert.match(first.text, /data-points="[^"]*project-10/);
  assert.doesNotMatch(first.text, /class="map-page-gap"/);
  for (const page of [2, 3, 4]) {
    assert.match(first.text, new RegExp(`page=${page}#impact-projects`));
  }
  assert.doesNotMatch(first.text, /Older duplicate location|-9\.4456/);

  const second = await client.get('/impact-map?page=2').expect(200);
  assert.deepEqual([...second.text.matchAll(/<h3><a href="(\/project\/\d+)">(Project \d+)<\/a><\/h3>/g)].map(match => match.slice(1)),
    [['/project/4', 'Project 4'], ['/project/5', 'Project 5'], ['/project/6', 'Project 6']]);
  const last = await client.get('/impact-map?page=99').expect(200);
  assert.match(last.text, /<h3><a href="\/project\/10">Project 10<\/a><\/h3>/);
  assert.doesNotMatch(last.text, /aria-label="Next page"/);
});

test('job creation lists project profiles and the map links to profiles without photos', async t => {
  const database = knex({ client: 'pg' });
  t.after(() => database.destroy());
  // Both profiles have a photo so the map assertion also covers the serialized pin data.
  const profiles = [
    { kind: 'project', slug: 'crew', name: 'Construction Crew' },
    { kind: 'business', slug: 'shop', name: 'Sewing Shop' },
  ].map(profile => ({
    page_url: '/presentation/' + profile.slug,
    content_body: JSON.stringify({ ...profile, pillar: 'job-creation', photo: 'srca-business-training',
      community: 'Honiara', latitude: -9.44, longitude: 159.97, result: 3, resultDate: '2026-11-30' }),
  }));
  t.mock.method(database.client, 'acquireConnection', async () => ({}));
  t.mock.method(database.client, 'releaseConnection', async () => {});
  t.mock.method(database.client, '_query', async (_connection, query) => {
    query.response = { command: 'SELECT', rows: query.bindings.includes('presentation_profile') ? profiles : [] };
    return query;
  });

  const client = request(createApp({ database, env: { PUBLIC_FIELD_RESULTS: 'true' } }));
  const pillar = await client.get('/pillar/job-creation?view=profiles').expect(200);
  assert.match(pillar.text, /href="\/presentation\/crew"/);
  assert.doesNotMatch(pillar.text, /Sewing Shop|presentation-subheading/);
  const map = await client.get('/impact-map?view=profiles&pillar=Job%20creation').expect(200);
  assert.match(map.text, /href="\/presentation\/crew"/);
  assert.match(map.text, /href="\/presentation\/shop"/);
  assert.doesNotMatch(map.text, /presentation-map-photo|srca-business-training\.webp|photoUrl/);
});

test('legacy contact links open the shared inquiry form with a recognized topic', async () => {
  const client = request(createApp());
  await client.get('/contact?type=funder').expect(302).expect('Location', '/getinvolved?type=funder#inquiry');
  await client.get('/contact?type=unknown').expect(302).expect('Location', '/getinvolved#inquiry');
});

test('university board only offers applications for projects without an approved team', async t => {
  const database = knex({ client: 'pg' });
  t.after(() => database.destroy());
  t.mock.method(database.client, 'acquireConnection', async () => ({}));
  t.mock.method(database.client, 'releaseConnection', async () => {});
  t.mock.method(database.client, '_query', async (_connection, query) => {
    assert.match(query.sql, /application.application_status = 'approved'/);
    assert.match(query.sql, /application.archived_at is null/);
    query.response = { command: 'SELECT', rows: [
      { university_project_id: 1, project_title: 'Water', awarded: true },
      { university_project_id: 2, project_title: 'Education', awarded: false },
    ] };
    return query;
  });
  const board = await request(createApp({ database })).get('/university-projects').expect(200);
  assert.match(board.text, /Applications closed/);
  assert.doesNotMatch(board.text, /university-application\?project=1/);
  assert.match(board.text, /university-application\?project=2/);
});

test('inquiry forms offer a country dropdown and retain the selection on errors', async t => {
  const database = knex({ client: 'pg' });
  t.after(() => database.destroy());
  t.mock.method(database.client, 'acquireConnection', async () => ({}));
  t.mock.method(database.client, 'releaseConnection', async () => {});
  t.mock.method(database.client, '_query', async (_connection, query) => {
    assert.match(query.sql, /from "pillars"/);
    query.response = { command: 'SELECT', rows: [{ pillar_id: 1, name: 'Education' }] };
    return query;
  });

  const agent = request.agent(createApp({ database, env: { SESSION_SECRET: 'test-secret' } }));
  for (const route of ['/contact', '/getinvolved']) {
    const page = await agent.get(route).redirects(1).expect(200);
    assert.match(page.text, /<input id="inquiry-phone"[^>]*aria-describedby="inquiry-phone-hint"/);
    assert.match(page.text, /Include your country calling code/);
    assert.match(page.text, /<select id="inquiry-country" name="country" autocomplete="country-name" required>/);
    for (const country of ['Solomon Islands', 'Australia', 'United States']) {
      assert.ok(page.text.includes(`<option value="${country}"`));
    }
    const csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
    const invalid = await agent.post(route).type('form').send({ _csrf: csrf, country: 'Solomon Islands' }).expect(400);
    assert.match(invalid.text, /<option value="Solomon Islands" selected>/);
    const missing = await agent.post(route).type('form').send({
      _csrf: csrf, inquiryType: 'university', first_name: 'Practice', last_name: 'Team',
      email: 'practice@example.invalid', country: 'Solomon Islands', state: 'Guadalcanal',
      message: 'Practice inquiry', contactConsent: 'on',
    }).expect(400);
    assert.match(missing.text, /Enter your organization/);
    assert.match(missing.text, /Enter your role/);
    assert.match(missing.text, /Enter your university program/);
    assert.match(missing.text, /Choose at least one listed type of support/);
    assert.match(missing.text, /Choose at least one pillar/);
  }
});

test('inquiry subdivision endpoint supplies choices for the selected country', async () => {
  const agent = request(createApp());
  const response = await agent.get('/inquiry/regions').query({ country: 'Solomon Islands' }).expect(200);
  assert.ok(response.body.includes('Guadalcanal'));
  await agent.get('/inquiry/regions').query({ country: 'Unknown country' }).expect(200, []);
});
