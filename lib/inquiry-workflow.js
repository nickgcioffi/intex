// Queue and process inquiry assessments, emails, and overdue reminders.
const { createHmac, randomUUID } = require('node:crypto');
const { config, assess } = require('./inquiry-ai');
const { inquiryStatus, inquiryStatuses } = require('./inquiries');
const { sendEmail, deliveryEvent } = require('./resend');
const { encryptSecret, decryptSecret } = require('../src/account');
const { writeAuditEvent } = require('../src/audit');

const triageTable = 'inquiry_triage';
const reviewTable = 'inquiry_triage_reviews';
const emailTable = 'inquiry_email_outbox';
const localDate = "(CURRENT_TIMESTAMP AT TIME ZONE 'Pacific/Guadalcanal')::date";
const maxAttempts = 3;
const terminalDelivery = ['delivered', 'bounced', 'complained', 'failed', 'suppressed', 'canceled', 'opened', 'clicked'];

// A submission's date is day zero; the following five weekdays are day one through day five.
const overdueSql = `(c.last_contacted IS NULL AND i.submission_date IS NOT NULL
    AND lower(btrim(coalesce(c.status, ''))) NOT IN ('closed', 'contacted', 'in conversation', 'partner/donor')
    AND (SELECT count(*) FROM generate_series(1, 7) AS days(day)
         WHERE extract(isodow FROM i.submission_date::date + days.day) <= 5
           AND i.submission_date::date + days.day <= ${localDate}) >= 5)`;

// Check recipient addresses before queuing a message.
function isEmail(value) {
    return typeof value === 'string' && value.length <= 255 && /^[^\s@\p{Cc}]+@[^\s@\p{Cc}]+\.[^\s@\p{Cc}]+$/u.test(value);
}

// Write a message to the outbox. Its unique event key prevents the same event from being queued twice.
async function enqueueEmail(trx, { eventKey, inquiryId, kind, recipient, subject, body, owner, approver, reviewId, trackingHash }) {
    if (!isEmail(recipient)) return false;
    const inserted = await trx(emailTable).insert({
        email_id: randomUUID(), event_key: eventKey, inquiry_id: inquiryId, kind, recipient,
        subject, body, staff_owner: owner, approved_by: approver, review_id: reviewId,
        ...(trackingHash ? { university_tracking_hash: trackingHash } : {}),
    }).onConflict('event_key').ignore().returning('email_id');
    return inserted.length > 0;
}

// Record contact while holding the inquiry lock, including for inquiries with no CRM record yet.
async function markContacted(trx, inquiryId) {
    const [contact] = await trx('crm').insert({ inquiry_id: inquiryId, status: 'Contacted', last_contacted: trx.fn.now() })
        .onConflict('inquiry_id').merge({
            last_contacted: trx.fn.now(),
            status: trx.raw("CASE WHEN lower(btrim(coalesce(crm.status, ''))) IN ('', 'new', 'pending') THEN 'Contacted' ELSE crm.status END"),
        }).returning('status');
    return contact;
}

// Legacy status columns can contain arbitrary text. Keep only recognized labels in the audit.
function statusMetadata(value) {
    const status = inquiryStatus(value);
    return { status: inquiryStatuses.includes(status) ? status : 'unrecognized' };
}

function auditStatusChange(trx, actor, inquiryId, previous, current, source) {
    if (previous === current) return;
    return writeAuditEvent(trx, actor, {
        action: 'update', table: 'crm', recordKey: inquiryId, field: 'status',
        previous: statusMetadata(previous), current: { ...statusMetadata(current), ...(source && { source }) },
    });
}

