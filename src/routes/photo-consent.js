const { randomUUID } = require('node:crypto');
const { lockContentActor } = require('../database');
const { completePhotoRosters, publicFieldPhotos } = require('../field-photos');
const { csrfToken, requireCsrf, canPublishContent } = require('../middleware/auth');
const { problem, uuid, photoConsentLabels } = require('../../lib/field-submission');
const { validBigintId, formText } = require('../../lib/inquiries');
const { localDate } = require('../../lib/inquiry-workflow');

// Register the public photo endpoint and the staff screens that manage publication consent.
function registerPhotoRoutes(app, database, requireLogin, publishFieldResults) {
    // Find stored JPEGs that are attached to a field entry.
    function consentPhoto(db, id) {
        const query = db('media as media').where('media.file_type', 'image/jpeg').whereNotNull('media.photo_bytes')
            .whereIn('media.consent_status', ['pending', 'approved'])
            .whereExists(db('field_entry_photos as attachment').whereColumn('attachment.media_id', 'media.media_id'));
        return id == null ? query : query.where('media.media_id', id);
    }

    // Send the raw JPEG bytes and tell the browser their type and length.
    function sendPhoto(res, bytes) {
        res.set({ 'X-Content-Type-Options': 'nosniff', 'Content-Length': String(bytes.length) })
            .type('image/jpeg').end(bytes);
    }

    // When public field results are enabled, serve photos that still meet the publication rules.
    app.get('/impact-map/photos/:id', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        if (!publishFieldResults || !database || !uuid.test(req.params.id)) return res.sendStatus(404);
        try {
            const photo = await publicFieldPhotos(database).where('publication.public_id', req.params.id)
                .first('media.photo_bytes');
            if (!photo?.photo_bytes) return res.sendStatus(404);
            return sendPhoto(res, photo.photo_bytes);
        } catch (error) {
            if (error.code === '42P01') return res.sendStatus(404);
            throw error;
        }
    });

    // Require publishing permission throughout this section. Recheck the active account on reads.
    app.use('/admin/photo-consent', requireLogin, async (req, res, next) => {
        if (!canPublishContent(res.locals.user)) return res.sendStatus(403);
        if (['GET', 'HEAD'].includes(req.method)
            && !canPublishContent(await lockContentActor(database, req.session.userID))) return res.sendStatus(403);
        next();
    });

    // List field photos for staff to review.
    app.get('/admin/photo-consent', async (req, res) => {
        const query = consentPhoto(database)
            .leftJoin('field_photo_reviews as review', 'review.media_id', 'media.media_id')
            .orderBy('media.media_id', 'desc').limit(26);
        if (validBigintId(req.query.before)) query.where('media.media_id', '<', req.query.before);
        const photos = await query.select('media.media_id', 'media.field_consent_at_upload', 'review.public_id',
            database.raw("TO_CHAR(media.uploaded_at AT TIME ZONE 'Pacific/Guadalcanal', 'YYYY-MM-DD') AS upload_date"));
        const before = photos.length > 25 ? photos[24].media_id : null;
        res.render('admin/photo-consent-list', { photos: photos.slice(0, 25), before, photoConsentLabels, csrfToken: csrfToken(req) });
    });

    // Load the photo, its consent roster, and the choices needed for the review form.
    app.get('/admin/photo-consent/:id', async (req, res) => {
        if (!validBigintId(req.params.id)) return res.sendStatus(404);
        const photo = await consentPhoto(database, req.params.id)
            .leftJoin('field_photo_reviews as review', 'review.media_id', 'media.media_id')
            .first('media.media_id', 'media.caption', 'media.field_consent_at_upload',
                'review.version', 'review.verified_at', 'review.public_id');
        if (!photo) return res.sendStatus(404);
        const [entries, subjects, events] = await Promise.all([
            database('field_entries as entry')
                .join('field_entry_photos as photo', 'photo.field_entry_id', 'entry.field_entry_id')
                .leftJoin('projects as p', 'p.project_id', 'entry.project_id')
                .leftJoin('business as b', 'b.business_id', 'entry.business_id')
                .where('photo.media_id', req.params.id).orderBy('entry.field_entry_id')
                .select('entry.review_status', 'entry.consent_recorded', 'p.project_name', 'b.name as business_name',
                    database.raw('entry.date::text as entry_date')),
            database('field_photo_subjects').where('media_id', req.params.id).orderBy('photo_subject_id')
                .select('photo_subject_id', 'subject_reference', 'authorization_type',
                    database.raw('consent_date::text, guardian_reference, guardian_authorized_date::text, withdrawn_date::text')),
            database('field_photo_events').where('media_id', req.params.id).orderBy('photo_event_id', 'desc')
                .select('action', 'performed_by_username', 'performed_at', 'photo_subject_id'),
        ]);
        res.render('admin/photo-consent', { photo, entries, subjects, events, photoConsentLabels, csrfToken: csrfToken(req) });
    });

    // Preview the original photo inside the protected staff workflow.
    app.get('/admin/photo-consent/:id/photo', async (req, res) => {
        if (!validBigintId(req.params.id)) return res.sendStatus(404);
        const photo = await consentPhoto(database, req.params.id).first('media.photo_bytes');
        if (!photo?.photo_bytes) return res.sendStatus(404);
        sendPhoto(res, photo.photo_bytes);
    });

    // Check that the submitted date exists and is no later than today.
    function validPhotoConsentDate(value, today) {
        if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)
            || value < '0001-01-01' || value > today) return false;
        const date = new Date(value + 'T00:00:00Z');
        return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
    }

    // Apply the chosen consent or publication action inside a database transaction.
    app.post('/admin/photo-consent/:id', requireCsrf, async (req, res) => {
        const id = req.params.id;
        const { action, version, confirm, subject_id, authorization_type, consent_date,
            guardian_authorized_date, withdrawn_date } = req.body;
        const subjectReference = formText(req.body.subject_reference, 120);
        const guardianReference = formText(req.body.guardian_reference, 120);
        const validReference = value => value.length > 0 && value.length <= 120 && !/\p{Cc}/u.test(value);
        if (!validBigintId(id)) return res.sendStatus(404);
        if (!['add-subject', 'record-consent', 'verify-roster', 'publish', 'unpublish', 'withdraw'].includes(action)) {
            return res.sendStatus(400);
        }
        if (['verify-roster', 'publish', 'unpublish', 'withdraw'].includes(action) && confirm !== 'yes') {
            return res.status(400).send('Confirm the action before submitting.');
        }

        await database.transaction(async trx => {
            const actor = await lockContentActor(trx, req.session.userID);
            if (!canPublishContent(actor)) throw problem(403, 'Access denied.');

            // Serialize every consent edit and publication on the same media row.
            const media = await consentPhoto(trx, id).forUpdate('media')
                .first(trx.raw(`${localDate}::text as today`));
            if (!media) throw problem(404, 'Photo not found.');
            const reviews = () => trx('field_photo_reviews').where('media_id', id);
            const review = await reviews().first();
            // Compare the form's version with the current review to catch stale edits.
            // A withdrawal can proceed even if someone updated the review after the form opened.
            if ((action !== 'withdraw' && String(review?.version ?? 0) !== version)
                || (!review && action !== 'add-subject')) {
                throw problem(409, 'Photo consent has changed. Reload the photo before continuing.');
            }

            const change = { version: trx.raw('version + 1') };
            const subjects = () => trx('field_photo_subjects').where('media_id', id);
            const event = { media_id: id, action, performed_by_username: actor.username };
            if (action === 'add-subject') {
                if (!validReference(subjectReference) || !['adult', 'guardian'].includes(authorization_type)) {
                    throw problem(400, 'Enter a private subject reference and choose the authorization type.');
                }
                if (await subjects().whereRaw('LOWER(subject_reference) = LOWER(?)', [subjectReference]).first()) {
                    throw problem(409, 'This subject is already on the photo roster.');
                }
                if (!review) await trx('field_photo_reviews').insert({ media_id: id });
                const [subject] = await trx('field_photo_subjects').insert({
                    media_id: id, subject_reference: subjectReference, authorization_type,
                }).returning('photo_subject_id');
                event.photo_subject_id = subject.photo_subject_id;
            }

            // Consent and withdrawal apply to one person on this photo's roster.
            if (action === 'record-consent' || action === 'withdraw') {
                if (!validBigintId(subject_id)) throw problem(400, 'Select a subject on this photo.');
                const subject = await subjects().where('photo_subject_id', subject_id)
                    .first('authorization_type', 'withdrawn_date', trx.raw('consent_date::text'));
                if (!subject) throw problem(404, 'Subject not found.');
                if (subject.withdrawn_date) throw problem(409, 'This subject has already withdrawn consent.');
                const update = {};
                if (action === 'record-consent') {
                    if (subject.consent_date) throw problem(409, 'Consent has already been recorded for this subject.');
                    if (!validPhotoConsentDate(consent_date, media.today)) throw problem(400, 'Enter a valid consent date.');
                    update.consent_date = consent_date;
                    if (subject.authorization_type === 'guardian') {
                        if (!validReference(guardianReference) || !validPhotoConsentDate(guardian_authorized_date, media.today)) {
                            throw problem(400, 'Enter a private guardian reference and a valid authorization date.');
                        }
                        update.guardian_reference = guardianReference;
                        update.guardian_authorized_date = guardian_authorized_date;
                    }
                } else {
                    if (!validPhotoConsentDate(withdrawn_date, media.today)
                        || (subject.consent_date && withdrawn_date < subject.consent_date)) {
                        throw problem(400, 'Enter a valid withdrawal date on or after any recorded consent date.');
                    }
                    update.withdrawn_date = withdrawn_date;
                }
                await subjects().where('photo_subject_id', subject_id).update(update);
                event.photo_subject_id = subject_id;
            }

            if (action === 'unpublish' && !review.public_id) throw problem(409, 'This photo is already private.');
            // Clear the public link when staff unpublish, add a subject, or record a withdrawal.
            if (['add-subject', 'unpublish', 'withdraw'].includes(action)) {
                Object.assign(change, { public_id: null, published_entry_id: null, published_at: null });
                if (action !== 'unpublish') change.verified_at = null;
                event.public_id = review?.public_id;
            }

            if (action === 'verify-roster' || action === 'publish') {
                if (!await completePhotoRosters(trx).where('review.media_id', id).first('review.media_id')) {
                    throw problem(409, 'Verify that every subject has dated permission and any required guardian approval, with no withdrawals.');
                }
                if (review.public_id) throw problem(409, 'This photo is already published.');
                if (action === 'verify-roster') change.verified_at = trx.fn.now();
            }

            // Publication also needs a previously verified roster and an approved field entry with consent.
            if (action === 'publish') {
                if (!review.verified_at) throw problem(409, 'Verify the photo roster before publishing.');
                const entry = await trx('field_entry_photos as photo')
                    .join('field_entries as entry', 'entry.field_entry_id', 'photo.field_entry_id')
                    .where({ 'photo.media_id': id, 'entry.review_status': 'approved', 'entry.consent_recorded': true })
                    .orderBy('entry.field_entry_id').forShare('entry', 'photo').first('entry.field_entry_id');
                if (!entry) throw problem(409, 'Publication requires an approved field entry with recorded consent.');
                Object.assign(change, { public_id: randomUUID(),
                    published_entry_id: entry.field_entry_id, published_at: trx.fn.now() });
                event.public_id = change.public_id;
            }

            await reviews().update(change);
            await trx('field_photo_events').insert(event);
        });

        res.redirect(303, `/admin/photo-consent/${id}`);
    });

    // Show a temporary-unavailability response if a photo consent table is missing.
    app.use('/admin/photo-consent', (error, _req, res, next) => {
        if (error.code !== '42P01') return next(error);
        res.status(503).send('Photo consent is temporarily unavailable.');
    });
}

module.exports = { registerPhotoRoutes };
