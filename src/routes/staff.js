const bcrypt = require('bcrypt');
const { randomBytes } = require('node:crypto');
const { lockActiveAdmin } = require('../database');
const { validStaffId, staffFormValues, validStaffDetails, sendAccountEmail } = require('../account');
const { csrfToken, requireCsrf, requireAdmin } = require('../middleware/auth');

// Register administrator-only screens and actions for staff profiles and login accounts.
function registerStaffRoutes(app, { database, env, emailFetch, requireLogin, queuePasswordResetEmail }) {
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
            .select('users.user_id', 'users.username', 'users.role_id', 'users.is_active', 'roles.role_name');
        const admin = accounts.find(account => account.user_id === adminID);
        if (!admin?.is_active || admin.role_name.toLowerCase() !== 'admin') return { status: 403 };
        const target = accounts.find(account => account.user_id === targetID);
        return target ? { target } : { status: 404 };
    }

    // Load the staff list and prepare the selected role filter for the view.
    async function renderStaffList(req, res, role, result, status = 200) {
        const accounts = database('users').join('roles', 'roles.role_id', 'users.role_id')
            .leftJoin('user_mfa', 'user_mfa.user_id', 'users.user_id')
            .orderBy(['users.last_name', 'users.first_name', 'users.user_id'])
            .select('users.user_id', 'users.first_name', 'users.last_name', 'users.email', 'users.is_active', 'roles.role_name',
                'users.password_reset_requested_at', database.raw('user_mfa.encrypted_secret IS NOT NULL AS mfa_enabled'));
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
        const status = await database.transaction(async trx => {
            const { target, status } = await lockStaffAccount(trx, req.session.userID, Number(req.params.id));
            if (status) return status;
            const account = await trx('users').where({ user_id: target.user_id, is_active: true })
                .whereNotNull('password_reset_requested_at').first('user_id', 'email', 'password_hash');
            if (!account) return 409;
            const emailStatus = await queuePasswordResetEmail(account);
            if (emailStatus !== 200) return emailStatus;

            // The locked row prevents a second admin from sending the same pending request.
            await trx('users').where({ user_id: account.user_id }).update({ password_reset_requested_at: null });
            return 200;
        });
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
        if (!env.RESEND_API_KEY?.trim()) {
            return renderStaffAccounts(req, res, 503, 'Account email is unavailable. Configure Resend before creating an account.', form);
        }

        try {
            const status = await database.transaction(async (trx) => {
                if (!await lockActiveAdmin(trx, req.session.userID)) return 403;
                const role = await trx('roles').where({ role_id }).forShare().first('role_id');
                if (!role) return 400;
                const duplicate = await trx('users').whereRaw('lower(username) = ?', [username])
                    .orWhereRaw('lower(email) = ?', [email]).first('user_id');
                if (duplicate) return 409;

                const profile = { username, first_name, last_name, email };
                const password = randomBytes(24).toString('base64url');
                const password_hash = await bcrypt.hash(password, 12);
                await trx('users').insert({ ...profile, role_id: role.role_id, password_hash });
                await insertStaffProfile(trx, profile);

                // Roll back both inserts unless Resend confirms it accepted the email.
                if (!await sendAccountEmail(emailFetch, env.RESEND_API_KEY.trim(), {
                    email,
                    subject: 'Your INTEX account',
                    text: `Your INTEX account is ready.\n\nUsername: ${username}\nPassword: ${password}\n\nYou’ll set up MFA when you first sign in.`,
                })) {
                    throw Object.assign(new Error('Account email was not confirmed'), { code: 'STAFF_EMAIL_FAILED' });
                }
                return 303;
            });
            if (status === 403) return res.sendStatus(403);
            if (status === 400) return renderStaffAccounts(req, res, 400, 'Choose an available role.', form);
            if (status === 409) return renderStaffAccounts(req, res, 409, 'That username or email is already in use.', form);
        } catch (error) {
            if (error.code === 'STAFF_EMAIL_FAILED') {
                return renderStaffAccounts(req, res, 502, 'Could not confirm that Resend accepted the email. The account was not created. Check Resend and retry.', form);
            }
            if (error.code !== '23505') throw error;
            return renderStaffAccounts(req, res, 409, 'That username or email is already in use.', form);
        }
        res.redirect(303, '/staff/create?result=created');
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
                if (!await lockActiveAdmin(trx, req.session.userID)) return 403;
                const account = await trx('users').where({ username: existing_username, is_active: true })
                    .forShare().first('username', 'first_name', 'last_name', 'email');
                if (!account) return 404;
                await insertStaffProfile(trx, account);
                return 303;
            });
            if (status === 403) return res.sendStatus(403);
            if (status === 404) return renderStaffAccounts(req, res, 404, 'No active login matched that username.', form);
        } catch (error) {
            if (error.code !== '23505') throw error;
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
                const { target, status } = await lockStaffAccount(trx, req.session.userID, account.user_id);
                if (status) return status;
                if (target.user_id === req.session.userID && (target.role_id !== role_id || !is_active)) return 403;
                if (!await trx('roles').where({ role_id }).forShare().first('role_id')) return 400;
                const duplicate = await trx('users').whereNot('user_id', target.user_id)
                    .whereRaw('lower(email) = ?', [email]).first('user_id');
                if (duplicate) return 409;

                const details = { first_name, last_name, email, updated_at: trx.fn.now() };
                const permissions = target.role_id !== role_id ? { can_edit_content: false } : {};
                await trx('users').where({ user_id: target.user_id }).update({ ...details, role_id, is_active, ...permissions });
                if (target.username) await trx('staff').where({ username: target.username }).update(details);
                return 303;
            });
            if (status === 400) return renderStaffEdit(req, res, account, form, 400, 'Choose an available role.');
            if (status === 409) return renderStaffEdit(req, res, account, form, 409, 'That email is already in use.');
            if (status !== 303) return res.sendStatus(status);
        } catch (error) {
            if (error.code !== '23505') throw error;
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
                const { target, status } = await lockStaffAccount(trx, req.session.userID, Number(id));
                if (status) return status;
                if (action === 'reset-mfa') {
                    await trx('user_mfa').where({ user_id: target.user_id }).del();
                } else {
                    if (target.user_id === req.session.userID) return 403;
                    await trx('users').where({ user_id: target.user_id }).del();
                    if (target.username) await trx('staff').where({ username: target.username })
                        .update({ is_active: false, updated_at: trx.fn.now() });
                }
                return 303;
            });
            if (status !== 303) return res.sendStatus(status);
        } catch (error) {
            if (action !== 'delete' || error.code !== '23503') throw error;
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