// Create a worker with the app's database, configuration, and service clients.
function createInquiryWorkflow({ database, env, emailFetch, openaiFetch, ownerQuery, sessionSecret }) {
    const settings = () => config(env);
    const apiKey = () => env.RESEND_API_KEY?.trim();
    const receiptKey = sessionSecret && createHmac('sha256', sessionSecret).update('university receipt email').digest();
    let migrated = false;
    let universityMigrated = false;
    let running;

    // Check whether the workflow tables have been installed and remember a successful check.
    async function available(db = database) {
        if (!db) return false;
        if (migrated) return true;
        const { rows: [row] } = await db.raw(`SELECT to_regclass(?) IS NOT NULL AND to_regclass(?) IS NOT NULL
            AND to_regclass(?) IS NOT NULL AS ready`, [triageTable, reviewTable, emailTable]);
        migrated = row.ready;
        return migrated;
    }

    // Queue triage and an acknowledgment within the public submission transaction.
    async function enqueueSubmission(trx, inquiryId, email) {
        if (!await available(trx)) return;
        await trx(triageTable).insert({ inquiry_id: inquiryId });
        await enqueueEmail(trx, {
            inquiryId, eventKey: `ack:${inquiryId}`, kind: 'acknowledgment', recipient: email,
            subject: 'We received your inquiry',
            body: 'Thank you for contacting Solomon Rise & Care Association. A member of our team will review your inquiry.',
        });
    }

    function publicLink(path) {
        const base = env.APP_URL || (env.NODE_ENV === 'production' ? 'https://solomonrc.org' : `http://localhost:${env.PORT || 3000}`);
        const link = URL.parse(path, base);
        if (!link || link.username || link.password) return null;
        return link.protocol === 'https:' || (env.NODE_ENV !== 'production' && link.protocol === 'http:') ? link : null;
    }

    async function universityReceiptStatus(trackingHash) {
        if (!trackingHash) return null;
        universityMigrated ||= await database.schema.hasColumn(emailTable, 'university_tracking_hash');
        if (!universityMigrated) return null;
        const job = await database(emailTable).where('university_tracking_hash', trackingHash)
            .first('state', 'provider_event');
        if (!job) return null;
        if (['delivered', 'opened', 'clicked'].includes(job.provider_event)) return 'Delivered by email provider';
        if (['failed', 'canceled'].includes(job.state) ||
            ['bounced', 'failed', 'suppressed', 'canceled', 'complained'].includes(job.provider_event)) return 'Delivery failed';
        if (job.state === 'accepted') return 'Sent to email provider · inbox delivery unconfirmed';
        if (job.state === 'uncertain') return 'Send could not be confirmed';
        return 'Waiting to send';
    }

    // Store the status URL only inside the encrypted email body until sending finishes.
    async function enqueueUniversityReceipt(trx, { email, title, statusPath, trackingHash }) {
        const link = publicLink(statusPath);
        if (!link) return;
        universityMigrated ||= await trx.schema.hasColumn(emailTable, 'university_tracking_hash');
        if (!universityMigrated) return;
        const body = [
            `Thank you for applying for ${title}.`,
            'A staff member will review your application and follow up by email.',
            'Keep this link private. Use it to check your status or submit milestone reports if approved.',
            link.href,
        ].join('\n\n');
        await enqueueEmail(trx, {
            eventKey: `university-receipt:${trackingHash}`, kind: 'university_receipt', recipient: email,
            subject: 'We received your university project application', trackingHash,
            body: encryptSecret(body, receiptKey, trackingHash),
        });
    }

    // Build an inbox link and queue an assignment or overdue reminder email.
    async function notifyOwner(trx, inquiryId, owner, kind) {
        const link = publicLink(`/admin/inquiries/${inquiryId}`);
        if (!link) return;
        await enqueueEmail(trx, {
            inquiryId, kind, owner: owner.username, recipient: owner.email,
            eventKey: kind === 'reminder' ? `overdue:${inquiryId}:${owner.username}` : `assignment:${inquiryId}:${randomUUID()}`,
            subject: kind === 'reminder' ? 'An inquiry is awaiting a response' : 'An inquiry was assigned to you',
            body: `Open the staff inbox to review the inquiry: ${link.href}`,
        });
    }

    // Lock one due job and give it a temporary lease so another worker can skip it.
    async function claim(table, id, minimumLeaseSeconds, finalizeExpired) {
        return database.transaction(async trx => {
            const job = await trx(table).whereIn('state', ['queued', 'processing'])
                .where('run_after', '<=', trx.fn.now()).orderBy('run_after').orderBy(id).forUpdate().skipLocked().first();
            if (!job) return null;
            const row = trx(table).where(id, job[id]);
            const outsideDeliveryWindow = table === emailTable && job.first_attempt_at &&
                Date.now() - new Date(job.first_attempt_at).getTime() >= 23 * 3600000;
            if (job.attempts >= maxAttempts || outsideDeliveryWindow) {
                await row.update({ ...finalizeExpired, ...(job.university_tracking_hash ? { body: '' } : {}) });
                return null;
            }
            const [claimed] = await row.update({
                state: 'processing', lease_id: randomUUID(), attempts: job.attempts + 1,
                run_after: trx.raw("now() + ? * interval '1 second'", [minimumLeaseSeconds]),
                ...(table === emailTable ? {
                    first_attempt_at: job.first_attempt_at || trx.fn.now(),
                    uncertain_attempt: job.uncertain_attempt || job.state === 'processing',
                } : {}),
            }).returning('*');
            return claimed;
        });
    }

    // Run one assessment and store its output or schedule a retry if the failure is temporary.
    async function processTriage() {
        const current = settings();
        if (!current.key || !current.valid) return;
        const job = await claim(triageTable, 'inquiry_id', 60,
            { state: 'failed', last_error: 'interrupted', lease_id: null });
        if (!job) return;
        const inquiry = await database('inquiries').where({ inquiry_id: job.inquiry_id }).first('organization', 'message');
        const result = await assess(inquiry, current, openaiFetch);
        const retry = result.retryable && job.attempts < maxAttempts;
        await database(triageTable).where({ inquiry_id: job.inquiry_id, lease_id: job.lease_id }).update({
            state: result.output ? 'complete' : retry ? 'queued' : 'failed',
            suggestion: result.output || null, lease_id: null, last_error: result.error || null,
            attempt_log: database.raw('attempt_log || ?::jsonb', [JSON.stringify([{
                ...result.metadata, error: result.error || null, recorded_at: new Date().toISOString(),
            }])]),
            completed_at: result.output ? database.fn.now() : null,
            run_after: database.raw("now() + ? * interval '1 second'", [15 * job.attempts]),
        });
    }

    // Recheck staff ownership when needed, then send a queued email and store the provider's response.
    async function processEmail(key) {
        const job = await claim(emailTable, 'email_id', 60,
            { state: 'uncertain', last_error: 'delivery_unconfirmed', lease_id: null });
        if (!job) return;
        const scope = db => db(emailTable).where({ email_id: job.email_id, lease_id: job.lease_id });
        if (job.kind === 'response' && !job.approved_by) {
            await scope(database).update({ state: 'failed', lease_id: null, last_error: 'missing_response_approval' });
            return;
        }
        if (job.staff_owner) {
            const active = await ownerQuery().where({ 's.username': job.staff_owner }).first();
            const current = await database('crm').where({ inquiry_id: job.inquiry_id,
                assigned_staff_username: job.staff_owner }).first('status');
            const stillOverdue = job.kind !== 'reminder' || await overdueInquiries(database).where('i.inquiry_id', job.inquiry_id).first('i.inquiry_id');
            if (!active || active.email !== job.recipient || !current || !stillOverdue) {
                await scope(database).update({ state: 'canceled', lease_id: null, last_error: 'staff_assignment_changed' });
                return;
            }
        }
        let text = job.body;
        if (job.university_tracking_hash) {
            try {
                text = decryptSecret(text, receiptKey, job.university_tracking_hash);
            } catch {
                await scope(database).update({ state: 'failed', body: '', lease_id: null, last_error: 'receipt_decryption_failed' });
                return;
            }
        }
        const result = await sendEmail(emailFetch, key,
            { email: job.recipient, subject: job.subject, text, idempotencyKey: job.email_id });
        await database.transaction(async trx => {
            if (result.id) {
                // Follow the same inquiry-before-outbox lock order as staff requests.
                if (job.kind === 'response') {
                    await trx('inquiries').where({ inquiry_id: job.inquiry_id }).forNoKeyUpdate().first('inquiry_id');
                }
                const updated = await scope(trx).update({
                    state: 'accepted', provider_id: result.id, provider_event: 'accepted', accepted_at: trx.fn.now(),
                    check_after: trx.raw("now() + interval '5 minutes'"), lease_id: null, last_error: null,
                    ...(job.university_tracking_hash ? { body: '' } : {}),
                });
                if (updated && job.kind === 'response') {
                    const previous = await trx('crm').where({ inquiry_id: job.inquiry_id }).first('status');
                    const contact = await markContacted(trx, job.inquiry_id);
                    await auditStatusChange(trx, job.approved_by, job.inquiry_id, previous?.status, contact.status, 'approved_response');
                }
            } else {
                const retry = result.retryable && job.attempts < maxAttempts;
                await scope(trx).update({
                    state: retry ? 'queued' : job.uncertain_attempt || result.uncertain ? 'uncertain' : 'failed', lease_id: null,
                    uncertain_attempt: job.uncertain_attempt || result.uncertain,
                    ...(job.university_tracking_hash && !retry ? { body: '' } : {}),
                    last_error: result.error, run_after: trx.raw("now() + ? * interval '1 minute'", [job.attempts]),
                });
            }
        });
    }

    // Poll the provider for a later delivery event after a message was accepted.
    async function checkDelivery(key) {
        const job = await database.transaction(async trx => {
            const due = await trx(emailTable).where({ state: 'accepted' }).where('check_after', '<=', trx.fn.now())
                .orderBy('check_after').forUpdate().skipLocked().first();
            if (!due) return null;
            await trx(emailTable).where({ email_id: due.email_id }).update({
                check_after: trx.raw("now() + interval '1 hour'"),
            });
            return due;
        });
        if (!job) return;
        const event = await deliveryEvent(emailFetch, key, job.provider_id);
        const expired = Date.now() - new Date(job.accepted_at).getTime() >= 7 * 86400000;
        if (event || expired) await database(emailTable).where({ email_id: job.email_id }).update({
            provider_event: event || job.provider_event,
            ...(terminalDelivery.includes(event) || expired ? { check_after: null } : {}),
        });
    }

    // Reuse the same overdue rule for inbox indicators and reminders.
    function overdueInquiries(db) {
        return db('inquiries as i').leftJoin('crm as c', 'i.inquiry_id', 'c.inquiry_id').whereRaw(overdueSql);
    }

    // Queue reminders for overdue inquiries with an eligible owner.
    async function queueReminders() {
        await database.transaction(async trx => {
            const owners = ownerQuery(trx).clearOrder().as('owner');
            const due = await overdueInquiries(trx).join(owners, 'owner.username', 'c.assigned_staff_username')
                .whereNotExists(trx(emailTable).whereRaw("event_key = 'overdue:' || i.inquiry_id || ':' || owner.username"))
                .whereNotNull('owner.email').whereRaw("owner.email ~ '^[^ @]+@[^ @]+[.][^ @]+$'")
                .orderBy('i.submission_date').limit(10).select('i.inquiry_id', 'owner.username', 'owner.email');
            for (const inquiry of due) await notifyOwner(trx, inquiry.inquiry_id, inquiry, 'reminder');
        });
    }

    // Run one round of background work when the workflow tables are ready.
    async function run() {
        const key = apiKey();
        if ((!key && !settings().key) || !await available()) return;
        const jobs = [processTriage()];
        if (key) jobs.push(processEmail(key), checkDelivery(key), queueReminders());
        const outcomes = await Promise.allSettled(jobs);
        for (const outcome of outcomes) {
            if (outcome.status === 'rejected') console.error('Inquiry worker:', outcome.reason?.name, outcome.reason?.code);
        }
    }

    // Share an in-progress run so the next timer tick does not start a second run.
    function runOnce() {
        running ||= run().catch(error => console.error('Inquiry worker:', error.name, error.code))
            .finally(() => { running = null; });
        return running;
    }

    return { available, settings, apiKey, enqueueSubmission, notifyOwner, enqueueUniversityReceipt, universityReceiptStatus, runOnce };
}

module.exports = { createInquiryWorkflow, enqueueEmail, markContacted, auditStatusChange, isEmail, localDate, overdueSql,
    triageTable, reviewTable, emailTable };
