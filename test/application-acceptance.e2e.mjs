// Run with PG_BIN pointing to PostgreSQL tools. All data stays in a disposable local cluster.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import bcrypt from 'bcrypt';
import knex from 'knex';
import { generate } from 'otplib';
import request from 'supertest';
import { createApp } from '../index.js';

const directory = await mkdtemp('/tmp/intex-acceptance-');
const cluster = join(directory, 'pg');
const pg = (command, args) => execFileSync(join(process.env.PG_BIN || '', command), args);
const database = knex({ client: 'pg', connection: { host: directory,
  database: 'postgres', user: 'intex_acceptance' } });
const csrf = response => response.text.match(/name="_csrf" value="([^"]+)"/)[1];
const password = 'fictional-application-test-password';
const outbound = async () => { assert.fail('Outbound requests are disabled in this test'); };
const env = { PUBLIC_FIELD_RESULTS: 'true', SESSION_SECRET: 'fictional-application-test-session',
  MFA_ENCRYPTION_KEY: randomBytes(32).toString('hex') };
const server = createServer(createApp({ database, env, emailFetch: outbound, openaiFetch: outbound }));
const visitor = request(server);
const admin = request.agent(server);
const staff = request.agent(server);
let adminUser, adminRole, staffRole, started;

async function login(agent, username) {
  const loginPage = await agent.get('/login').expect(200);
  await agent.post('/login').type('form').send({ _csrf: csrf(loginPage), username, password })
    .expect(302).expect('Location', '/mfa');
  const mfa = await agent.get('/mfa').expect(200);
  const secret = mfa.text.match(/id="setup-key"[^>]*>([^<]+)/)[1];
  await agent.post('/mfa').type('form').send({ _csrf: csrf(mfa), mfa_code: await generate({ secret }) }).expect(200);
}

before(async () => {
  pg('initdb', ['-D', cluster, '-U', 'intex_acceptance', '-A', 'trust', '--no-locale', '--encoding=UTF8']);
  pg('pg_ctl', ['-D', cluster, '-l', join(directory, 'pg.log'), '-o',
    `-c listen_addresses='' -k ${directory}`, '-w', 'start']);
  started = true;
  for (const file of ['sql/intex_auth_schema.sql', 'sql/intex_mfa_migration.sql', 'sql/intex_content_editor_access.sql',
    'sql/intex_password_reset_requests.sql', 'sql/intex_account_password_links.sql', 'test/field-schema.sql',
    'sql/intex_field_sync_migration.sql', 'sql/intex_field_photo_consent.sql', 'sql/intex_field_photo_intake_consent.sql']) {
    await database.raw(await readFile(file, 'utf8'));
  }
  [adminRole, staffRole] = await database('roles').insert(
    [{ role_name: 'admin' }, { role_name: 'staff' }]).returning('role_id');
  for (const [username, role] of [['fictional-admin', adminRole], ['fictional-staff', staffRole]]) {
    const [user] = await database('users').insert({ username, first_name: 'Fictional', last_name: 'Staff',
      email: `${username}@example.invalid`, password_hash: await bcrypt.hash(password, 4), ...role,
    }).returning('user_id');
    await database('staff').insert({ username, is_active: true });
    if (username === 'fictional-admin') adminUser = user;
  }
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await login(admin, 'fictional-admin');
  await login(staff, 'fictional-staff');
});

