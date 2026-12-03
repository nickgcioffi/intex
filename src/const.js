// Keep settings, role names, and content identifiers shared across routes in one module.
const path = require('node:path');
const release = require('../version.json');
const { randomBytes } = require('node:crypto');

const projectRoot = path.join(__dirname, '..');
// Authentication time limits use milliseconds because they are compared with Date.now().
const challengeLifetime = 5 * 60 * 1000;
const attemptWindow = 15 * 60 * 1000;
const attemptLimit = 5;
const passwordResetLifetime = 15 * 60 * 1000;
const staffRoles = ['admin', 'staff'];
const fieldRoles = ['field staff', 'field_staff', 'field_rep'];
const allowedFieldRoles = [...staffRoles, ...fieldRoles];
const staffRoleLabels = new Map([
    ['admin', 'Administrator'], ['editor', 'Editor'], ['field_staff', 'Field staff'], ['viewer', 'Viewer'], ['staff', 'Staff'],
]);
// Translate pillar names from URLs into the scope names used in the database reports.
const pillarImpactScopes = {
    education: 'education',
    'basic-needs': 'basic human needs',
    'job-creation': 'job creation',
};
const impactMetricDefinitions = [
    { key: 'projects', dateKey: 'project_date', label: 'Projects with reported visits', empty: 'No visits recorded', emptyValue: 0 },
    { key: 'businesses', dateKey: 'business_date', label: 'Businesses with reports', empty: 'No reports recorded', emptyValue: 0 },
    { key: 'employees', dateKey: 'employment_date', label: 'Employees in latest reports', empty: 'No dated headcounts recorded', emptyValue: null },
    { key: 'businesses_with_headcounts', dateKey: 'employment_date', label: 'Businesses with dated headcounts', empty: 'No dated headcounts recorded', emptyValue: 0 },
];
const inquiryPages = ['/contact', '/getinvolved'];
const cookieName = 'intex.sid';
// The page URL and section name identify each editable piece of public content.
const businessContentKey = (id) => ({
    page_url: `/impact-map/business/${id}`,
    content_section: 'business_description',
});

const aboutContentKey = { page_url: '/about', content_section: 'about_page' };

// Check whether database-backed sessions and MFA can be enabled in this environment.
function getAppSettings(database, env) {
    const production = env.NODE_ENV === 'production';
    const keyHex = env.MFA_ENCRYPTION_KEY || '';
    if (keyHex && !/^[0-9a-f]{64}$/i.test(keyHex)) {
        throw new Error('MFA_ENCRYPTION_KEY must contain exactly 64 hexadecimal characters.');
    }
    const encryptionKey = keyHex ? Buffer.from(keyHex, 'hex') : null;
    const sessionReady = database && (!production || env.SESSION_SECRET);
    const authReady = sessionReady && encryptionKey;
    const sessionSecret = env.SESSION_SECRET || randomBytes(32).toString('hex');
    const cookieOptions = { httpOnly: true, sameSite: 'lax', secure: production };

    return { production, encryptionKey, sessionReady, authReady, sessionSecret, cookieOptions };
}

module.exports = {
    projectRoot, release, challengeLifetime, attemptWindow, attemptLimit, passwordResetLifetime,
    staffRoles, fieldRoles, allowedFieldRoles, staffRoleLabels, pillarImpactScopes,
    impactMetricDefinitions, inquiryPages, cookieName, businessContentKey, aboutContentKey, getAppSettings,
};
