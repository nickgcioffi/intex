const { registerCrmContacts, inquiryContactDetails } = require('./crm-contacts');
const { createHash } = require('node:crypto');
const { staffRoles } = require('../const');
const { lockActiveAdmin } = require('../database');
const { csrfToken, requireAdmin, requireCsrf, requireStaff } = require('../middleware/auth');
const { writeAuditEvent } = require('../audit');
const { inquiryTypes, inquiryStatuses, newStatus, formText, validBigintId, inquiryStatus } = require('../../lib/inquiries');
const { fields: triageFields, reviewValues } = require('../../lib/inquiry-ai');
const { createInquiryWorkflow, enqueueEmail, markContacted, auditStatusChange, isEmail, overdueSql,
    triageTable, reviewTable, emailTable } = require('../../lib/inquiry-workflow');

const exportInquiryFields = [
    'inquiry_id', 'inquiry_type', 'first_name', 'last_name', 'email', 'phone',
    'organization', 'role', 'country', 'state', 'message', 'consent_to_be_contacted', 'newsletter_opt_in',
    'source_page', 'giving_range', 'university', 'university_program',
];
const exportCrmFields = ['status', 'assigned_staff_username', 'internal_notes'];
const exportHeaders = [...exportInquiryFields, 'pillars', 'support_types', 'submission_date', ...exportCrmFields, 'last_contacted'];
const normalizedStatus = "lower(btrim(coalesce(c.status, '')))";

// Validate calendar dates before sending them to PostgreSQL as filter bounds.
function validDateFilter(value) {
    return value === '' || (/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value) &&
        Number.isFinite(Date.parse(value)) && new Date(value).toISOString().startsWith(value + 'T'));
}

function csvRow(values) {
    return values.map(value => {
        const text = String(value ?? '');
        // Prefix formula-like cells before quoting so spreadsheet apps read submitted text as text.
        const prefix = /^[\t\r\n]|^\s*[=+\-@＝＋－＠]/u.test(text) ? "'" : '';
        return `"${prefix}${text.replaceAll('"', '""')}"`;
    }).join(',');
}

