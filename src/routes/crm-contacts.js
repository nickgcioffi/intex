const { csrfToken, requireCsrf, requireStaff } = require('../middleware/auth');
const { writeAuditEvent } = require('../audit');
const { formText, validBigintId } = require('../../lib/inquiries');
const { isEmail } = require('../../lib/inquiry-workflow');

const partnerDirectory = '/admin/inquiries/partners';
const partnerName = partner => partner.organization
    || [partner.partner_first, partner.partner_last].filter(Boolean).join(' ') || 'Partner ' + partner.partner_id;
const validField = (value, limit) => value.length <= limit && !/\p{Cc}/u.test(value);

// Return the inquiry submissions and partner links attached to one canonical contact.
async function inquiryContactDetails(database, id) {
    if (id == null) return null;
    const [contact, submissions, partners] = await Promise.all([
        database('crm_contacts').where('contact_id', id).first('contact_name', 'email', 'phone'),
        database('inquiries').where('crm_contact_id', id).orderBy('inquiry_id', 'desc').limit(10)
            .select('inquiry_id', 'inquiry_type', database.raw('submission_date::text as received_date')),
        database('crm_partner_contacts as link').join('partners as partner', 'partner.partner_id', 'link.partner_id')
            .where('link.contact_id', id).orderBy('partner.organization').orderBy('partner.partner_id')
            .select('partner.partner_id', 'partner.organization', 'partner.partner_first', 'partner.partner_last'),
    ]);
    return contact && { ...contact, submissions, partners: partners.map(partner => ({ ...partner, name: partnerName(partner) })) };
}

// Put partner contacts behind the same sign-in and staff checks as the inquiry inbox.
function registerCrmContacts(app, database, requireLogin, lockInquiryActor) {
    const permissions = [requireLogin, requireStaff];

    // Search by organization or a legacy partner's name, with a bounded page size.
    app.get(partnerDirectory, ...permissions, async (req, res) => {
        const search = formText(req.query.search, 100);
        const page = Number(req.query.page ?? 1);
        if (!validField(search, 100) || !Number.isInteger(page) || page < 1 || page > 100000) return res.sendStatus(400);
        try {
            const query = database('partners').select('partner_id', 'organization', 'partner_first', 'partner_last')
                .orderBy('organization').orderBy('partner_id').offset((page - 1) * 25).limit(26);
            if (search) query.whereRaw("strpos(lower(concat_ws(' ', organization, partner_first, partner_last)), lower(?)) > 0", [search]);
            const partners = await query;
            res.set('Cache-Control', 'no-store').render('admin/crm-partners', {
                partners: partners.slice(0, 25).map(partner => ({ ...partner, name: partnerName(partner) })),
                search, page, hasMore: partners.length > 25, csrfToken: csrfToken(req), partnerDirectory,
            });
        } catch (error) {
            if (error.code === '42P01') return res.status(503).send('Partner contacts need the CRM database migration.');
            throw error;
        }
    });

    // Open an existing organization of the same name instead of creating a duplicate on retry.
    app.post(partnerDirectory, ...permissions, requireCsrf, async (req, res) => {
        const name = formText(req.body.organization, 100);
        if (!name || !validField(name, 100)) return res.status(400).send('Enter an organization name up to 100 characters.');
        const id = await database.transaction(async trx => {
            const actor = await lockInquiryActor(trx, req.session.userID);
            if (!actor) return null;
            await trx.raw("select pg_advisory_xact_lock(hashtext('crm_partner'), hashtext(lower(?)))", [name]);
            const existing = await trx('partners').whereRaw('lower(btrim(organization)) = lower(?)', [name])
                .orderBy('partner_id').first('partner_id');
            if (existing) return existing.partner_id;
            const [partner] = await trx('partners').insert({ organization: name }).returning('partner_id');
            await writeAuditEvent(trx, actor.username, { action: 'create', table: 'partners', recordKey: partner.partner_id, field: 'organization' });
            return partner.partner_id;
        });
        if (id === null) return res.sendStatus(403);
        res.redirect(303, partnerDirectory + '/' + id);
    });

    // Load a partner's linked contacts without changing the source inquiry records.
    app.get(partnerDirectory + '/:id', ...permissions, async (req, res) => {
        const id = req.params.id;
        if (!validBigintId(id)) return res.sendStatus(404);
        const partner = await database('partners').where({ partner_id: id }).first('partner_id', 'organization', 'partner_first', 'partner_last');
        if (!partner) return res.sendStatus(404);
        const contacts = await database('crm_partner_contacts as link').join('crm_contacts as contact', 'contact.contact_id', 'link.contact_id')
            .where('link.partner_id', id).orderBy('contact.contact_name').orderBy('contact.email')
            .select('contact.contact_name', 'contact.email', 'contact.phone', 'link.contact_role');
        res.set('Cache-Control', 'no-store').render('admin/crm-partner-contacts', {
            partner, name: partnerName(partner), contacts, result: req.query.result, csrfToken: csrfToken(req), partnerDirectory,
        });
    });

    // Reuse an existing email identity and add the relationship just once.
    app.post(partnerDirectory + '/:id/contacts', ...permissions, requireCsrf, async (req, res) => {
        const partner_id = req.params.id;
        if (!validBigintId(partner_id)) return res.sendStatus(404);
        const email = formText(req.body.email, 255).toLowerCase();
        const contact_name = formText(req.body.name, 100);
        const phone = formText(req.body.phone, 50);
        const contact_role = formText(req.body.role, 100);
        if (!isEmail(email) || !validField(email, 255) || !validField(contact_name, 100)
            || !validField(phone, 50) || !validField(contact_role, 100)) return res.status(400).send('Enter a valid name, email, phone number and role.');
        const result = await database.transaction(async trx => {
            const actor = await lockInquiryActor(trx, req.session.userID);
            if (!actor) return 403;
            const partner = await trx('partners').where({ partner_id }).forShare().first('partner_id');
            if (!partner) return 404;
            // Existing contacts can be linked by email alone. A new contact needs a name.
            if (contact_name) {
                await trx('crm_contacts').insert({ email, contact_name, phone: phone || null }).onConflict('email').ignore();
            }
            const contact = await trx('crm_contacts').where({ email }).first('contact_id');
            if (!contact) return 400;
            const { contact_id } = contact;
            const linked = await trx('crm_partner_contacts').insert({ partner_id, contact_id, contact_role: contact_role || null })
                .onConflict(['partner_id', 'contact_id']).ignore().returning('contact_id');
            if (linked.length) await writeAuditEvent(trx, actor.username, {
                action: 'link', table: 'crm_partner_contacts', recordKey: partner_id, field: 'contact_id',
                current: { contact_id: String(contact_id) },
            });
            return linked.length ? 'added' : 'already-linked';
        });
        if (result === 400) return res.status(400).send('Enter a name when adding a new contact.');
        if (typeof result === 'number') return res.sendStatus(result);
        res.redirect(303, partnerDirectory + '/' + partner_id + '?result=' + result);
    });
}

module.exports = { registerCrmContacts, inquiryContactDetails };
