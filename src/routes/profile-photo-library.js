const { photos } = require('../presentation-catalog');
const { lockContentActor } = require('../database');
const { csrfToken, requireCsrf, canPublishContent } = require('../middleware/auth');
const { localDate } = require('../../lib/inquiry-workflow');

// Preserve the supplied date, rejecting future dates and dates that do not exist.
function validPermissionDate(value, today) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value < '0001-01-01' || value > today) return false;
    const date = new Date(value + 'T00:00:00Z');
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function nameField(value) {
    return typeof value === 'string' ? value.trim().slice(0, 121) : '';
}

// Editors manage per-photo consent here. Private records are never passed to public templates.
function registerProfilePhotoLibrary(app, database, requireLogin) {
    const library = '/admin/content-editor/profile-photos';
    // Show editors and administrators the consent records for the selected profile photo.
    app.get(library, requireLogin, async (req, res) => {
        if (!canPublishContent(await lockContentActor(database, req.session.userID))) return res.sendStatus(403);
        const key = Object.hasOwn(photos, req.query.photo) ? req.query.photo : Object.keys(photos)[0];
        try {
            const [review, permissions] = await Promise.all([
                database('profile_photo_reviews').where({ photo_key: key }).first(),
                database('profile_photo_permissions').where({ photo_key: key }).orderBy('recorded_at')
                    .select('subject_name', 'guardian_name', database.raw('permission_date::text')),
            ]);
            res.set('Cache-Control', 'no-store').render('admin/profile-photo-library', {
                library, photos, key, review, permissions, csrfToken: csrfToken(req), result: req.query.result,
            });
        } catch (error) {
            if (error.code === '42P01') return res.status(503).send('The profile photo consent migration is required.');
            throw error;
        }
    });

    // Lock the photo while consent is saved, clearance is granted, or access is withdrawn.
    app.post(library + '/:key', requireLogin, requireCsrf, async (req, res) => {
        const { key } = req.params;
        if (!Object.hasOwn(photos, key)) return res.sendStatus(404);
        const { action, subject_type, permission_date, confirmed } = req.body;
        if (!['record', 'clear', 'withdraw'].includes(action)) return res.sendStatus(400);
        const result = await database.transaction(async trx => {
            const actor = await lockContentActor(trx, req.session.userID);
            if (!canPublishContent(actor)) return 403;
            const photo_key = key;
            await trx('profile_photo_reviews').insert({ photo_key }).onConflict('photo_key').ignore();
            const rows = () => trx('profile_photo_reviews').where({ photo_key });
            const review = await rows().forUpdate().first();
            if (review.withdrawn_at) return action === 'withdraw' ? 'withdrawn' : 409;

            if (action === 'record') {
                const subject_name = nameField(req.body.subject_name);
                const guardian_name = nameField(req.body.guardian_name);
                const { today } = (await trx.select(trx.raw('(' + localDate + ')::text as today')))[0];
                if (!subject_name || subject_name.length > 120 || guardian_name.length > 120
                    || !['adult', 'child'].includes(subject_type)
                    || (subject_type === 'child' ? !guardian_name : Boolean(guardian_name))
                    || !validPermissionDate(permission_date, today)) return 400;
                const inserted = await trx('profile_photo_permissions')
                    .insert({ photo_key, subject_name, guardian_name: guardian_name || null, permission_date, recorded_by: actor.username })
                    .onConflict(['photo_key', 'subject_name']).ignore().returning('subject_name');
                return inserted.length ? 'recorded' : 409;
            }

            if (confirmed !== 'yes') return 400;
            if (action === 'withdraw') {
                await rows().update({ withdrawn_at: trx.fn.now(), withdrawn_by: actor.username });
                return 'withdrawn';
            }

            const permission = await trx('profile_photo_permissions').where({ photo_key }).first('subject_name');
            if (!permission) return 409;
            if (!review.cleared_at) await rows().update({ cleared_at: trx.fn.now() });
            return 'cleared';
        });
        if (typeof result === 'number') {
            if (result === 400) return res.status(400).send('Check the names, subject type, permission date, or confirmation.');
            if (result === 409) return res.status(409).send('This permission is already recorded, the photo was withdrawn, or an individual permission record is required.');
            return res.sendStatus(result);
        }
        res.redirect(303, library + '?photo=' + key + '&result=' + result);
    });
}

module.exports = { registerProfilePhotoLibrary };
