const express = require('express');
const { rateLimit } = require('express-rate-limit');
const { staffRoles, allowedFieldRoles } = require('../const');
const { pendingFieldReviews } = require('../database');
const { csrfToken, requireCsrf, requireStaff, requireFieldAccess, canPublishContent } = require('../middleware/auth');
const { submission, problem, uuid, photoConsentLabels } = require('../../lib/field-submission');

// Register the field app screens, sync API, and staff review routes.
function registerFieldRoutes(app, database, requireLogin) {
    // Open the field app at its canonical URL and supply a form token for this session.
    app.get('/field', requireLogin, requireFieldAccess, (req, res) => {
        if (req.path !== '/field/') return res.redirect('/field/');
        res.render('field/index', {
            csrfToken: csrfToken(req),
            canOpenDashboard: staffRoles.includes(res.locals.user.role_name.toLowerCase()),
        });
    });

    // Open the editor for a new field visit.
    app.get('/field/new-visit', requireLogin, requireFieldAccess, (_req, res) => {
        res.render('field/new-visit', { canOpenDashboard: staffRoles.includes(res.locals.user.role_name.toLowerCase()) });
    });

    // Open the editor for a business report.
    app.get('/field/business-report', requireLogin, requireFieldAccess, (_req, res) => {
        res.render('field/business-report', { canOpenDashboard: staffRoles.includes(res.locals.user.role_name.toLowerCase()) });
    });

    // Open the screen that lists local drafts and their sync status.
    app.get('/field/sync-status', requireLogin, requireFieldAccess, (_req, res) => {
        res.render('field/sync-status', { canOpenDashboard: staffRoles.includes(res.locals.user.role_name.toLowerCase()) });
    });

    // Open the screen for comparing a local draft with the server's saved version.
    app.get('/field/sync-conflict', requireLogin, requireFieldAccess, (_req, res) => {
        res.render('field/sync-conflict');
    });

    // Hold shared locks until commit so a deactivation or role change cannot
    // race the write. The domain tables reference staff, while MFA uses users.
    async function fieldAuthor(trx, userID, roles) {
        const user = await trx('users').join('roles', 'roles.role_id', 'users.role_id')
            .join('staff', 'staff.username', 'users.username')
            .where({ 'users.user_id': userID, 'users.is_active': true, 'staff.is_active': true })
            .forShare().first('users.username', 'roles.role_name');
        if (!user || !roles.includes(user.role_name.toLowerCase())) {
            throw problem(403, 'An active staff profile with field access is required. Contact your administrator.');
        }
        return user;
    }

    // Compare the offline vault's account ID with the signed-in account before accepting API requests.
    function requireVaultOwner(req, res, next) {
        if (req.get('X-Field-Account') !== String(res.locals.user.user_id)) {
            return res.status(403).json({ error: 'Sign in with the account that owns this offline vault.', signIn: true });
        }
        next();
    }

    // Return the project and business choices that the field app can cache for offline use.
    app.get('/field/api/references', requireLogin, requireFieldAccess, requireVaultOwner, async (req, res) => {
        const references = await database.transaction(async trx => {
            await fieldAuthor(trx, req.session.userID, allowedFieldRoles);
            // Field access is role-wide in the existing schema. Send only picker fields.
            const projects = await trx('projects').orderBy('project_name').orderBy('project_id')
                .select('project_id as id', 'project_name as name');
            const businesses = await trx('business').orderBy('name').orderBy('business_id')
                .select('business_id as id', 'name');
            return { projects, businesses };
        });
        res.json({ ...references, accountId: String(req.session.userID), csrfToken: csrfToken(req) });
    });

    const syncLimiter = rateLimit({ windowMs: 60000, limit: 120,
        keyGenerator: req => String(req.session.userID), standardHeaders: 'draft-8', legacyHeaders: false,
        message: { error: 'Too many submissions. Wait a minute and retry.' } });
    // Receive a draft using its browser-generated ID. Check session ownership and request headers before reading the JSON body.
    app.put('/field/api/entries/:id', requireLogin, requireFieldAccess, requireVaultOwner, syncLimiter,
        (req, res, next) => {
            if (!req.session.csrfToken || req.get('X-CSRF-Token') !== req.session.csrfToken) {
                return res.status(403).json({ error: 'Your session changed. Sign in again and retry.', signIn: true });
            }
            if (!uuid.test(req.params.id)) throw problem(422, 'Invalid draft identifier.');
            if (!req.is('application/json')) throw problem(415, 'Send the entry as JSON.');
            next();
        }, express.json({ limit: '820kb' }), async (req, res) => {
            const { entry, photos, hash } = submission(req.body);
            const id = req.params.id;
            const result = await database.transaction(async trx => {
                const author = await fieldAuthor(trx, req.session.userID, allowedFieldRoles);
                // Look for this draft ID in the database. An identical retry gets the original receipt.
                async function previousReceipt() {
                    const saved = await trx('field_entries').where({ client_uuid: id }).first('*', trx.raw('date::text as date'));
                    if (!saved) return null;
                    if (saved.sync_user_id !== req.session.userID) throw problem(409, 'This draft identifier is already in use. Contact your administrator.');
                    const receipt = { id, fieldEntryId: saved.field_entry_id, syncedAt: saved.synced_at };
                    if (saved.submission_hash === hash) return { status: 200, receipt };
                    const stored = {};
                    for (const key of ['entry_type', 'project_id', 'business_id', 'date', 'location', 'note',
                        'people_served', 'employee_count', 'monthly_revenue', 'hours_worked', 'latitude', 'longitude',
                        'consent_recorded', 'review_status']) stored[key] = saved[key];
                    const links = await trx('field_entry_photos').where({ field_entry_id: saved.field_entry_id })
                        .join('media', 'media.media_id', 'field_entry_photos.media_id').orderBy('file_name')
                        .select('file_name', 'field_consent_at_upload');
                    const photoConsent = Object.fromEntries(links.map(photo => [photo.file_name, photo.field_consent_at_upload]));
                    // If the same ID has different content, send back the saved version for comparison.
                    return { status: 409, receipt: { error: 'A different version of this entry is already saved.',
                        saved: { ...receipt, entry: stored, photos: links.map(photo => photo.file_name), photoConsent } } };
                }
                const previous = await previousReceipt();
                if (previous) return previous;
                const project = entry.project_id != null;
                const reference = project
                    ? await trx('projects').where({ project_id: entry.project_id }).forShare().first('pillar_id')
                    : await trx('business').where({ business_id: entry.business_id }).forShare().first('business_id');
                if (!reference) throw problem(422, 'The selected ' + (project ? 'project' : 'business') + ' is unavailable. Edit the draft and select a current reference.');

                const [created] = await trx('field_entries').insert({ ...entry, pillar_id: reference.pillar_id ?? null,
                    client_uuid: id, sync_user_id: req.session.userID, submission_hash: hash,
                    recorded_by_username: author.username, review_status: 'pending', record_version: 1,
                    last_modified: trx.fn.now(), synced_at: trx.fn.now() })
                    .onConflict('client_uuid').ignore().returning(['field_entry_id', 'synced_at']);
                // A concurrent retry may have committed while this INSERT waited.
                if (!created) return previousReceipt();
                for (const photo of photos) {
                    const [media] = await trx('media').insert({
                        file_name: photo.id + '.jpg', file_type: 'image/jpeg', photo_bytes: photo.bytes,
                        file_location: '/admin/field-review/photos/' + id + '/' + photo.id,
                        uploaded_by_username: author.username, uploaded_at: trx.fn.now(),
                        consent_status: 'pending', publication_status: 'unpublished',
                        field_consent_at_upload: photo.consent_at_upload,
                    }).returning('media_id');
                    await trx('field_entry_photos').insert({ field_entry_id: created.field_entry_id, media_id: media.media_id });
                }
                return { status: 201, receipt: { id, fieldEntryId: created.field_entry_id, syncedAt: created.synced_at } };
            });
            res.status(result.status).json(result.receipt);
        });

    // List uploaded entries waiting for staff review, along with their linked photos.
    app.get('/admin/field-review', requireLogin, requireStaff, async (req, res) => {
        await fieldAuthor(database, req.session.userID, staffRoles);
        const entries = await pendingFieldReviews(database).leftJoin('projects as p', 'p.project_id', 'e.project_id')
            .leftJoin('business as b', 'b.business_id', 'e.business_id')
            .orderBy('e.synced_at').limit(50)
            .select('e.*', 'p.project_name', 'b.name as business_name').column(database.raw('e.date::text as entry_date'));
        const photos = await database('field_entry_photos as f').join('media as m', 'm.media_id', 'f.media_id')
            .whereIn('f.field_entry_id', entries.map(e => e.field_entry_id)).whereNotNull('m.photo_bytes')
            .orderBy('m.media_id').select('f.field_entry_id', 'm.media_id', 'm.file_name', 'm.field_consent_at_upload');
        res.render('admin/field-review', {
            entries, photos, photoConsentLabels, csrfToken: csrfToken(req), canManagePhotoConsent: canPublishContent(res.locals.user),
        });
    });

    // Serve a photo linked to the specified field entry to signed-in staff.
    app.get('/admin/field-review/photos/:entry/:photo', requireLogin, requireStaff, async (req, res) => {
        if (!uuid.test(req.params.entry) || !uuid.test(req.params.photo)) return res.sendStatus(404);
        await fieldAuthor(database, req.session.userID, staffRoles);
        const photo = await database('media as m').join('field_entry_photos as f', 'f.media_id', 'm.media_id')
            .join('field_entries as e', 'e.field_entry_id', 'f.field_entry_id')
            .where({ 'e.client_uuid': req.params.entry, 'm.file_name': req.params.photo + '.jpg' })
            .first('m.photo_bytes');
        if (!photo?.photo_bytes) return res.sendStatus(404);
        res.set('X-Content-Type-Options', 'nosniff').type('image/jpeg').send(photo.photo_bytes);
    });

    // Apply the requested review decision after checking the reviewer's current role.
    app.post('/admin/field-review/:id', requireLogin, requireStaff, requireCsrf, async (req, res) => {
        const { decision } = req.body;
        if (!uuid.test(req.params.id)) return res.sendStatus(400);
        if (decision === 'approved') return res.status(409).send('Reload Field review and choose an approval option.');
        if (!['approve-internal', 'approve-publication', 'rejected'].includes(decision)) return res.sendStatus(400);
        const rejected = decision === 'rejected';
        const changed = await database.transaction(async trx => {
            const reviewer = await fieldAuthor(trx, req.session.userID, staffRoles);
            return trx('field_entries').where({ client_uuid: req.params.id, review_status: 'pending' }).update({
                review_status: rejected ? 'rejected' : 'approved', reviewed_by_username: reviewer.username, reviewed_at: trx.fn.now(),
                record_version: trx.raw('record_version + 1'), last_modified: trx.fn.now(),
                ...(!rejected && { consent_recorded: decision === 'approve-publication' }),
            });
        });
        if (!changed) return res.status(409).send('This entry has already been reviewed. Reload Field review.');
        res.redirect('/admin/field-review');
    });
}

module.exports = { registerFieldRoutes };
