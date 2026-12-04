const { fieldRoles, businessContentKey, aboutContentKey } = require('../const');
const { documents, documentLengthLimit, formatPublicationDate, renderDocument } = require('../content-documents');
const { lockActiveAdmin, lockContentActor } = require('../database');
const { csrfToken, requireCsrf, requireAdmin, canPublishContent } = require('../middleware/auth');
const { writeAuditEvent } = require('../audit');
const { homeOutcomeLabels, outcomeDraftKey, readOutcomeDraft } = require('../home-outcomes');
const { pageIntroductions, introductionKey, introductionDraft } = require('../page-introductions');
const { storySlots, storyKey, readStoryDraft, hasStoryConsent } = require('../success-stories');
const { availableProfilePhotos } = require('../profile-photo-consent');
const { profileKey, presentationProfiles, presentationDraft } = require('../presentation-catalog');

// Register the staff screens for editing public copy and managing draft access.
function registerContentRoutes(app, database, requireLogin) {
    // Calculate what the current role can do. Some field staff can save drafts without publishing.
    function contentPermissions(user) {
        const role = user.role_name.toLowerCase();
        const canPublish = canPublishContent(user);
        const canEdit = canPublish
            || (fieldRoles.includes(role) && user.can_edit_content === true);
        return { canEdit, canPublish, canView: canEdit || role === 'viewer' };
    }

    // Use these same permissions when deciding whether a user can open an editor page.
    function requireContentView(_req, res, next) {
        if (!contentPermissions(res.locals.user).canView) return res.sendStatus(403);
        next();
    }

    // Check the ID against PostgreSQL's bigint range without rounding it to a JavaScript Number.
    function validDraftId(id) {
        return typeof id === 'string' && /^[1-9][0-9]{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n;
    }

    // Keep prior versions for history. Archive the old draft before saving its replacement.
    async function saveContentDraft(trx, key, pageName, body, username) {
        const versions = () => trx('public_content').where(key);
        const latest = await versions().orderBy('content_version', 'desc', 'last').first('content_version');
        await versions().where('publication_status', 'draft').update({ publication_status: 'archived' });
        await trx('public_content').insert({
            ...key, page_name: pageName, content_body: body,
            content_version: (latest?.content_version || 0) + 1, publication_status: 'draft',
            last_edited_by_username: username, last_edited_at: trx.fn.now(),
        });
    }

    // Promote the requested draft and return both versions so the caller can write an audit entry.
    async function publishContentDraft(trx, key, draftId) {
        const versions = () => trx('public_content').where(key);
        const draft = await versions().where({ public_content_id: draftId, publication_status: 'draft' }).first();
        if (!draft) return null;
        const previous = await versions().where('publication_status', 'published').first('content_body');
        await versions().where('publication_status', 'published').update({ publication_status: 'archived' });
        await versions().where({ public_content_id: draftId }).update({
            publication_status: 'published', published_date: trx.raw('CURRENT_DATE'),
        });
        return { draft, previous };
    }

    // Load the About page draft, live copy, and recent publish history in parallel.
    app.get('/admin/content-editor/about', requireLogin, requireContentView, async (req, res) => {
        const versions = () => database('public_content').where(aboutContentKey);
        const [draft, published, history] = await Promise.all([
            versions().where('publication_status', 'draft').first(),
            versions().where('publication_status', 'published').first(),
            versions().whereNotNull('published_date').orderBy('content_version', 'desc').limit(20),
        ]);
        res.render('admin/about-content-editor', {
            draft, published, history,
            fields: JSON.parse((draft || published)?.content_body ?? '{}'),
            csrfToken: csrfToken(req),
            ...contentPermissions(res.locals.user),
        });
    });

    // Save or publish a page version using the same transaction and audit trail for every document.
    async function writePageVersion(req, res, { key, title, editorPath, story = false, publishVersion }, readDraft, invalidDraftMessage) {
        const { action, draftId } = req.body ?? {};
        const allowed = user => action === 'publish' || action === 'withdraw' ? canPublishContent(user) : contentPermissions(user).canEdit;
        if (!allowed(res.locals.user)) return res.sendStatus(403);
        if (action !== 'save' && action !== 'publish' && !(story && action === 'withdraw' && req.body.confirm === 'yes')) {
            return res.sendStatus(400);
        }
        const body = action === 'save' ? readDraft(req.body) : null;
        if (action === 'save' && body === null) return res.status(400).send(invalidDraftMessage);
        if (action === 'publish' && !validDraftId(draftId)) return res.status(400).send('Invalid draft.');

        const status = await database.transaction(async trx => {
            const actor = await lockContentActor(trx, req.session.userID);
            if (!actor || !allowed(actor)) return 403;
            // Lock this content section for the transaction so two requests cannot publish over each other.
            await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', [
                key.page_url, key.content_section,
            ]);

            if (story && action === 'withdraw') {
                // Publish a marker so withdrawing a story never revives its original page copy.
                const current = await trx('public_content').where({ ...key, publication_status: 'published' }).first('content_body');
                if (current && JSON.parse(current.content_body).withdrawn) return 303;
                await saveContentDraft(trx, key, title, JSON.stringify({ withdrawn: true }), actor.username);
                const marker = await trx('public_content').where({ ...key, publication_status: 'draft' }).first('public_content_id');
                await publishContentDraft(trx, key, marker.public_content_id);
                await writeAuditEvent(trx, actor.username, { action: 'withdraw', table: 'public_content',
                    recordKey: marker.public_content_id, field: 'success_story' });
                return 303;
            }
            if (story) {
                const storyBody = action === 'save' ? body : (await trx('public_content')
                    .where({ ...key, public_content_id: draftId, publication_status: 'draft' }).first('content_body'))?.content_body;
                if (!storyBody) return 409;
                const copy = JSON.parse(storyBody);
                if ((copy.photo && !Object.hasOwn(await availableProfilePhotos(trx), copy.photo))
                    || (action === 'publish' && !hasStoryConsent(copy))) return 422;
            }

            if (action === 'save') {
                await saveContentDraft(trx, key, title, body, actor.username);
                return 303;
            }

            const result = await publishContentDraft(trx, key, draftId);
            if (!result) return 409;
            // A linked database update must succeed before the CMS publication can commit.
            if (publishVersion) await publishVersion(trx, JSON.parse(result.draft.content_body));
            // Keep story consent details in their private version records, outside the general audit log.
            if (story) {
                await writeAuditEvent(trx, actor.username, { action: 'publish', table: 'public_content',
                    recordKey: result.draft.public_content_id, field: 'success_story' });
                return 303;
            }
            await trx('audit_history').insert({
                staff_username: actor.username, action: 'publish', affected_table: 'public_content',
                affected_record_key: String(result.draft.public_content_id), affected_field: 'content_body',
                previous_value: result.previous?.content_body ?? null, new_value: result.draft.content_body,
                timestamp: trx.fn.now(),
            });
            return 303;
        });

        if (status === 422) return res.status(422).send('Check the story consent details and choose an approved photo or no photo.');
        if (status !== 303) return res.sendStatus(status);
        res.redirect(303, editorPath);
    }

    // Save a draft or publish the saved About page copy through the shared version workflow.
    app.post('/admin/content-editor/about', requireLogin, requireCsrf, (req, res) => {
        return writePageVersion(req, res, {
            key: aboutContentKey, title: 'About', editorPath: '/admin/content-editor/about',
        }, ({ heading, intro, story }) => {
            if (![heading, intro, story].every(field =>
                typeof field === 'string' && field.trim().length > 0 && field.trim().length <= 2000)) return null;
            return JSON.stringify({ heading: heading.trim(), intro: intro.trim(), story: story.trim() });
        }, 'Enter a heading, introduction, and story of up to 2000 characters each.');
    });

    for (const document of documents) {
        // Load the document preview and published history, plus a draft for users who can edit.
        app.get(document.editorPath, requireLogin, requireContentView, async (req, res) => {
            const permissions = contentPermissions(res.locals.user);
            const versions = await database('public_content').where(document.key)
                .andWhere(query => {
                    query.whereNotNull('published_date');
                    if (permissions.canEdit) query.orWhere('publication_status', 'draft');
                })
                .orderBy('content_version', 'desc').limit(21)
                .select('public_content_id', 'content_body', 'content_version', 'publication_status',
                    database.raw("to_char(published_date, 'YYYY-MM-DD') AS published_date"));
            const draft = versions.find(version => version.publication_status === 'draft');
            const published = versions.find(version => version.publication_status === 'published');
            const body = draft?.content_body ?? published?.content_body ?? document.defaultBody;
            res.render('admin/document-editor', {
                document, draft, body, previewHtml: renderDocument(body),
                history: versions.filter(version => version.published_date).slice(0, 20),
                documentLengthLimit, formatPublicationDate, csrfToken: csrfToken(req), ...permissions,
            });
        });

        // Validate document text and save or publish it using the shared version workflow.
        app.post(document.editorPath, requireLogin, requireCsrf, (req, res) => {
            return writePageVersion(req, res, document, ({ body }) => {
                if (typeof body !== 'string') return null;
                const copy = body.replace(/\r\n?/g, '\n').trim();
                return copy && copy.length <= documentLengthLimit && !copy.includes('\0') ? copy : null;
            }, `Enter document text of up to ${documentLengthLimit.toLocaleString('en')} characters.`);
        });
    }

    // Edit the existing homepage and pillar introductions using the shared draft and publication workflow.
    const introductionEditor = '/admin/content-editor/introductions';
    // Load the selected homepage or pillar introduction with its draft and publication history.
    app.get(introductionEditor, requireLogin, requireContentView, async (req, res) => {
        const slug = Object.hasOwn(pageIntroductions, req.query.page) ? req.query.page : 'home';
        const page = pageIntroductions[slug];
        const permissions = contentPermissions(res.locals.user);
        const versions = () => database('public_content').where(introductionKey(page));
        const [draft, history] = await Promise.all([
            permissions.canEdit ? versions().where('publication_status', 'draft').first() : null,
            versions().whereNotNull('published_date').orderBy('content_version', 'desc').limit(20),
        ]);
        const published = history.find(version => version.publication_status === 'published');
        const current = draft || published;
        res.render('admin/introduction-editor', {
            introductionEditor, pageIntroductions, slug, page, draft, history, csrfToken: csrfToken(req),
            values: current ? JSON.parse(current.content_body) : page, ...permissions,
        });
    });

    // Validate each page's editable fields before saving another content version.
    app.post(introductionEditor + '/:slug', requireLogin, requireCsrf, (req, res) => {
        const { slug } = req.params;
        if (!Object.hasOwn(pageIntroductions, slug)) return res.sendStatus(404);
        const page = pageIntroductions[slug];
        return writePageVersion(req, res, { key: introductionKey(page), title: page.name + ' introduction',
            editorPath: introductionEditor + '?page=' + slug }, body => introductionDraft(body, page),
        'Enter a heading and introduction. For a pillar, include the approach and one to six focus areas.');
    });

    // Keep homepage program outcomes separate from field visit activity and business reports.
    const outcomeEditor = '/admin/content-editor/homepage-results';
    // Show the latest approved total and any saved draft for the selected homepage result.
    app.get(outcomeEditor, requireLogin, requireContentView, async (req, res) => {
        const metric = Object.hasOwn(homeOutcomeLabels, req.query.metric) ? req.query.metric : Object.keys(homeOutcomeLabels)[0];
        const permissions = contentPermissions(res.locals.user);
        const versions = () => database('public_content').where(outcomeDraftKey(metric));
        try {
            const [draft, history, report] = await Promise.all([
                permissions.canEdit ? versions().where('publication_status', 'draft').first() : null,
                versions().whereNotNull('published_date').orderBy('content_version', 'desc').limit(20),
                database('program_outcome_reports').where({ metric, approved: true }).orderBy('report_month', 'desc')
                    .first('reported_count as count', 'source', database.raw("to_char(report_month, 'YYYY-MM') as month")),
            ]);
            res.render('admin/home-outcome-editor', {
                homeOutcomeLabels, metric, outcomeEditor, draft, history, report, csrfToken: csrfToken(req),
                values: draft ? JSON.parse(draft.content_body) : report ?? {}, ...permissions,
            });
        } catch (error) {
            if (error.code === '42P01') return res.status(503).send('The homepage results database migration is required.');
            throw error;
        }
    });

    // Publish the report and its version together so failed writes leave the prior result available.
    app.post(outcomeEditor + '/:metric', requireLogin, requireCsrf, (req, res) => {
        const { metric } = req.params;
        if (!Object.hasOwn(homeOutcomeLabels, metric)) return res.sendStatus(404);
        return writePageVersion(req, res, {
            key: outcomeDraftKey(metric), title: homeOutcomeLabels[metric], editorPath: outcomeEditor + '?metric=' + metric,
            publishVersion: (trx, report) => trx('program_outcome_reports')
                .insert({ metric, report_month: report.month + '-01', reported_count: report.count, source: report.source, approved: true })
                .onConflict(['metric', 'report_month']).merge(['reported_count', 'source', 'approved']),
        }, readOutcomeDraft, 'Enter a valid reporting month, whole-number total, and source.');
    });

    // Use a fixed page selector so staff can edit each existing public story without changing its URL.
    const storyEditor = '/admin/content-editor/stories';
    // Load the selected story and its history, keeping unpublished edits available to editors.
    app.get(storyEditor, requireLogin, requireContentView, async (req, res) => {
        const slug = Object.hasOwn(storySlots, req.query.story) ? req.query.story : 'home';
        const slot = storySlots[slug];
        const versions = () => database('public_content').where(storyKey(slot));
        const [draft, published, history, photos] = await Promise.all([
            versions().where('publication_status', 'draft').first(),
            versions().where('publication_status', 'published').orderBy('content_version', 'desc').first(),
            versions().whereNotNull('published_date').orderBy('content_version', 'desc').limit(20),
            availableProfilePhotos(database),
        ]);
        const live = published ? JSON.parse(published.content_body) : slot;
        const permissions = contentPermissions(res.locals.user);
        const values = permissions.canEdit && draft ? JSON.parse(draft.content_body) : live;
        res.set('Cache-Control', 'no-store').render('admin/story-editor', {
            storyEditor, storySlots, slug, slot, live, values, history, draft, photos, csrfToken: csrfToken(req), ...permissions,
        });
    });

    // Reuse the CMS version transaction and role checks for all story writes.
    app.post(storyEditor + '/:slug', requireLogin, requireCsrf, (req, res) => {
        const { slug } = req.params;
        if (!Object.hasOwn(storySlots, slug)) return res.sendStatus(404);
        const slot = storySlots[slug];
        return writePageVersion(req, res, { key: storyKey(slot), title: slot.label + ' success story',
            editorPath: storyEditor + '?story=' + slug, story: true }, readStoryDraft,
        'Enter a story title and text, and check the length and consent details.');
    });

    // Staff may draft presentation edits. Publishing follows the usual editor and admin roles.
    const presentationEditor = '/admin/content-editor/presentation';
    const mayDraftPresentation = user => user.role_name.toLowerCase() === 'staff' || contentPermissions(user).canEdit;
    const mayViewPresentation = user => mayDraftPresentation(user) || contentPermissions(user).canView;

    // Show the selected project or business profile, its history, and the approved photo choices.
    app.get(presentationEditor, requireLogin, async (req, res) => {
        if (!mayViewPresentation(res.locals.user)) return res.sendStatus(403);
        const profiles = await presentationProfiles(database);
        const selected = profiles.find(item => item.slug === req.query.profile) || profiles[0];
        const history = selected ? await database('public_content').where(profileKey(selected.slug))
            .orderBy('content_version', 'desc').limit(20) : [];
        const draft = history.find(row => row.publication_status === 'draft');
        res.render('admin/presentation-editor', {
            profiles, selected, history, draft, photos: await availableProfilePhotos(database), result: req.query.result,
            values: draft ? JSON.parse(draft.content_body) : selected, csrfToken: csrfToken(req),
            canEdit: mayDraftPresentation(res.locals.user), canPublish: canPublishContent(res.locals.user),
            // Staff who can draft profiles may still lack access to the business editor.
            canOpenBusinessEditor: contentPermissions(res.locals.user).canView,
        });
    });

    // Serialize edits per profile and publish only the draft version staff reviewed.
    app.post(presentationEditor + '/:slug', requireLogin, requireCsrf, async (req, res) => {
        const { action, draftId } = req.body;
        const { slug } = req.params;
        const allowed = action === 'publish' ? canPublishContent : mayDraftPresentation;
        if (!allowed(res.locals.user)) return res.sendStatus(403);
        if (!/^[a-z0-9-]{1,80}$/.test(slug)) return res.sendStatus(404);
        if (action !== 'save' && (action !== 'publish' || !validDraftId(draftId))) return res.sendStatus(400);

        const key = profileKey(slug);
        const result = await database.transaction(async trx => {
            const actor = await lockContentActor(trx, req.session.userID);
            if (!actor || !allowed(actor)) return 403;
            const first = await trx('public_content').where({ ...key, content_version: 1 }).forUpdate().first();
            if (!first) return 404;

            if (action === 'save') {
                const profile = presentationDraft(req.body, JSON.parse(first.content_body));
                if (!profile || (profile.photo && !Object.hasOwn(await availableProfilePhotos(trx), profile.photo))) return 400;
                await saveContentDraft(trx, key, profile.name, JSON.stringify(profile), actor.username);
                return 'saved';
            }

            const versions = await publishContentDraft(trx, key, draftId);
            if (!versions) return 409;
            await writeAuditEvent(trx, actor.username, {
                action: 'publish', table: 'public_content', recordKey: slug, field: 'presentation_profile',
                previous: versions.previous ? JSON.parse(versions.previous.content_body) : null,
                current: JSON.parse(versions.draft.content_body),
            });
            return 'published';
        });
        if (typeof result === 'number') {
            if (result === 400) return res.status(400).send('Check the profile fields and dates, then try again.');
            return res.sendStatus(result);
        }
        res.redirect(303, presentationEditor + '?profile=' + slug + '&result=' + result);
    });

    // Load the selected business and its recent content versions for the editor.
    app.get('/admin/content-editor', requireLogin, requireContentView, async (req, res) => {
        const businesses = await database('business').orderBy('name').select('business_id', 'name');
        const selectedId = req.query.business || String(businesses[0]?.business_id || '');
        const business = businesses.find(item => String(item.business_id) === selectedId);
        const history = business ? await database('public_content')
            .where(businessContentKey(business.business_id))
            .orderBy('content_version', 'desc').limit(20)
            .select('public_content_id', 'content_body', 'content_version', 'publication_status') : [];
        const profile = business ? await database('business').where({ business_id: business.business_id }).first('description') : null;
        res.render('admin/content-editor', {
            businesses, business, history, profile, documents, csrfToken: csrfToken(req),
            ...contentPermissions(res.locals.user),
        });
    });

    // Save a business description draft or publish it and update the business record.
    app.post('/admin/content-editor/:id', requireLogin, requireCsrf, async (req, res) => {
        const { action, draftId } = req.body;
        const allowed = user => action === 'publish' ? canPublishContent(user) : contentPermissions(user).canEdit;
        if (!allowed(res.locals.user)) return res.sendStatus(403);
        if (!/^[1-9][0-9]{0,17}$/.test(req.params.id)) return res.sendStatus(404);
        const description = typeof req.body.description === 'string' ? req.body.description.trim() : '';
        if (action === 'save' ? !description || description.length > 2000
            : action !== 'publish' || !validDraftId(draftId)) {
            return res.status(400).send('Invalid description or draft.');
        }

        const status = await database.transaction(async trx => {
            // Check current authorization under lock before making any content or audit changes.
            const actor = await lockContentActor(trx, req.session.userID);
            if (!actor || !allowed(actor)) return 403;
            const business = await trx('business').where({ business_id: req.params.id }).forUpdate().first();
            if (!business) return 404;

            const key = businessContentKey(business.business_id);
            if (action === 'save') {
                await saveContentDraft(trx, key, business.name, description, actor.username);
                return 303;
            }

            const result = await publishContentDraft(trx, key, draftId);
            if (!result) return 409;
            const { draft } = result;
            await trx('business').where({ business_id: business.business_id }).update({ description: draft.content_body });
            await trx('audit_history').insert({
                staff_username: actor.username, action: 'publish', affected_table: 'business',
                affected_record_key: String(business.business_id), affected_field: 'description',
                previous_value: business.description, new_value: draft.content_body, timestamp: trx.fn.now(),
            });
            return 303;
        });

        if (status !== 303) return res.sendStatus(status);
        res.redirect(303, `/admin/content-editor?business=${req.params.id}`);
    });

    // List the active field accounts whose draft editing permission an administrator can change.
    app.get('/admin/editor-access', requireLogin, requireAdmin, async (req, res) => {
        const accounts = await database('users').join('roles', 'roles.role_id', 'users.role_id')
            .where('users.is_active', true)
            .whereIn(database.raw('lower(roles.role_name)'), fieldRoles)
            .orderBy('users.username')
            .select('users.user_id', 'users.username',
                'users.can_edit_content');
        res.render('admin/editor-access', { accounts, csrfToken: csrfToken(req) });
    });

    // Grant or revoke draft editing access after checking both accounts inside the transaction.
    app.post('/admin/editor-access/:id', requireLogin, requireAdmin, requireCsrf, async (req, res) => {
        if (!/^[1-9][0-9]{0,9}$/.test(req.params.id) || Number(req.params.id) > 2147483647
            || !['grant', 'revoke'].includes(req.body.action)) return res.sendStatus(400);
        const changed = await database.transaction(async trx => {
            const admin = await lockActiveAdmin(trx, req.session.userID);
            if (!admin) return false;
            const account = await trx('users').join('roles', 'roles.role_id', 'users.role_id')
                .where({ 'users.user_id': req.params.id, 'users.is_active': true })
                .whereIn(trx.raw('lower(roles.role_name)'), fieldRoles).forUpdate('users')
                .first('users.user_id', 'users.can_edit_content');
            if (!account) return false;
            const allowed = req.body.action === 'grant';
            if (account.can_edit_content === allowed) return true;
            await trx('users').where({ user_id: account.user_id }).update({ can_edit_content: allowed });
            await writeAuditEvent(trx, admin.username, {
                action: req.body.action, table: 'users', recordKey: account.user_id, field: 'can_edit_content',
                previous: { allowed: account.can_edit_content === true }, current: { allowed },
            });
            return true;
        });
        if (!changed) return res.sendStatus(403);
        res.redirect(303, '/admin/editor-access');
    });
}

module.exports = { registerContentRoutes };