after(async () => {
  try {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await database.destroy();
    if (started) pg('pg_ctl', ['-D', cluster, '-w', 'stop']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('field approval and consent control synthetic public metrics, map pins and business profiles', async () => {
  const pillars = await database('pillars').insert(['Education', 'Basic Human Needs', 'Job Creation']
    .map(name => ({ name }))).returning('pillar_id');
  const projects = await database('projects').insert(pillars.map((pillar, index) => ({
    ...pillar, project_name: `Fictional project ${index + 1}`,
  }))).returning('project_id');
  const [business, hidden] = await database('business').insert([
    { name: 'Fictional Display Mill', description: 'Fictional private legacy copy' },
    { name: 'Fictional Hidden Mill' },
  ]).returning('business_id');
  const businessPath = `/business/${business.business_id}`;
  const mapBusinessPath = `/impact-map${businessPath}`;
  const { body: references } = await admin.get('/field/api/references')
    .set('X-Field-Account', String(adminUser.user_id)).expect(200);

  async function submit(entry) {
    const id = randomUUID();
    await admin.put('/field/api/entries/' + id).set('X-Field-Account', String(adminUser.user_id))
      .set('X-CSRF-Token', references.csrfToken).send({ entry, photos: [] }).expect(201);
    return id;
  }
  const review = (id, decision = 'approve-publication') => admin.post('/admin/field-review/' + id).type('form')
    .send({ _csrf: references.csrfToken, decision }).expect(302).expect('Location', '/admin/field-review');
  const visit = (project, date, consent_recorded = true) => submit({ entry_type: 'field_visit', ...project,
    date, consent_recorded, latitude: -9.445, longitude: 159.972, note: 'Fictional private field note' });
  const metricValues = html => [...html.matchAll(/<div class="metric">\s*<strong>([^<]+)/g)].map(match => match[1]);
  const page = async route => (await visitor.get(route).expect(200)).text;

  const pending = await visit(projects[0], '2026-11-10');
  const rejected = await visit(projects[1], '2026-11-27');
  const unconsented = await visit(projects[2], '2026-11-28', false);
  await review(rejected, 'rejected');
  await review(unconsented, 'approve-internal');
  const report = await submit({ entry_type: 'business_report', ...business,
    date: '2026-11-13', consent_recorded: true, employee_count: 7, monthly_revenue: 200.25 });
  await submit({ entry_type: 'business_report', ...hidden, date: '2026-11-29', consent_recorded: true, employee_count: 99 });
  for (const route of ['/pillar/education', '/pillar/basic-needs', '/pillar/job-creation']) {
    const html = await page(route);
    assert.match(html, /Results will appear here as the association verifies and publishes field reports\./, route);
    assert.deepEqual(metricValues(html), [], route);
  }
  assert.match(await page('/impact-map'), /There are no published locations yet\./);
  assert.match(await page('/businesses'), /No approved field results have been published yet/);
  await visitor.get(businessPath).expect(404);

  await review(pending);
  await review(await visit(projects[0], '2026-11-11'));
  await review(await visit(projects[1], '2026-11-12'));
  await review(report);
  // Approved field activity alone does not supply the homepage program outcomes.
  assert.deepEqual(metricValues(await page('/')), []);
  const outcomesSql = await readFile('sql/intex_program_outcome_reports.sql', 'utf8');
  await database.raw(outcomesSql);
  await database('program_outcome_reports').insert([
    { metric: 'local_employees', report_month: '2026-12-01', reported_count: 0, source: 'Approved December report', approved: true },
    { metric: 'local_employees', report_month: '2027-01-01', reported_count: 999, source: 'Pending January report' },
  ]);
  await database.raw(outcomesSql);
  const home = await page('/');
  assert.deepEqual(metricValues(home), ['977', '105', '0']);
  assert.match(home, /<time datetime="2026-11">November 2026<\/time>/);
  assert.match(home, /<time datetime="2026-12">December 2026<\/time>/);
  assert.doesNotMatch(home, /Pending January report|Fictional private field note/);
  const work = await page('/ourwork');
  assert.deepEqual(metricValues(work), []);
  assert.doesNotMatch(work, /class="pillar-report-date"/);
  for (const [route, date, values] of [['education', '11', ['1']], ['basic-needs', '12', ['1']],
    ['job-creation', '13', ['0', '1', '7', '1']]]) {
    const html = await page(`/pillar/${route}`);
    assert.match(html, new RegExp(`class="pillar-report-date">As of <time datetime="2026-11-${date}"`));
    assert.deepEqual(metricValues(html), values, route);
  }

  const map = await page('/impact-map');
  assert.match(map, /of 2 locations/);
  assert.match(map, /Fictional project 1/);
  assert.match(map, /Fictional project 2/);
  assert.doesNotMatch(map, /Fictional project 3|Fictional Display Mill|Fictional private field note/);
  const demo = await page('/impact-map?demo=1');
  assert.match(demo, /fictional projects and locations/);
  assert.match(demo, /of 3 locations/);
  assert.doesNotMatch(demo, /Fictional project 1|Fictional Display Mill/);
  await visitor.get(mapBusinessPath).expect(404);
  await visitor.get(`/business/${hidden.business_id}`).expect(404);
  const directory = await page('/businesses');
  assert.ok(directory.includes(`href="${businessPath}"`));
  assert.doesNotMatch(directory, /Fictional Hidden Mill|Fictional private legacy copy/);
  const profile = await page(businessPath);
  assert.match(profile, /<h1>Fictional Display Mill<\/h1>/);
  assert.match(profile, /Latest report <time datetime="2026-11-13"/);
  assert.match(profile, /<strong>7<\/strong>\s*<span>People employed as of/);
  assert.doesNotMatch(profile, /200\.25|Fictional private legacy copy/);
  console.log('PASS approved program outcomes update Home and field approval updates three pillar reports while Our Work stays an overview');

  // Simulate an existing/imported geocoded report. The new business form does not accept GPS.
  await database('field_entries').insert({ ...business, entry_type: 'business_report', date: '2026-11-12',
    review_status: 'approved', consent_recorded: true, latitude: -8.91, longitude: 160.77, employee_count: 4 });
  const geocodedMap = await page('/impact-map');
  assert.match(geocodedMap, /of 3 locations/);
  assert.match(geocodedMap, /Fictional Display Mill/);
  const detail = await page(mapBusinessPath);
  assert.match(detail, /<h1>Fictional Display Mill<\/h1>/);
  assert.doesNotMatch(geocodedMap, /Fictional private legacy copy/);
  assert.doesNotMatch(detail, /Fictional private legacy copy/);
  const publicCopy = 'Fictional published business copy';
  await database('public_content').insert({ page_name: 'Fictional Display Mill', page_url: mapBusinessPath,
    content_section: 'business_description', content_body: publicCopy, content_version: 1, publication_status: 'published' });
  for (const route of ['/impact-map', mapBusinessPath, '/businesses', businessPath]) {
    assert.ok((await page(route)).includes(publicCopy), route);
  }
  assert.ok((await page(businessPath)).includes(`href="${mapBusinessPath}"`));
  console.log('PASS approved imported business GPS adds one pin and all public business surfaces use published descriptions');

  // Reuse the approved records to exercise the disabled production setting.
  const disabled = request(createApp({ database, env: { ...env, PUBLIC_FIELD_RESULTS: 'false' },
    emailFetch: outbound, openaiFetch: outbound }));
  for (const route of ['/', '/ourwork', '/pillar/education', '/pillar/basic-needs', '/pillar/job-creation', '/impact-map', '/businesses']) {
    const response = await disabled.get(route).expect(200);
    assert.deepEqual(metricValues(response.text), [], route);
    assert.doesNotMatch(response.text, /Fictional Display Mill|Fictional project [123]|Fictional published business copy/, route);
  }
  await disabled.get(mapBusinessPath).expect(404);
  await disabled.get(businessPath).expect(302).expect('Location', '/businesses');
  assert.match((await disabled.get('/impact-map?demo=1').expect(200)).text, /fictional projects and locations/);
  console.log('PASS disabled field-results setting withholds approved records while keeping the fictional demo available');
});

test('field reviewers choose between internal and publication approval', async () => {
  const [internal, publishable] = await database('projects').insert([
    { project_name: 'Fictional internal review site' }, { project_name: 'Fictional public review site' },
  ]).returning('project_id');
  const account = String(adminUser.user_id);
  const { body: { csrfToken } } = await admin.get('/field/api/references').set('X-Field-Account', account).expect(200);

  async function submit(project, consent_recorded) {
    const id = randomUUID();
    await admin.put('/field/api/entries/' + id).set('X-Field-Account', account).set('X-CSRF-Token', csrfToken)
      .send({ entry: { entry_type: 'field_visit', ...project, date: '2026-11-15', consent_recorded,
        latitude: -9.445, longitude: 159.972 }, photos: [] }).expect(201);
    return id;
  }
  const review = (id, decision) => admin.post('/admin/field-review/' + id).type('form')
    .send({ _csrf: csrfToken, decision });

  const internalId = await submit(internal, true);
  const publicationId = await submit(publishable, false);
  const { text: queue } = await admin.get('/admin/field-review').expect(200);
  assert.match(queue, /Approve for internal use/);
  assert.match(queue, /Approve for publication/);
  await review(internalId, 'approved').expect(409);
  await review(internalId, 'approve-internal').expect(302);
  await review(internalId, 'approve-publication').expect(409);
  await review(publicationId, 'approve-publication').expect(302);

  for (const [id, consent] of [[internalId, false], [publicationId, true]]) {
    const entry = await database('field_entries').where({ client_uuid: id }).first();
    assert.equal(entry.review_status, 'approved');
    assert.equal(entry.consent_recorded, consent);
    assert.equal(entry.reviewed_by_username, 'fictional-admin');
  }
  const { text: map } = await visitor.get('/impact-map').expect(200);
  assert.doesNotMatch(map, /Fictional internal review site/);
  assert.match(map, /Fictional public review site/);
});

test('only administrators download CRM CSV and each successful response records one audit event', async () => {
  const endpoint = '/admin/inquiries/export';
  const adminInbox = await admin.get('/admin/inquiries').expect(200);
  const staffInbox = await staff.get('/admin/inquiries').expect(200);
  assert.match(adminInbox.text, /Export CRM CSV/);
  assert.doesNotMatch(staffInbox.text, /Export CRM CSV/);
  const post = (agent, token) => agent.post(endpoint).type('form').send({ _csrf: token });
  const records = () => database('audit_history').where({ action: 'export', affected_table: 'crm' }).orderBy('audit_event_id');
  const token = csrf(adminInbox);

  await post(visitor, token).expect(302).expect('Location', '/login');
  await post(staff, csrf(staffInbox)).expect(403);
  await post(admin, '').expect(403);
  await admin.get(endpoint).expect(404);
  assert.equal((await records()).length, 0);
  const empty = await post(admin, token).expect(200);
  assert.equal(empty.text.trim().split('\r\n').length, 1);
  assert.equal((await records()).length, 1);

  const [inquiry] = await database('inquiries').insert([
    { inquiry_type: 'business', first_name: 'Sample, "North"', last_name: '測定', email: 'north@example.invalid',
      phone: '+000 000', message: 'First line\nSecond line', organization: '  =fictional text',
      submission_date: '2026-11-19', consent_to_be_contacted: true, source_page: '/contact' },
    { inquiry_type: 'other', first_name: 'Fictional legacy', email: 'legacy@example.invalid' },
  ]).returning('inquiry_id');
  await database('crm').insert({ ...inquiry, status: 'Contacted', assigned_staff_username: 'fictional-staff',
    last_contacted: '2026-11-20', internal_notes: 'Fictional private staff note' });
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await post(admin, token).expect(200).expect('Content-Type', /text\/csv; charset=utf-8/i)
      .expect('Content-Disposition', /^attachment; filename="?crm-inquiries\.csv"?$/).expect('Cache-Control', 'no-store')
      .expect('X-Content-Type-Options', 'nosniff');
    assert.ok(result.text.includes('"Sample, ""North""","測定","north@example.invalid","\'+000 000","\'  =fictional text"'));
    assert.ok(result.text.includes('"First line\nSecond line"'));
    assert.ok(result.text.includes('"2026-11-19","Contacted","fictional-staff","Fictional private staff note","2026-11-20"'));
    assert.ok(result.text.includes('"legacy@example.invalid"'));
    assert.equal((await records()).length, attempt + 2);
  }
  assert.deepEqual((await records()).map(record => [record.staff_username, record.affected_record_key,
    record.affected_field, JSON.parse(record.new_value), Boolean(record.timestamp)]), [0, 2, 2].map(row_count =>
    ['fictional-admin', 'all', 'csv', { row_count }, true]));

  await database('users').where(adminUser).update(staffRole);
  await post(admin, token).expect(403);
  await database('users').where(adminUser).update(adminRole);
  await database.raw("alter table audit_history add constraint test_no_export check (action <> 'export') not valid");
  const failed = await post(admin, token).expect(500);
  assert.equal(failed.headers['content-disposition'], undefined);
  assert.doesNotMatch(failed.text, /north@example.invalid/);
  assert.equal((await records()).length, 3);
  console.log('PASS administrator-only CSV, CSRF, role changes, CSV encoding, audit-insert failure and one audit event per success');
});
