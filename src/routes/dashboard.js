const { fieldRoles } = require('../const');
const { pendingFieldReviews } = require('../database');
const { csrfToken, requireStaff } = require('../middleware/auth');

// Register the first page users reach after signing in.
function registerDashboardRoute(app, database, requireLogin) {
    // Send field users to the field app and editors or viewers to the content editor.
    app.get('/dashboard', requireLogin, (_req, res, next) => {
        if (fieldRoles.includes(res.locals.user.role_name.toLowerCase())) return res.redirect('/field/');
        if (['editor', 'viewer'].includes(res.locals.user.role_name.toLowerCase())) {
            return res.redirect('/admin/content-editor');
        }
        next();
    }, requireStaff, async (req, res) => {
        // Staff who stay on the dashboard see three counts. These independent queries can run together.
        const [fieldReviews, inquiries, passwordResets] = await Promise.all([
            pendingFieldReviews(database).count('* as total').first(),
            // An inquiry remains unreviewed until its CRM record moves past its initial status.
            database('inquiries').leftJoin('crm', 'crm.inquiry_id', 'inquiries.inquiry_id')
                .whereRaw("lower(btrim(coalesce(crm.status, ''))) in (?, ?, ?)", ['', 'new', 'pending'])
                .count('* as total').first(),
            database('users').where({ is_active: true }).whereNotNull('password_reset_requested_at')
                .count('* as total').first(),
        ]);
        res.render('admin/dashboard', {
            pendingFieldEntries: Number(fieldReviews.total),
            pendingInquiries: Number(inquiries.total),
            pendingPasswordResets: Number(passwordResets.total),
            csrfToken: csrfToken(req),
        });
    });
}

module.exports = { registerDashboardRoute };