// Register the staff inquiry inbox and create the worker used by the public submission routes.
function registerInquiryRoutes(app, { database, env, emailFetch, openaiFetch, sessionSecret, requireLogin }) {
    // Join each inquiry to any CRM record so the inbox includes its owner and status.
    function inquiriesWithCrm(db = database) {
        return db('inquiries as i').leftJoin('crm as c', 'c.inquiry_id', 'i.inquiry_id');
    }

    // Build the list of active staff accounts eligible to own an inquiry.
    function inquiryOwners(db = database) {
        return db('staff as s').join('users as u', 'u.username', 's.username')
            .join('roles as r', 'r.role_id', 'u.role_id')
            .where({ 's.is_active': true, 'u.is_active': true })
            .whereIn(db.raw('lower(r.role_name)'), staffRoles)
            .select('s.username', 's.first_name', 's.last_name', 'u.email', 's.user_id as staff_id').orderBy('s.username');
    }

    function lockInquiryActor(trx, userID) {
        return trx('users as u').join('roles as r', 'r.role_id', 'u.role_id')
            .where({ 'u.user_id': userID, 'u.is_active': true }).whereIn(trx.raw('lower(r.role_name)'), staffRoles)
            .forShare('u').first('u.username');
    }

    const inquiryWorkflow = createInquiryWorkflow({ database, env, emailFetch, openaiFetch, sessionSecret, ownerQuery: inquiryOwners });
    app.locals.inquiryWorker = inquiryWorkflow.runOnce;

    // Read the newest saved review so the page and update route use the same version.
    function latestInquiryReview(db, id) {
        return db(reviewTable).where({ inquiry_id: id }).orderBy('review_id', 'desc').first();
    }

    // Render the public FIH page.
    app.get('/fih', async (req, res) => {
        res.render('public/fih');
    });

    // Apply the same filters to open and closed inquiries, with independent pages for each section.
    app.get('/admin/inquiries', requireLogin, requireStaff, async (req, res) => {
        const openPage = Number(req.query.page || 1);
        const requestedClosedPage = Number(req.query.closedPage || 1);
        if (!Number.isSafeInteger(openPage) || openPage < 1 || openPage > 100000 ||
            !Number.isSafeInteger(requestedClosedPage) || requestedClosedPage < 1) {
            return res.sendStatus(400);
        }
        const { topic = '', status = '', from = '', to = '' } = req.query;
        const filters = { topic: formText(topic, 30), status: formText(status, 30), from: formText(from, 10), to: formText(to, 10) };
        const view = { filters, inquiryStatus, inquiryTypes, inquiryStatuses, csrfToken: csrfToken(req),
            canExport: res.locals.user.role_name.toLowerCase() === 'admin' };
        let filterError;
        if (typeof topic !== 'string' || typeof status !== 'string' ||
            (topic && !Object.hasOwn(inquiryTypes, topic)) || (status && !inquiryStatuses.includes(status))) {
            filterError = 'Choose a topic and status from the lists.';
        } else if (typeof from !== 'string' || typeof to !== 'string' || !validDateFilter(from) || !validDateFilter(to)) {
            filterError = 'Enter valid received dates.';
        } else if (from && to && from > to) {
            filterError = 'The start date must be on or before the end date.';
        }
        if (filterError) return res.status(400).render('admin/inquiries', { ...view, filterError });

        const openPageSize = 50;
        const closedPageSize = 6;
        const filteredInquiries = inquiriesWithCrm();
        if (topic) filteredInquiries.where('i.inquiry_type', topic);
        if (from) filteredInquiries.where('i.submission_date', '>=', from);
        if (to) filteredInquiries.where('i.submission_date', '<=', to);
        // The New filter includes missing CRM records and legacy Pending statuses.
        if (status === newStatus) {
            filteredInquiries.whereRaw(normalizedStatus + ' in (?, ?, ?)', ['', 'new', 'pending']);
        } else if (status) {
            filteredInquiries.whereRaw(normalizedStatus + ' = ?', [status.toLowerCase()]);
        }

        // Use one snapshot for the page count and both tables while staff may be closing or reopening records.
        const { openRows, closedRows, closedPage, lastClosedPage } = await database.transaction(async trx => {
            const closedInquiries = filteredInquiries.clone().transacting(trx).whereRaw(normalizedStatus + ' = ?', ['closed']);
            const { total } = await closedInquiries.clone().count('* as total').first();
            const lastClosedPage = Math.max(1, Math.ceil(Number(total) / closedPageSize));
            const closedPage = Math.min(requestedClosedPage, lastClosedPage);
            const columns = ['i.inquiry_id', 'i.inquiry_type', 'i.first_name', 'i.last_name', 'i.email',
                trx.raw('i.submission_date::text as submission_date'), 'c.status', 'c.assigned_staff_username',
                trx.raw(overdueSql + ' as overdue')];
            const openRows = await filteredInquiries.clone().transacting(trx).whereRaw(normalizedStatus + ' <> ?', ['closed'])
                .select(columns).orderBy('i.inquiry_id', 'desc').limit(openPageSize + 1).offset((openPage - 1) * openPageSize);
            const closedRows = await closedInquiries.select(columns).orderBy('i.inquiry_id', 'desc')
                .limit(closedPageSize).offset((closedPage - 1) * closedPageSize);
            return { openRows, closedRows, closedPage, lastClosedPage };
        }, { isolationLevel: 'repeatable read', readOnly: true });

        const showClosed = req.query.closedPage !== undefined || status === 'Closed';
        const pageUrl = (page, archivePage, section) => {
            const values = { ...filters, page: page > 1 ? page : null, closedPage: archivePage };
            const query = new URLSearchParams(Object.entries(values).filter(([, value]) => value));
            return '/admin/inquiries' + (query.size ? '?' + query : '') + '#' + section;
        };
        const openPageUrl = page => pageUrl(page, showClosed ? closedPage : null, 'open-inquiries');
        const closedPageNumbers = lastClosedPage <= 5
            ? Array.from({ length: lastClosedPage }, (_, index) => index + 1)
            : [...new Set([1, closedPage - 1, closedPage, closedPage + 1, lastClosedPage])]
                .filter(number => number >= 1 && number <= lastClosedPage)
                .sort((a, b) => a - b);

        res.render('admin/inquiries', { ...view, filterError: null, showClosed,
            openInquiries: openRows.slice(0, openPageSize), closedInquiries: closedRows, closedPage,
            openPreviousUrl: openPage > 1 ? openPageUrl(openPage - 1) : null,
            openNextUrl: openRows.length > openPageSize && openPage < 100000 ? openPageUrl(openPage + 1) : null,
            closedPages: closedPageNumbers.map(number => ({
                number, url: pageUrl(openPage, number, 'closed-inquiries'),
            })),
        });
    });

    // Export one row per inquiry, with related choices grouped into CSV cells.
    app.post('/admin/inquiries/export', requireLogin, requireAdmin, requireCsrf, async (req, res) => {
        const csv = await database.transaction(async trx => {
            const admin = await lockActiveAdmin(trx, req.session.userID);
            if (!admin) return null;

            const rows = await inquiriesWithCrm(trx)
                .select(...exportInquiryFields.map(field => 'i.' + field), ...exportCrmFields.map(field => 'c.' + field),
                    trx.raw(`(select string_agg(p.name, ', ' order by p.name)
                        from inquiry_pillars ip join pillars p on p.pillar_id = ip.pillar_id
                        where ip.inquiry_id = i.inquiry_id) as pillars`),
                    trx.raw(`(select string_agg(s.support_type, ', ' order by s.support_type)
                        from inquiry_support_types s where s.inquiry_id = i.inquiry_id) as support_types`),
                    trx.raw("to_char(i.submission_date, 'YYYY-MM-DD') AS submission_date"),
                    trx.raw("to_char(c.last_contacted, 'YYYY-MM-DD') AS last_contacted"))
                .orderBy('i.inquiry_id', 'desc');
            const lines = [csvRow(exportHeaders)];
            for (const row of rows) {
                row.status = inquiryStatus(row.status);
                lines.push(csvRow(exportHeaders.map(field => row[field])));
            }
            const content = lines.join('\r\n') + '\r\n';

            // Commit the export record before the server sends the CSV. Record the count without contact details.
            await writeAuditEvent(trx, admin.username, {
                action: 'export', table: 'crm', recordKey: 'all', field: 'csv', current: { row_count: rows.length },
            });
            return content;
        });
        if (csv === null) return res.sendStatus(403);
        return res.set('X-Content-Type-Options', 'nosniff')
            .attachment('crm-inquiries.csv').type('text/csv; charset=utf-8').send(csv);
    });

    // Register the partner directory before the generic inquiry ID route.
    registerCrmContacts(app, database, requireLogin, lockInquiryActor);

    // Load the inquiry, its assignments and categories, and any available triage or email history.
    app.get('/admin/inquiries/:id', requireLogin, requireStaff, async (req, res) => {
        const id = req.params.id;
        if (!validBigintId(id)) return res.sendStatus(404);
        const inquiry = await inquiriesWithCrm().where('i.inquiry_id', id)
            .first('i.*', database.raw('i.submission_date::text as received_date'), 'c.status', 'c.assigned_staff_username', 'c.internal_notes',
                database.raw(overdueSql + ' as overdue'));
        if (!inquiry) return res.sendStatus(404);
        const [owners, pillars, support, contact] = await Promise.all([
            inquiryOwners(),
            database('inquiry_pillars as ip').join('pillars as p', 'p.pillar_id', 'ip.pillar_id')
                .where('ip.inquiry_id', id).orderBy('p.name').pluck('p.name'),
            database('inquiry_support_types').where({ inquiry_id: id }).orderBy('support_type').pluck('support_type'),
            inquiryContactDetails(database, inquiry.crm_contact_id),
        ]);
        const ready = await inquiryWorkflow.available();
        const [triage, review, emails] = ready ? await Promise.all([
            database(triageTable).where({ inquiry_id: id }).first(), latestInquiryReview(database, id),
            database(emailTable).where({ inquiry_id: id }).orderBy('created_at', 'desc').limit(20)
                .select('kind', 'state', 'provider_event', 'last_error', 'approved_by', 'created_at', 'review_id'),
        ]) : [null, null, []];
        res.set('Cache-Control', 'no-store').render('admin/inquiry-detail', { inquiry, owners, pillars, support, contact, inquiryTypes,
            inquiryStatuses, inquiryStatus, result: req.query.result, csrfToken: csrfToken(req),
            ready, triage, review, emails, triageFields,
            aiConfigured: Boolean(inquiryWorkflow.settings().key && inquiryWorkflow.settings().valid),
            emailConfigured: Boolean(inquiryWorkflow.apiKey() && isEmail(inquiry.email) && inquiry.consent_to_be_contacted),
        });
    });

    // Save the staff owner's assignment, status, and private notes.
    app.post('/admin/inquiries/:id', requireLogin, requireStaff, requireCsrf, async (req, res) => {
        const id = req.params.id;
        if (!validBigintId(id)) return res.sendStatus(404);
        const { status, owner, notes } = req.body || {};
        const internalNotes = formText(notes, 4000);
        if (!inquiryStatuses.includes(status) || typeof owner !== 'string' || owner.length > 50 ||
            typeof notes !== 'string' || internalNotes.length > 4000 || /\p{Cc}/u.test(internalNotes.replace(/[\r\n\t]/g, ''))) {
            return res.status(400).send('Choose a valid status and owner, and keep notes to 4,000 characters.');
        }
        const result = await database.transaction(async trx => {
            const actor = await lockInquiryActor(trx, req.session.userID);
            if (!actor) return 403;
            const inquiry = await trx('inquiries').where({ inquiry_id: id }).forUpdate().first('inquiry_id');
            if (!inquiry) return 404;
            const previous = await trx('crm').where({ inquiry_id: id }).first('assigned_staff_username', 'status', 'internal_notes');
            const previousOwner = previous?.assigned_staff_username;
            const ownerChanged = owner !== (previousOwner || '');
            const assignee = ownerChanged && owner ? await inquiryOwners(trx).where('s.username', owner).first() : null;
            if (ownerChanged && owner && !assignee) return 400;
            await trx('crm').insert({
                inquiry_id: id, status, assigned_staff_username: owner || null, internal_notes: internalNotes || null,
            }).onConflict('inquiry_id').merge(['status', 'assigned_staff_username', 'internal_notes']);

            const change = { action: 'update', table: 'crm', recordKey: id };
            if (ownerChanged) {
                const oldStaff = previousOwner && await trx('staff').where({ username: previousOwner }).first('user_id');
                await writeAuditEvent(trx, actor.username, { ...change, field: 'assigned_staff_username',
                    previous: { assigned: Boolean(previousOwner), staff_id: oldStaff ? String(oldStaff.user_id) : null },
                    current: { assigned: Boolean(assignee), staff_id: assignee ? String(assignee.staff_id) : null },
                });
            }
            await auditStatusChange(trx, actor.username, id, previous?.status, status);
            if ((previous?.internal_notes || '') !== internalNotes) {
                await writeAuditEvent(trx, actor.username, { ...change, field: 'internal_notes',
                    previous: { present: Boolean(previous?.internal_notes) }, current: { present: Boolean(internalNotes) },
                });
            }
            // Cancel unsent notifications for the old owner before queuing one for the new owner.
            if (ownerChanged && await inquiryWorkflow.available(trx)) {
                await trx(emailTable).where({ inquiry_id: id, state: 'queued' }).whereIn('kind', ['assignment', 'reminder'])
                    .where('attempts', 0).update({ state: 'canceled', last_error: 'staff_assignment_changed' });
                if (assignee) await inquiryWorkflow.notifyOwner(trx, id, assignee, 'assignment');
            }
            return 303;
        });
        if (result === 403) return res.sendStatus(403);
        if (result === 404) return res.sendStatus(404);
        if (result === 400) return res.status(400).send('Choose an active staff account as the owner.');
        return res.redirect(303, `/admin/inquiries/${id}?result=saved`);
    });

    // Handle the four follow-up actions submitted from an inquiry detail page.
    app.post('/admin/inquiries/:id/:action', requireLogin, requireStaff, requireCsrf, async (req, res) => {
        const { id, action } = req.params;
        if (!validBigintId(id) || !['assess', 'review', 'send-response', 'record-response'].includes(action)) return res.sendStatus(404);
        if (!await inquiryWorkflow.available()) return res.status(503).send('Inquiry triage tables are unavailable.');
        const result = await database.transaction(async trx => {
            const user = ['record-response', 'send-response'].includes(action)
                ? await lockInquiryActor(trx, req.session.userID) : res.locals.user;
            if (!user) return 403;
            const inquiry = await trx('inquiries').where({ inquiry_id: id }).forUpdate()
                .first('email', 'consent_to_be_contacted');
            if (!inquiry) return 404;
            const actor = user.username;
            if (action === 'assess') {
                // Queue an assessment for the worker or reset a failed assessment for another attempt.
                const config = inquiryWorkflow.settings();
                if (!config.key || !config.valid) return 503;
                await trx(triageTable).insert({ inquiry_id: id }).onConflict('inquiry_id').ignore();
                await trx(triageTable).where({ inquiry_id: id, state: 'failed' }).update({
                    state: 'queued', attempts: 0, last_error: null, run_after: trx.fn.now(),
                });
                return 'assessment-queued';
            }
            if (action === 'record-response') {
                const previous = await trx('crm').where({ inquiry_id: id }).first('status', 'last_contacted');
                const contact = await markContacted(trx, id);
                await writeAuditEvent(trx, actor, {
                    action: 'record_response', table: 'crm', recordKey: id, field: 'last_contacted',
                    previous: { recorded: Boolean(previous?.last_contacted) }, current: { recorded: true },
                });
                await auditStatusChange(trx, actor, id, previous?.status, contact.status);
                return 'response-recorded';
            }
            // Compare the submitted review ID to the newest one before accepting changes or sending a response.
            const review = await latestInquiryReview(trx, id);
            if ((review ? String(review.review_id) : '') !== req.body?.review_id) return 409;
            if (action === 'review') {
                const record = await trx(triageTable).where({ inquiry_id: id, state: 'complete' }).first('suggestion');
                const recommendation = record?.suggestion || null;
                if (String(Boolean(recommendation)) !== req.body?.has_suggestion) return 409;
                const reviewed = reviewValues(req.body, recommendation);
                if (!reviewed) return 400;
                await trx(reviewTable).insert({
                    inquiry_id: id, reviewed_by: actor, compared_to_ai: Boolean(recommendation),
                    decisions: reviewed.decisions, approved_values: reviewed.values,
                });
                return req.body.review_mode === 'approve-all' ? 'recommendations-approved' : 'review-saved';
            }
            if (!inquiryWorkflow.apiKey()) return 503;
            const draft = review?.approved_values?.draft;
            if (!draft || req.body?.confirm !== 'yes' || inquiry.consent_to_be_contacted !== true || !isEmail(inquiry.email)) return 400;
            // Use a hash of the approved draft to recognize repeated requests to queue the same response.
            const fingerprint = createHash('sha256').update(draft).digest('hex');
            const sent = await enqueueEmail(trx, {
                inquiryId: id, eventKey: `response:${id}:${fingerprint}`, kind: 'response', recipient: inquiry.email,
                subject: 'Re: Your inquiry to Solomon Rise & Care Association', body: draft, approver: actor,
                reviewId: review.review_id,
            });
            return sent ? 'email-queued' : 'email-already-queued';
        });
        if (typeof result === 'number') return res.status(result).send({
            400: 'Check the review selections, edited values, and confirmation before submitting.',
            403: 'Access denied.',
            404: 'Inquiry not found.',
            409: 'The inquiry review has changed. Reload it before continuing.',
            503: 'The required service is unavailable. You can still review this inquiry manually.',
        }[result]);
        res.redirect(303, `/admin/inquiries/${id}?result=${result}`);
    });

    return inquiryWorkflow;
}

module.exports = { registerInquiryRoutes };
