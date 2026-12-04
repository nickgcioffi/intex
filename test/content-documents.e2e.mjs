// Run with PG_BIN pointing to PostgreSQL tools. The suite creates a disposable database.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import bcrypt from 'bcrypt';
import knex from 'knex';
import { generate } from 'otplib';
import request from 'supertest';
import { createApp } from '../index.js';

const directory = await mkdtemp('/tmp/content-documents-');
const cluster = join(directory, 'pg');
const pg = (command, args) => execFileSync(join(process.env.PG_BIN || '', command), args);
const token = response => response.text.match(/name="_csrf" value="([^"]+)"/)[1];
const editorPath = slug => `/admin/content-editor/pages/${slug}`;
const slugs = ['annual-report', 'privacy', 'usage'];
let database, started = false;
try {
  pg('initdb', ['-D', cluster, '-U', 'document_test', '-A', 'trust', '--no-locale', '--encoding=UTF8']);
  pg('pg_ctl', ['-D', cluster, '-l', join(directory, 'pg.log'), '-o',
    `-c listen_addresses='' -k ${directory}`, '-w', 'start']);
  started = true;
  database = knex({ client: 'pg', connection: { host: directory, database: 'postgres', user: 'document_test' } });
  for (const file of ['sql/intex_auth_schema.sql', 'sql/intex_mfa_migration.sql',
    'sql/intex_content_editor_access.sql', 'sql/intex_profile_photo_consent.sql',
    'sql/intex_program_outcome_reports.sql', 'sql/intex_program_outcome_editor.sql', 'test/field-schema.sql']) {
    if (file === 'sql/intex_program_outcome_reports.sql') await database.raw('CREATE ROLE intex_app');
    await database.raw(await readFile(file, 'utf8'));
  }
  const [editor, field, viewer, admin] = await database('roles').insert(
    ['editor', 'field_staff', 'viewer', 'admin'].map(role_name => ({ role_name }))).returning('role_id');
  const username = 'fictional-document-editor';
  const password = 'fictional-document-test-password';
  const [user] = await database('users').insert({ username, first_name: 'Test', last_name: 'Editor',
    email: 'editor@example.invalid', role_id: editor.role_id, password_hash: await bcrypt.hash(password, 4),
  }).returning('user_id');
  await database('staff').insert({ username, is_active: true });

  const app = createApp({ database, env: { MFA_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    SESSION_SECRET: 'fictional-document-session-secret' } });
  const staff = request.agent(app);
  const visitor = request(app);
  const login = await staff.get('/login').expect(200);
  await staff.post('/login').type('form').send({ _csrf: token(login), username, password })
    .expect(302).expect('Location', '/mfa');
  const mfa = await staff.get('/mfa').expect(200);
  const secret = mfa.text.match(/id="setup-key"[^>]*>([^<]+)/)[1];
  await staff.post('/mfa').type('form').send({ _csrf: token(mfa), mfa_code: await generate({ secret }) }).expect(200);

  const landing = await staff.get('/admin/content-editor').expect(200);
  const csrf = token(landing);
  const aboutForm = values => staff.post('/admin/content-editor/about').type('form').send({ _csrf: csrf, ...values });
  await aboutForm({ action: 'save', heading: 'Fictional updated About', intro: 'Introduction', story: 'Story' }).expect(303);
  const aboutDraft = await database('public_content').where({ page_url: '/about', publication_status: 'draft' }).first();
  await aboutForm({ action: 'publish', draftId: aboutDraft.public_content_id }).expect(303);
  assert.match((await visitor.get('/about').expect(200)).text, /Fictional updated About/);

  const post = (slug, values) => staff.post(editorPath(slug)).type('form').send({ _csrf: csrf, ...values });
  const versions = slug => database('public_content').where({ page_url: `/${slug}`, content_section: 'document_page' });
  const draftIds = new Map();
  for (const slug of slugs) {
    assert.ok(landing.text.includes(`href="${editorPath(slug)}"`));
    const initial = await visitor.get(`/${slug}`).expect(200);
    const editorPage = await staff.get(editorPath(slug)).expect(200);
    assert.match(editorPage.text, /name="body"[^>]*>\S/);
    const extra = slug === 'annual-report' ? '\n\n' + '測定と報告。'.repeat(550) : '';
    const body = `## Fictional ${slug} copy\n\n- Sample detail\n\n[Contact](/contact)\n\n<script>sample raw HTML</script>${extra}`;
    await post(slug, { action: 'save', body }).expect(303).expect('Location', editorPath(slug));
    assert.equal((await visitor.get(`/${slug}`).expect(200)).text, initial.text);
    const draft = await versions(slug).where({ publication_status: 'draft' }).first();
    assert.equal(draft.content_body, body);
    assert.equal(draft.published_date, null);
    draftIds.set(slug, draft.public_content_id);
    const preview = await staff.get(editorPath(slug)).expect(200);
    assert.match(preview.text, /Saved draft preview/);
    assert.ok(preview.text.includes(`name="draftId" value="${draft.public_content_id}"`));
  }

  await post('usage', { action: 'publish', draftId: draftIds.get('privacy') }).expect(409);
  await post('privacy', { _csrf: '', action: 'publish', draftId: draftIds.get('privacy') }).expect(403);
  await post('annual-report', { action: 'save', body: 'x'.repeat(25_001) }).expect(400);
  for (const [slug, draftId] of draftIds) {
    const responses = await Promise.all([
      post(slug, { action: 'publish', draftId }), post(slug, { action: 'publish', draftId }),
    ]);
    assert.deepEqual(responses.map(response => response.status).sort(), [303, 409]);
    assert.equal(responses.find(response => response.status === 303).headers.location, editorPath(slug));
    const published = await versions(slug).where({ publication_status: 'published' })
      .first(database.raw('published_date::text AS date'));
    assert.match(published.date, /^\d{4}-\d{2}-\d{2}$/);
    const { text } = await visitor.get(`/${slug}`).expect(200);
    assert.ok(text.includes(`<h2>Fictional ${slug} copy</h2>`));
    assert.match(text, /<li>Sample detail<\/li>/);
    assert.match(text, /<a href="\/contact">Contact<\/a>/);
    assert.ok(text.includes(`Last updated <time datetime="${published.date}">`));
    assert.match(text, /&lt;script&gt;sample raw HTML&lt;\/script&gt;/);
    assert.doesNotMatch(text, /<script>sample raw HTML<\/script>|fictional-document-editor|last_edited_by_username/);
    assert.ok(await database('audit_history').where({ affected_table: 'public_content', action: 'publish',
      affected_record_key: draftId, staff_username: username }).first());
  }
  console.log('PASS document drafts, editor publication, safe rendering, database dates, and private audit identities');

  await database('users').where(user).update({ role_id: field.role_id });
  for (const slug of slugs) await staff.get(editorPath(slug)).expect(403);
  await database('users').where(user).update({ can_edit_content: true });
  const body = '## Fictional revised Privacy Policy';
  await post('privacy', { action: 'save', body }).expect(303);
  const draft = await versions('privacy').where({ publication_status: 'draft' }).first();
  assert.doesNotMatch((await staff.get(editorPath('privacy')).expect(200)).text, /Publish saved draft/);
  await post('privacy', { action: 'publish', draftId: draft.public_content_id }).expect(403);
  assert.doesNotMatch((await visitor.get('/privacy').expect(200)).text, /Fictional revised Privacy Policy/);

  await database('users').where(user).update({ role_id: viewer.role_id });
  assert.doesNotMatch((await staff.get(editorPath('privacy')).expect(200)).text, /Fictional revised Privacy Policy|<textarea/);
  await post('privacy', { action: 'save', body }).expect(403);

  const previousDate = '2020-02-29';
  await versions('privacy').where({ publication_status: 'published' }).update({ published_date: previousDate });
  assert.ok((await visitor.get('/privacy').expect(200)).text.includes(`<time datetime="${previousDate}">Feb 29, 2020</time>`));
  await database('users').where(user).update({ role_id: admin.role_id });
  await post('privacy', { action: 'publish', draftId: draft.public_content_id }).expect(303);
  const revised = await visitor.get('/privacy').expect(200);
  assert.match(revised.text, /Fictional revised Privacy Policy/);
  assert.doesNotMatch(revised.text, /Fictional privacy copy|2020-02-29/);
  assert.match((await staff.get(editorPath('privacy')).expect(200)).text, /Version 1 · <time datetime="2020-02-29">/);
  const archived = await versions('privacy').where({ public_content_id: draftIds.get('privacy') }).first();
  assert.equal(archived.publication_status, 'archived');

  await database('users').where(user).update({ role_id: field.role_id, can_edit_content: false });
  await post('privacy', { action: 'save', body }).expect(403);
  console.log('PASS grant, viewer and publisher boundaries, version replacement, dated history, and permission revocation');

  // Install the catalog twice and verify that each presentation surface uses the same nine records.
  const seed = await readFile('sql/intex_presentation_catalog_seed.sql', 'utf8');
  await database.raw(seed);
  await database.raw(seed);
  const demoProfiles = await database('public_content').where('content_section', 'presentation_profile');
  assert.equal(demoProfiles.length, 9);
  const countCards = response => (response.text.match(/class="presentation-card"/g) || []).length;
  assert.equal(countCards(await visitor.get('/presentation').expect(200)), 9);
  for (const [pillar, count] of [['education', 2], ['basic-needs', 2], ['job-creation', 2]]) {
    assert.equal(countCards(await visitor.get('/pillar/' + pillar + '?demo=1').expect(200)), count);
  }
  const directory = await visitor.get('/businesses?view=profiles').expect(200);
  assert.equal(countCards(directory), 3);
  assert.match(directory.text, /Local businesses/);
  assert.match(directory.text, /View business profile/);
  assert.doesNotMatch(directory.text, /School Fee Assistance/);
  const cafe = await visitor.get('/presentation/cafe-shave-ice').expect(200);
  assert.match(cafe.text, /href="\/businesses">See all businesses/);
  const profileMap = await visitor.get('/impact-map?view=profiles').expect(200);
  assert.match(profileMap.text, /of 9 locations/);
  assert.match(profileMap.text, /name="view" value="profiles"/);
  assert.match((await visitor.get('/impact-map?demo=1').expect(200)).text, /of 9 locations/);
  const publicMap = await visitor.get('/impact-map').expect(200);
  assert.match(publicMap.text, /School Fee Assistance/);
  assert.match(publicMap.text, /approximate community locations/);
  assert.match(publicMap.text, /href="\/presentation">Browse all profiles/);
  const publicPillar = await visitor.get('/pillar/education').expect(200);
  assert.match(publicPillar.text, /School Fee Assistance/);
  assert.match(publicPillar.text, /Reported impact/);
  assert.equal(countCards(await visitor.get('/businesses').expect(200)), 3);

  // One eligible field record must not hide the catalog. Old labeled records stay out of public listings.
  const [legacy, operating] = await database('business').insert([
    { name: 'Demo Sewing Workshop', community: 'Honiara' },
    { name: 'Waterfront Repair Cooperative', community: 'Auki' },
  ]).returning('business_id');
  await database('field_entries').insert([legacy, operating].map(({ business_id }) => ({
    business_id, entry_type: 'business_report', date: '2026-11-30', consent_recorded: true,
    review_status: 'approved', latitude: -9.43, longitude: 159.95,
  })));
  const live = request(createApp({ database, env: { PUBLIC_FIELD_RESULTS: 'true' } }));
  const combinedDirectory = await live.get('/businesses').expect(200);
  assert.equal(countCards(combinedDirectory), 4);
  assert.match(combinedDirectory.text, /Waterfront Repair Cooperative/);
  assert.match(combinedDirectory.text, /Sewing Workshop/);
  assert.doesNotMatch(combinedDirectory.text, /Demo Sewing Workshop/);
  const combinedMap = await live.get('/impact-map').expect(200);
  assert.match(combinedMap.text, /of 10 locations/);
  assert.match(combinedMap.text, /Waterfront Repair Cooperative/);
  assert.doesNotMatch(combinedMap.text, /Demo Sewing Workshop/);
  await live.get('/business/' + legacy.business_id).expect(404);

  // Staff can save, but only editors or admins may publish a profile across all demo surfaces.
  const [staffRole] = await database('roles').insert({ role_name: 'staff' }).returning('role_id');
  await database('users').where(user).update({ role_id: staffRole.role_id });
  const profilePath = '/presentation/school-fee-assistance';
  const profileEditor = '/admin/content-editor' + profilePath;
  await visitor.get('/admin/content-editor/presentation').expect(302);
  await staff.get('/admin/content-editor/presentation').expect(200);
  const base = await database('public_content').where({ page_url: profilePath, publication_status: 'published' }).first();
  const profile = JSON.parse(base.content_body);
  const edited = { ...profile, name: 'Practice revised education profile', result: 45, photo: 'srca-students' };
  const submitProfile = values => staff.post(profileEditor).type('form').send({ _csrf: csrf, ...values });
  await submitProfile({ ...edited, action: 'save', photo: '../unapproved' }).expect(400);
  await submitProfile({ ...edited, action: 'save' }).expect(303);
  assert.match((await visitor.get(profilePath).expect(200)).text, /School Fee Assistance/);
  const profileDraft = await database('public_content').where({ page_url: profilePath, publication_status: 'draft' }).first();
  await submitProfile({ action: 'publish', draftId: profileDraft.public_content_id }).expect(403);
  await database('users').where(user).update({ role_id: editor.role_id });
  await submitProfile({ action: 'publish', draftId: profileDraft.public_content_id }).expect(303);
  const updated = await visitor.get(profilePath).expect(200).expect('X-Robots-Tag', 'noindex');
  assert.match(updated.text, /Practice revised education profile/);
  assert.doesNotMatch(updated.text, /Presentation preview/);
  assert.match(updated.text, /srca-students\.webp/);
  assert.match(updated.text, /<strong class="impact-value">\s*45\s*<\/strong>/);
  assert.match((await visitor.get('/pillar/education?demo=1').expect(200)).text, /Practice revised education profile/);
  assert.match((await visitor.get('/impact-map?demo=1').expect(200)).text, /Practice revised education profile/);
  assert.ok(await database('audit_history').where({ action: 'publish', affected_field: 'presentation_profile',
    affected_record_key: 'school-fee-assistance', staff_username: username }).first());
  // An editor can change a business photo and description without exposing the draft publicly.
  const cafePath = '/presentation/cafe-shave-ice';
  const cafeEditor = '/admin/content-editor' + cafePath;
  const cafeEditorPage = '/admin/content-editor/presentation?profile=cafe-shave-ice';
  const cafeVersions = () => database('public_content').where({ page_url: cafePath, content_section: 'presentation_profile' });
  const cafeOriginal = JSON.parse((await cafeVersions().where({ publication_status: 'published' }).first()).content_body);
  const cafeDescription = 'Updated café description for the profile editor test.';
  const newPhoto = 'srca-construction';
  const editorForm = await staff.get(cafeEditorPage).expect(200);
  assert.match(editorForm.text, /<select name="photo"/);
  assert.match(editorForm.text, /href="\/presentation\/cafe-shave-ice">View published profile/);
  const submitCafe = values => staff.post(cafeEditor).type('form').send({ _csrf: token(editorForm), ...values });
  await submitCafe({ ...cafeOriginal, description: cafeDescription, photo: newPhoto, action: 'save' }).expect(303);
  const saved = await staff.get(cafeEditorPage + '&result=saved').expect(200);
  assert.match(saved.text, /Draft saved/);
  assert.match(saved.text, /src="\/images\/srca-construction\.webp"/);
  const draftCafe = await cafeVersions().where({ publication_status: 'draft' }).first();
  assert.equal(JSON.parse(draftCafe.content_body).photo, newPhoto);
  assert.doesNotMatch((await visitor.get(cafePath)).text, /Updated café description|srca-construction\.webp/);
  await submitCafe({ action: 'publish', draftId: draftCafe.public_content_id }).expect(303);
  const publicCafe = await visitor.get(cafePath).expect(200);
  assert.match(publicCafe.text, /Updated café description/);
  assert.match(publicCafe.text, /src="\/images\/srca-construction\.webp"/);
  assert.match((await visitor.get('/businesses').expect(200)).text, /src="\/images\/srca-construction\.webp"/);
  const history = await staff.get(cafeEditorPage + '&result=published').expect(200);
  assert.match(history.text, /Version 1 · archived/);
  assert.match(history.text, /Version 2 · published/);
  assert.equal((await cafeVersions().where({ publication_status: 'published' })).length, 1);
  assert.ok(await database('audit_history').where({ action: 'publish', affected_record_key: 'cafe-shave-ice',
    staff_username: username }).first());
  // A single withdrawal removes the shared photo from both profiles and blocks its original URL.
  const library = '/admin/content-editor/profile-photos';
  const photoUrl = '/images/' + newPhoto + '.webp';
  const photoPage = await staff.get(library + '?photo=' + newPhoto).expect(200);
  assert.match(photoPage.text, /original permission dates are unknown/);
  await visitor.get(library).expect(302);
  await visitor.get(photoUrl).expect(200).expect('Cache-Control', 'no-store');
  const photoAction = values => staff.post(library + '/' + newPhoto).type('form')
    .send({ _csrf: token(photoPage), ...values });
  const permission = { action: 'record', subject_type: 'child', subject_name: 'Test Child',
    permission_date: '2020-02-29' };
  await photoAction(permission).expect(400);
  await photoAction({ ...permission, permission_date: '2020-02-30', guardian_name: 'Test Guardian' }).expect(400);
  await photoAction({ ...permission, guardian_name: 'Test Guardian' }).expect(303);
  assert.match((await staff.get(library + '?photo=' + newPhoto).expect(200)).text, /Test Child.*Test Guardian/);
  assert.doesNotMatch((await visitor.get(cafePath).expect(200)).text, /Test Guardian|Test Child/);

  // Give the education profile the same photo using the normal editor.
  await submitProfile({ ...edited, photo: newPhoto, action: 'save' }).expect(303);
  const sharedDraft = await database('public_content').where({ page_url: profilePath, publication_status: 'draft' }).first();
  await submitProfile({ action: 'publish', draftId: sharedDraft.public_content_id }).expect(303);
  assert.match((await visitor.get(profilePath).expect(200)).text, /srca-construction\.webp/);

  await photoAction({ action: 'withdraw' }).expect(400);
  await photoAction({ action: 'withdraw', confirmed: 'yes' }).expect(303);
  // Reapplying the migration must never reactivate a withdrawn photo.
  await database.raw(await readFile('sql/intex_profile_photo_consent.sql', 'utf8'));
  await visitor.get(photoUrl).expect(404);
  await visitor.get('/images/%73rca-construction.webp').expect(404);
  for (const route of [cafePath, profilePath, '/businesses', '/pillar/education?view=profiles']) {
    assert.doesNotMatch((await visitor.get(route).expect(200)).text, /srca-construction\.webp/);
  }
  assert.match((await visitor.get(cafePath).expect(200)).text, /Updated café description/);
  assert.doesNotMatch((await staff.get(cafeEditorPage).expect(200)).text, /<option value="srca-construction"/);
  assert.equal((await database('profile_photo_reviews').where({ photo_key: newPhoto }).first()).withdrawn_by, username);
  console.log('PASS legacy attestation, dated guardian consent, and withdrawal across shared profiles');
  console.log('PASS catalog seed, map/pillar/profile consistency, separate live data, photo selection, staff drafts and editor publication');

  // Verify the story workflow with a child consent record and an isolated public withdrawal.
  const stories = '/admin/content-editor/stories';
  const storyForm = stories + '?story=education';
  const storyVersions = () => database('public_content').where({ page_url: '/pillar/education', content_section: 'success_story' });
  await visitor.get(stories).expect(302);
  assert.match((await staff.get(storyForm).expect(200)).text, /Consent for the story/);
  const postStory = values => staff.post(stories + '/education').type('form').send({ _csrf: csrf, ...values });
  const readPublicStory = () => visitor.get('/pillar/education').expect(200);
  const draftStory = { action: 'save', title: 'An isolated story update', summary: '<script>story text</script>',
    photo: 'srca-education', subjectType: 'child', consentGivers: 'Fictional consent name', consentDate: '2020-02-29' };
  await postStory(draftStory).expect(303).expect('Location', storyForm);
  assert.match((await readPublicStory()).text, /Educational sponsorships/);
  assert.doesNotMatch((await readPublicStory()).text, /An isolated story update/);
  const missingGuardian = await storyVersions().where({ publication_status: 'draft' }).first();
  await postStory({ action: 'publish', draftId: missingGuardian.public_content_id }).expect(422);
  await postStory({ ...draftStory, guardianNames: 'Fictional guardian name' }).expect(303);
  const completeStory = await storyVersions().where({ publication_status: 'draft' }).first();

  await database('users').where(user).update({ role_id: viewer.role_id });
  await postStory(draftStory).expect(403);
  await postStory({ action: 'publish', draftId: completeStory.public_content_id }).expect(403);
  await postStory({ action: 'withdraw', confirm: 'yes' }).expect(403);
  assert.doesNotMatch((await staff.get(storyForm).expect(200)).text, /Fictional guardian name|Save story draft/);
  await database('users').where(user).update({ role_id: editor.role_id });
  await postStory({ action: 'publish', draftId: missingGuardian.public_content_id }).expect(409);
  await postStory({ action: 'publish', draftId: completeStory.public_content_id }).expect(303);
  const publicStory = await readPublicStory();
  assert.match(publicStory.text, /An isolated story update/);
  assert.match(publicStory.text, /&lt;script&gt;story text/);
  assert.doesNotMatch(publicStory.text, /Fictional consent name|Fictional guardian name|2020-02-29/);
  await postStory({ action: 'withdraw' }).expect(400);
  await postStory({ action: 'withdraw', confirm: 'yes' }).expect(303);
  await postStory({ action: 'withdraw', confirm: 'yes' }).expect(303);
  assert.doesNotMatch((await readPublicStory()).text, /An isolated story update|Educational sponsorships/);
  assert.match((await visitor.get('/').expect(200)).text, /Clean water and sanitation/);
  const withdrawn = await staff.get(storyForm).expect(200);
  assert.match(withdrawn.text, /Story withdrawn from the public page/);
  assert.match(withdrawn.text, /An isolated story update/);
  const storyEvents = await database('audit_history').where({ affected_field: 'success_story' }).orderBy('timestamp');
  assert.deepEqual(storyEvents.map(event => event.action), ['publish', 'withdraw']);
  assert.doesNotMatch(JSON.stringify(storyEvents), /Fictional guardian name|Fictional consent name/);
  console.log('PASS story drafts, publisher permissions, guardian validation, private consent, withdrawal and history');

  // Exercise no-code edits and publication on the actual homepage and pillar routes.
  const introductions = '/admin/content-editor/introductions';
  const postIntroduction = (page, values) => staff.post(introductions + '/' + page).type('form')
    .send({ _csrf: csrf, ...values });
  for (const [slug, path, fields] of [
    ['home', '/', { title: 'Revised homepage heading', summary: 'Revised homepage introduction.' }],
    ['education', '/pillar/education', { title: 'Revised education heading', summary: 'Revised education introduction.',
      approach: 'Revised education approach.', focus: 'Tutoring support\nSchool supplies' }],
  ]) {
    await staff.get(introductions + '?page=' + slug).expect(200);
    await postIntroduction(slug, { action: 'save', ...fields }).expect(303);
    assert.ok(!(await visitor.get(path).expect(200)).text.includes(fields.title));
    const draft = await database('public_content')
      .where({ page_url: path, content_section: 'page_introduction', publication_status: 'draft' }).first();
    await database('users').where(user).update({ role_id: viewer.role_id });
    await postIntroduction(slug, { action: 'publish', draftId: draft.public_content_id }).expect(403);
    await database('users').where(user).update({ role_id: editor.role_id });
    await postIntroduction(slug, { action: 'publish', draftId: draft.public_content_id }).expect(303);
    const page = (await visitor.get(path).expect(200)).text;
    assert.ok(page.includes(fields.title) && page.includes(fields.summary));
    if (fields.approach) assert.match(page, /Revised education approach.*[\s\S]*Tutoring support/);
    assert.match((await staff.get(introductions + '?page=' + slug).expect(200)).text, /Version 1 · published/);
  }

  const reportPrivileges = (await database.raw(`
    SELECT has_column_privilege('intex_app', 'program_outcome_reports', 'reported_count', 'UPDATE') AS may_update,
           has_column_privilege('intex_app', 'program_outcome_reports', 'metric', 'INSERT') AS may_insert,
           has_table_privilege('intex_app', 'program_outcome_reports', 'DELETE') AS may_delete
  `)).rows[0];
  assert.deepEqual(reportPrivileges, { may_update: true, may_insert: true, may_delete: false });

  // A reporting draft has no public effect. Publication updates the existing dated outcome table.
  const resultEditor = '/admin/content-editor/homepage-results';
  const postResult = values => staff.post(resultEditor + '/local_employees').type('form').send({ _csrf: csrf, ...values });
  const liveHome = request(createApp({ database, env: { PUBLIC_FIELD_RESULTS: 'true' } }));
  await database('program_outcome_reports').where({ metric: 'local_employees' }).delete();
  await staff.get(resultEditor + '?metric=local_employees').expect(200);
  await postResult({ action: 'save', month: '2020-13', count: '0', source: 'Isolated program report' }).expect(400);
  await postResult({ action: 'save', month: '2020-02', count: '0', source: 'Isolated program report' }).expect(303);
  assert.doesNotMatch((await liveHome.get('/').expect(200)).text, /Isolated program report/);
  const resultDraft = await database('public_content')
    .where({ content_section: 'program_outcome_local_employees', publication_status: 'draft' }).first();
  await database('users').where(user).update({ role_id: field.role_id, can_edit_content: true });
  await postResult({ action: 'publish', draftId: resultDraft.public_content_id }).expect(403);
  await database('users').where(user).update({ role_id: editor.role_id });
  await postResult({ action: 'publish', draftId: resultDraft.public_content_id }).expect(303);
  const homeHtml = (await liveHome.get('/').expect(200)).text;
  assert.match(homeHtml, /Local employees across SR&amp;C/);
  assert.match(homeHtml, /Isolated program report · <time datetime="2020-02">/);
  assert.equal((await database('program_outcome_reports').where({ metric: 'local_employees', approved: true }).first()).reported_count, 0);
  assert.match((await staff.get(resultEditor + '?metric=local_employees').expect(200)).text, /Version 1 · 2020-02 · 0/);
  console.log('PASS page introduction drafts, role checks, publication history and approved homepage totals');

  // Exercise the migration against existing records and the normal public intake afterward.
  await database.schema.createTable('partners', table => {
    table.bigIncrements('partner_id');
    for (const field of ['partner_first', 'partner_last', 'organization', 'email', 'phone', 'position']) table.text(field);
  });
  const [legacyInquiry] = await database('inquiries').insert({
    first_name: 'Existing', last_name: 'Contact', email: ' Shared@Example.invalid ', consent_to_be_contacted: false,
  }).returning('inquiry_id');
  const [legacyPartner] = await database('partners').insert({
    organization: 'Existing partner', email: 'shared@example.invalid', position: 'Coordinator',
  }).returning('partner_id');
  const contactMigration = await readFile('sql/intex_crm_contacts.sql', 'utf8');
  await database.raw(contactMigration);
  await database.raw(contactMigration);
  // The fixture grants the same intake access to the restricted runtime role for a trigger smoke check.
  await database.raw('GRANT SELECT, INSERT ON inquiries TO intex_app; GRANT USAGE ON SEQUENCE inquiries_inquiry_id_seq TO intex_app;');
  const rollbackProbe = new Error('Rollback permission check');
  await assert.rejects(database.transaction(async trx => {
    await trx.raw('SET LOCAL ROLE intex_app');
    const [inquiry] = await trx('inquiries').insert({ email: 'restricted@example.invalid', first_name: 'Restricted' })
      .returning('crm_contact_id');
    assert.ok(inquiry.crm_contact_id);
    throw rollbackProbe;
  }), error => error === rollbackProbe);
  const [pillar] = await database('pillars').insert({ name: 'Education' }).returning('pillar_id');
  const form = await visitor.get('/getinvolved?type=other').expect(200);
  const sendInquiry = (agent, csrfToken, email, message) => agent.post('/getinvolved').type('form').send({
    _csrf: csrfToken, inquiryType: 'other', first_name: 'Repeat', last_name: 'Contact', email,
    country: 'United States', state: 'Utah', message, support: 'Mentoring', pillars: String(pillar.pillar_id),
    contactConsent: 'on',
  }).expect(303);
  const publicAgent = request.agent(app);
  const secondPublicAgent = request.agent(app);
  const [firstForm, secondForm] = await Promise.all([
    publicAgent.get('/getinvolved').expect(200), secondPublicAgent.get('/getinvolved').expect(200),
  ]);
  assert.match(form.text, /name="_csrf"/);
  await Promise.all([
    sendInquiry(publicAgent, token(firstForm), 'shared@example.invalid', 'A separate inquiry from the same person.'),
    sendInquiry(secondPublicAgent, token(secondForm), 'SHARED@example.invalid', 'A third inquiry from the same person.'),
  ]);
  const shared = await database('crm_contacts').where({ email: 'shared@example.invalid' });
  assert.equal(shared.length, 1);
  assert.equal(shared[0].contact_name, 'Existing Contact');
  const related = await database('inquiries').where({ crm_contact_id: shared[0].contact_id }).orderBy('inquiry_id');
  assert.equal(related.length, 3);
  assert.deepEqual(related.map(row => row.consent_to_be_contacted), [false, true, true]);
  assert.equal(related[0].inquiry_id, legacyInquiry.inquiry_id);
  assert.equal((await database('crm_partner_contacts').where({ partner_id: legacyPartner.partner_id })).length, 1);

  const partners = '/admin/inquiries/partners';
  const detail = partners + '/' + legacyPartner.partner_id;
  await database('users').where(user).update({ role_id: staffRole.role_id });
  await visitor.get(partners).expect(302);
  await staff.get(partners + '?search=existing').expect(200);
  const inquiryHistory = await staff.get('/admin/inquiries/' + legacyInquiry.inquiry_id).expect(200);
  assert.match(inquiryHistory.text, /Contact and inquiry history/);
  assert.ok(inquiryHistory.text.includes('/admin/inquiries/' + related[1].inquiry_id));
  assert.match(inquiryHistory.text, /Existing partner/);
  const postContact = (values, csrfToken = csrf) => staff.post(detail + '/contacts').type('form')
    .send({ _csrf: csrfToken, ...values });
  const newContact = { name: 'Second Contact', email: 'second@example.invalid', role: 'Treasurer' };
  await postContact(newContact, '').expect(403);
  await postContact({ ...newContact, email: 'invalid' }).expect(400);
  await postContact({ email: 'unknown@example.invalid' }).expect(400);
  await postContact({ email: 'SHARED@example.invalid' }).expect(303).expect('Location', detail + '?result=already-linked');
  await postContact(newContact).expect(303).expect('Location', detail + '?result=added');
  await postContact({ ...newContact, email: 'SECOND@example.invalid' }).expect(303).expect('Location', detail + '?result=already-linked');
  const contactPage = await staff.get(detail).expect(200).expect('Cache-Control', 'no-store');
  assert.match(contactPage.text, /Existing Contact/);
  assert.match(contactPage.text, /Second Contact/);
  assert.equal((await database('crm_partner_contacts').where({ partner_id: legacyPartner.partner_id })).length, 2);
  const createPartner = name => staff.post(partners).type('form').send({ _csrf: csrf, organization: name }).expect(303);
  const newPartner = await createPartner('Another partner');
  const partnerRetry = await createPartner('ANOTHER PARTNER');
  assert.equal(newPartner.headers.location, partnerRetry.headers.location);
  await database('users').where(user).update({ role_id: viewer.role_id });
  await staff.get(detail).expect(403);
  await postContact(newContact).expect(403);
  assert.doesNotMatch((await visitor.get('/').expect(200)).text, /Second Contact|shared@example.invalid/);
  console.log('PASS CRM email matching, original inquiry consent, partner contacts, retries and staff permissions');

} finally {
  if (database) await database.destroy();
  if (started) pg('pg_ctl', ['-D', cluster, '-m', 'immediate', '-w', 'stop']);
  await rm(directory, { recursive: true, force: true });
}
