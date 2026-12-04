const { lockActiveAdmin } = require('../database');
const { validStaffId, staffFormValues, validStaffDetails, accountLinkEmailSettings, queueAccountLinkEmail } = require('../account');
const { writeAuditEvent } = require('../audit');
const { csrfToken, requireCsrf, requireAdmin } = require('../middleware/auth');

// Register administrator-only screens and actions for staff profiles and login accounts.
function registerStaffRoutes(app, { database, env, emailFetch, requireLogin }) {
    // Get the roles an administrator can assign through the staff account forms.
    function staffAccountRoles() {
        return database('roles').orderBy('role_name').select('role_id', 'role_name');
    }

    // Load the login account fields needed for the edit and confirmation screens.
    function staffAccount(id) {
        return database('users').where({ user_id: id })
            .first('user_id', 'username', 'first_name', 'last_name', 'email', 'role_id', 'is_active');
    }

    // Check the acting administrator and lock the target account before changing it.
    async function lockStaffAccount(trx, adminID, targetID) {
        // Lock both accounts in ID order so two administrators cannot remove each other's access at once.
        const accounts = await trx('users').join('roles', 'roles.role_id', 'users.role_id')
            .whereIn('users.user_id', [adminID, targetID]).orderBy('users.user_id').forUpdate('users')
            .select('users.user_id', 'users.username', 'users.role_id', 'users.is_active', 'users.can_edit_content', 'roles.role_name');
        const admin = accounts.find(account => account.user_id === adminID);
        if (!admin?.is_active || admin.role_name.toLowerCase() !== 'admin') return { status: 403 };
        const target = accounts.find(account => account.user_id === targetID);
        return target ? { admin, target } : { status: 404 };
    }

    // Load the staff list and prepare the selected role filter for the view.
    async function renderStaffList(req, res, role, result, status = 200) {
        const accounts = database('users').join('roles', 'roles.role_id', 'users.role_id')
            .leftJoin('user_mfa', 'user_mfa.user_id', 'users.user_id')
            .orderBy(['users.last_name', 'users.first_name', 'users.user_id'])
            .select('users.user_id', 'users.first_name', 'users.last_name', 'users.email', 'users.is_active', 'roles.role_name',
                'users.password_reset_requested_at', database.raw('users.password_hash IS NULL AS setup_pending'),
                database.raw('user_mfa.encrypted_secret IS NOT NULL AS mfa_enabled'));
        if (role) accounts.where('users.role_id', role);
        res.status(status).render('admin/staff-list', { accounts: await accounts, roles: await staffAccountRoles(),
            role, result, csrfToken: csrfToken(req) });
    }

    // Open the staff list and display any result from the previous action.
    app.get('/staff', requireLogin, requireAdmin, (req, res) => {
        const role = req.query.role ?? '';
        if (role !== '' && !validStaffId(role)) return res.sendStatus(400);
        return renderStaffList(req, res, role, req.query.result);
    });

    // Send a password reset link to the active staff account selected by the administrator.
    app.post('/staff/:id/send-password-reset', requireLogin, requireAdmin, requireCsrf, async (req, res) => {
        if (!validStaffId(req.params.id)) return res.sendStatus(404);
        const role = validStaffId(req.body.role) ? req.body.role : '';
        let status;
        try {
            status = await database.transaction(async trx => {
                const { target, status } = await lockStaffAccount(trx, req.session.userID, Number(req.params.id));
                if (status) return status;
                const account = await trx('users').where({ user_id: target.user_id, is_active: true })
                    .whereNotNull('password_hash').whereNotNull('password_reset_requested_at').first('user_id', 'email');
                if (!account) return 409;
                const settings = accountLinkEmailSettings(env, 'reset');
                if (!settings) return 503;
                await queueAccountLinkEmail(trx, emailFetch, settings, account);

                // The locked row prevents a second admin from sending the same pending request.
                await trx('users').where({ user_id: account.user_id }).update({ password_reset_requested_at: null });
                return 200;
            });
        } catch (error) {
            if (error.code !== 'ACCOUNT_LINK_EMAIL_FAILED') throw error;
            status = 502;
        }
        if (status === 403 || status === 404) return res.sendStatus(status);
        if (status === 409) return renderStaffList(req, res, role, 'reset-request-unavailable', status);
        if (status !== 200) return renderStaffList(req, res, role, 'reset-email-failed', status);

        const query = new URLSearchParams({ result: 'reset-email-sent' });
        if (role) query.set('role', role);
        res.redirect(303, `/staff?${query}`);
    });

    // Load role choices and redisplay submitted values when the creation form has an error.
    async function renderStaffAccounts(req, res, status = 200, error = null, form = {}) {
        const roles = await staffAccountRoles();
        res.status(status).render('admin/staff-accounts', {
            roles, error, form, result: req.query.result, csrfToken: csrfToken(req),
        });
    }

    // Create the staff profile used by records that refer to a staff username.
    function insertStaffProfile(trx, { username, first_name, last_name, email }) {
        return trx('staff').insert({ username, first_name, last_name, email, is_active: true,
            created_at: trx.fn.now(), updated_at: trx.fn.now() });
    }

    // Show the staff creation forms.
    app.get('/staff/create', requireLogin, requireAdmin, (req, res) => renderStaffAccounts(req, res));
    // Send the older staff accounts URL to the current staff list.
    app.get('/admin/staff-accounts', requireLogin, requireAdmin, (_req, res) => res.redirect('/staff'));

    // Validate the new login and create or link its staff profile in the same transaction.
    app.post('/staff/create', requireLogin, requireAdmin, requireCsrf, async (req, res) => {
        const form = staffFormValues(req.body, ['username', 'first_name', 'last_name', 'email', 'role_id']);
        form.username = form.username.toLowerCase();
        const { username, first_name, last_name, email, role_id } = form;

        if (!/^[a-z0-9][a-z0-9._-]{0,49}$/.test(username) || !validStaffDetails(form)) {
            return renderStaffAccounts(req, res, 400, 'Enter a valid name, username, email, and role.', form);
        }
        const settings = accountLinkEmailSettings(env, 'setup');
        if (!settings) {
            return renderStaffAccounts(req, res, 503, 'Setup email is unavailable. Check the application URL and Resend configuration.', form);
        }

        try {
            const status = await database.transaction(async (trx) => {
                const admin = await lockActiveAdmin(trx, req.session.userID);
                if (!admin) return 403;
                const role = await trx('roles').where({ role_id }).forShare().first('role_id');
                if (!role) return 400;
                const duplicate = await trx('users').whereRaw('lower(username) = ?', [username])
                    .orWhereRaw('lower(email) = ?', [email]).first('user_id');
                if (duplicate) return 409;

                const profile = { username, first_name, last_name, email };
                const [account] = await trx('users').insert({ ...profile, role_id: role.role_id, password_hash: null })
                    .returning(['user_id', 'username', 'email', 'is_active']);
                await insertStaffProfile(trx, profile);
                await writeAuditEvent(trx, admin.username, { action: 'create', table: 'users', recordKey: account.user_id,
                    field: 'account', current: { role_id: role.role_id, is_active: account.is_active } });
                await queueAccountLinkEmail(trx, emailFetch, settings, account);
                return 303;
            });
            if (status === 403) return res.sendStatus(403);
            if (status === 400) return renderStaffAccounts(req, res, 400, 'Choose an available role.', form);
            if (status === 409) return renderStaffAccounts(req, res, 409, 'That username or email is already in use.', form);
        } catch (error) {
            if (error.code === 'ACCOUNT_LINK_EMAIL_FAILED') {
                return renderStaffAccounts(req, res, 502, 'Could not confirm that Resend accepted the email. The account was not created. Check Resend and retry.', form);
            }
            if (error.code !== '23505' || error.table === 'audit_history') throw error;
            return renderStaffAccounts(req, res, 409, 'That username or email is already in use.', form);
        }
        res.redirect(303, '/staff/create?result=created');
    });

    // A successful resend replaces any pending invitation while the target account is locked.
    app.post('/staff/:id/reissue-invitation', requireLogin, requireAdmin, requireCsrf, async (req, res) => {
        if (!validStaffId(req.params.id)) return res.sendStatus(404);
        const role = validStaffId(req.body.role) ? req.body.role : '';
        let status;
        try {
            status = await database.transaction(async trx => {
                const { admin, target, status } = await lockStaffAccount(trx, req.session.userID, Number(req.params.id));
                if (status) return status;
                const account = await trx('users').where({ user_id: target.user_id, is_active: true })
                    .whereNull('password_hash').first('user_id', 'username', 'email');
                if (!account) return 409;
                const settings = accountLinkEmailSettings(env, 'setup');
                if (!settings) return 503;
                await writeAuditEvent(trx, admin.username, { action: 'reissue_invitation', table: 'users',
                    recordKey: account.user_id, field: 'account_setup' });
                await queueAccountLinkEmail(trx, emailFetch, settings, account);
                return 200;
            });
        } catch (error) {
            if (error.code !== 'ACCOUNT_LINK_EMAIL_FAILED') throw error;
            status = 502;
        }
        if (status === 403 || status === 404) return res.sendStatus(status);
        if (status === 409) return renderStaffList(req, res, role, 'invitation-unavailable', status);
        if (status !== 200) return renderStaffList(req, res, role, 'invitation-email-failed', status);
        const query = new URLSearchParams({ result: 'invitation-sent' });
        if (role) query.set('role', role);
        res.redirect(303, `/staff?${query}`);
    });

    // Create a staff profile for someone who does not need app login access.
    app.post('/staff/create/profile', requireLogin, requireAdmin, requireCsrf, async (req, res) => {
        const existing_username = typeof req.body.existing_username === 'string' ? req.body.existing_username.trim() : '';
        const form = { existing_username };
        if (!existing_username || existing_username.length > 50 || /\p{Cc}/u.test(existing_username)) {
            return renderStaffAccounts(req, res, 400, 'Enter the existing login’s username.', form);
        }

        try {
            const status = await database.transaction(async trx => {
                const admin = await lockActiveAdmin(trx, req.session.userID);
                if (!admin) return 403;
                const account = await trx('users').where({ username: existing_username, is_active: true })
                    .forShare().first('user_id', 'username', 'first_name', 'last_name', 'email');
                if (!account) return 404;
                await insertStaffProfile(trx, account);
                await writeAuditEvent(trx, admin.username, {
                    action: 'link', table: 'users', recordKey: account.user_id, field: 'staff_profile',
                    current: { linked: true },
                });
                return 303;
            });
            if (status === 403) return res.sendStatus(403);
            if (status === 404) return renderStaffAccounts(req, res, 404, 'No active login matched that username.', form);
        } catch (error) {
            if (error.code !== '23505' || error.table === 'audit_history') throw error;
            return renderStaffAccounts(req, res, 409, 'This login already has a staff profile.', form);
        }
        res.redirect(303, '/staff/create?result=profile-added');
    });

    // Load the role choices needed to edit an existing account.
    async function renderStaffEdit(req, res, account, form, status = 200, error = null) {
        res.status(status).render('admin/staff-edit', { account, form, error, roles: await staffAccountRoles(),
            csrfToken: csrfToken(req) });
    }

    // Look up the selected account and show its editable details.
    app.get('/staff/:id/edit', requireLogin, requireAdmin, async (req, res) => {
        const account = validStaffId(req.params.id) && await staffAccount(req.params.id);
        if (!account) return res.sendStatus(404);
        return renderStaffEdit(req, res, account, { ...account, is_active: String(account.is_active) });
    });

    // Validate the submitted edits and update account and profile details together.
    app.post('/staff/:id/edit', requireLogin, requireAdmin, requireCsrf, async (req, res) => {
        const account = validStaffId(req.params.id) && await staffAccount(req.params.id);
        if (!account) return res.sendStatus(404);
        const form = staffFormValues(req.body, ['first_name', 'last_name', 'email', 'role_id', 'is_active']);
        if (!validStaffDetails(form) || !['true', 'false'].includes(form.is_active)) {
            return renderStaffEdit(req, res, account, form, 400, 'Enter a valid name, email, role, and account status.');
        }
        const { first_name, last_name, email } = form;
        const role_id = Number(form.role_id);
        const is_active = form.is_active === 'true';
        try {
            const status = await database.transaction(async trx => {
                const { admin, target, status } = await lockStaffAccount(trx, req.session.userID, account.user_id);
                if (status) return status;
                const roleChanged = target.role_id !== role_id;
                if (target.user_id === req.session.userID && (roleChanged || !is_active)) return 403;
                if (!await trx('roles').where({ role_id }).forShare().first('role_id')) return 400;
                const duplicate = await trx('users').whereNot('user_id', target.user_id)
                    .whereRaw('lower(email) = ?', [email]).first('user_id');
                if (duplicate) return 409;

                const details = { first_name, last_name, email, updated_at: trx.fn.now() };
                const permissions = roleChanged ? { can_edit_content: false } : {};
                await trx('users').where({ user_id: target.user_id }).update({ ...details, role_id, is_active, ...permissions });
                if (target.username) await trx('staff').where({ username: target.username }).update(details);

                const record = { table: 'users', recordKey: target.user_id };
                if (roleChanged) {
                    await writeAuditEvent(trx, admin.username, { ...record, action: 'update', field: 'role_id',
                        previous: { role_id: target.role_id }, current: { role_id } });
                    if (target.can_edit_content) {
                        await writeAuditEvent(trx, admin.username, { ...record, action: 'revoke', field: 'can_edit_content',
                            previous: { allowed: true }, current: { allowed: false, reason: 'role_change' } });
                    }
                }
                if (target.is_active !== is_active) {
                    await writeAuditEvent(trx, admin.username, { ...record, action: is_active ? 'activate' : 'deactivate',
                        field: 'is_active', previous: { is_active: target.is_active }, current: { is_active } });
                }
                return 303;
            });
            if (status === 400) return renderStaffEdit(req, res, account, form, 400, 'Choose an available role.');
            if (status === 409) return renderStaffEdit(req, res, account, form, 409, 'That email is already in use.');
            if (status !== 303) return res.sendStatus(status);
        } catch (error) {
            if (error.code !== '23505' || error.table === 'audit_history') throw error;
            return renderStaffEdit(req, res, account, form, 409, 'That email is already in use.');
        }
        res.redirect(303, '/staff?result=updated');
    });

    // Show a confirmation screen for deleting a login or resetting MFA.
    app.get('/staff/:id/:action', requireLogin, requireAdmin, async (req, res) => {
        const { id, action } = req.params;
        if (!['reset-mfa', 'delete'].includes(action) || !validStaffId(id)) return res.sendStatus(404);
        const account = await staffAccount(id);
        if (!account) return res.sendStatus(404);
        if (action === 'delete' && account.user_id === req.session.userID) return res.sendStatus(403);
        res.render('admin/staff-confirm', { account, action, error: null, csrfToken: csrfToken(req) });
    });

    // Apply the confirmed action after rechecking the administrator and target account.
    app.post('/staff/:id/:action', requireLogin, requireAdmin, requireCsrf, async (req, res, next) => {
        const { id, action } = req.params;
        if (!['reset-mfa', 'delete'].includes(action) || !validStaffId(id)) return res.sendStatus(404);
        try {
            const status = await database.transaction(async trx => {
                const { admin, target, status } = await lockStaffAccount(trx, req.session.userID, Number(id));
                if (status) return status;
                if (action === 'reset-mfa') {
                    const [enrollment] = await trx('user_mfa').where({ user_id: target.user_id })
                        .del(trx.raw('encrypted_secret IS NOT NULL AS enrolled'));
                    await writeAuditEvent(trx, admin.username, {
                        action: 'reset', table: 'user_mfa', recordKey: target.user_id, field: 'enrollment',
                        previous: { enrollment_present: enrollment?.enrolled ?? false }, current: { enrollment_present: false },
                    });
                } else {
                    if (target.user_id === req.session.userID) return 403;
                    await trx('users').where({ user_id: target.user_id }).del();
                    if (target.username) await trx('staff').where({ username: target.username })
                        .update({ is_active: false, updated_at: trx.fn.now() });
                    await writeAuditEvent(trx, admin.username, {
                        action: 'delete', table: 'users', recordKey: target.user_id, field: 'account',
                        previous: { role_id: target.role_id, is_active: target.is_active },
                    });
                }
                return 303;
            });
            if (status !== 303) return res.sendStatus(status);
        } catch (error) {
            if (action !== 'delete' || error.code !== '23503' || error.table === 'audit_history') throw error;
            const account = await staffAccount(id);
            if (!account) return res.sendStatus(404);
            return res.status(409).render('admin/staff-confirm', { account, action, csrfToken: csrfToken(req),
                error: 'This account has linked records. Deactivate it from Edit to keep its history.' });
        }
        if (action === 'reset-mfa' && Number(id) === req.session.userID) {
            return req.session.destroy(error => error ? next(error) : res.redirect(303, '/login'));
        }
        res.redirect(303, action === 'reset-mfa' ? '/staff?result=mfa-reset' : '/staff?result=deleted');
    });
}

module.exports = { registerStaffRoutes };
