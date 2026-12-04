// Share account helpers between the login routes and the staff account screens.
const { createCipheriv, createDecipheriv, createHash, randomBytes } = require('node:crypto');
const { sendEmail } = require('../lib/resend');
const { passwordResetLifetime } = require('./const');

const accountPasswordLinks = {
    setup: { path: '/setup-account', subject: 'Set up your INTEX account', lifetime: 24 * 60 * 60 * 1000 },
    reset: { path: '/reset-password', subject: 'Reset your INTEX password', lifetime: passwordResetLifetime },
};

// Encrypt the authenticator secret and return the nonce, authentication tag, and ciphertext for storage.
function encryptSecret(secret, key, userID) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    // Bind the ciphertext to the account so it cannot be moved to another user.
    cipher.setAAD(Buffer.from(String(userID)));
    const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    return [iv, cipher.getAuthTag(), ciphertext].map(part => part.toString('base64')).join('.');
}

// Unpack the stored values and verify they belong to the expected account while decrypting.
function decryptSecret(value, key, userID) {
    const [iv, tag, ciphertext] = value.split('.').map(part => Buffer.from(part, 'base64'));
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    decipher.setAAD(Buffer.from(String(userID)));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

// Normalize letter case before hashing so the same recovery code always matches.
function recoveryHash(code) {
    return createHash('sha256').update(code.toLowerCase()).digest('hex');
}

// Derive an ID that changes when the stored MFA enrollment changes.
function mfaEnrollmentId(encryptedSecret) {
    return encryptedSecret ? createHash('sha256').update(encryptedSecret).digest('hex') : null;
}

// Derive a session marker that changes when the database password hash changes.
function passwordVersion(passwordHash) {
    return passwordHash ? createHash('sha256').update(passwordHash).digest('hex') : null;
}

function accountLinkHash(token) {
    return createHash('sha256').update(token).digest('hex');
}

// Build mail links from the configured origin rather than a request header.
function accountLinkEmailSettings(env, purpose) {
    const { path, subject, lifetime } = accountPasswordLinks[purpose];
    const production = env.NODE_ENV === 'production';
    const apiKey = env.RESEND_API_KEY?.trim();
    const baseUrl = env.APP_URL || (production ? 'https://solomonrc.org' : `http://localhost:${env.PORT || 3000}`);
    const link = URL.parse(path, baseUrl);
    if (!apiKey || !link || link.username || link.password ||
        !(link.protocol === 'https:' || (!production && link.protocol === 'http:'))) return null;
    return { apiKey, link, subject, lifetime, purpose };
}

// The caller holds the account's row lock and rolls back the replacement if mail is unconfirmed.
async function queueAccountLinkEmail(trx, emailFetch, { apiKey, link, subject, lifetime, purpose }, account) {
    const token = randomBytes(32).toString('base64url');
    await trx('account_password_links').insert({
        user_id: account.user_id, purpose, token_hash: accountLinkHash(token),
        expires_at: trx.raw("clock_timestamp() + ? * interval '1 millisecond'", [lifetime]),
    }).onConflict(['user_id', 'purpose']).merge();

    // The browser posts the token in a form body. Fragments stay out of request URLs and referrers.
    link.hash = new URLSearchParams({ token }).toString();
    const text = purpose === 'setup'
        ? `Set up your INTEX account by choosing a password and enrolling in MFA.\n\nUsername: ${account.username}\n\n${link.href}\n\nThis link expires in 24 hours. If you were not expecting this invitation, contact your INTEX administrator.`
        : `Use this link to set a new INTEX password:\n\n${link.href}\n\nThe link expires in 15 minutes. If you did not request it, you can ignore this email.`;
    const receipt = await sendEmail(emailFetch, apiKey, { email: account.email, subject, text });
    if (!receipt.id) {
        console.error('Resend did not confirm account email.');
        throw Object.assign(new Error('Account email was not confirmed'), { code: 'ACCOUNT_LINK_EMAIL_FAILED' });
    }
}

// Limit account IDs to the positive range of a PostgreSQL integer.
function validStaffId(value) {
    return typeof value === 'string' && /^[1-9][0-9]{0,9}$/.test(value) && Number(value) <= 2147483647;
}

// Copy only the named fields, trim their text, and normalize the email address.
function staffFormValues(body, fields) {
    const form = {};
    for (const key of fields) form[key] = typeof body[key] === 'string' ? body[key].trim() : '';
    form.email = form.email.toLowerCase();
    return form;
}

// Check the form's required fields and allowed lengths before saving them.
function validStaffDetails({ first_name, last_name, email, role_id }) {
    return first_name && last_name && first_name.length <= 50 && last_name.length <= 50 &&
        !/\p{Cc}/u.test(first_name + last_name) && email.length <= 255 &&
        /^[^\s@\p{Cc}]+@[^\s@\p{Cc}]+\.[^\s@\p{Cc}]+$/u.test(email) && validStaffId(role_id);
}

module.exports = {
    encryptSecret, decryptSecret, recoveryHash, mfaEnrollmentId, passwordVersion, accountLinkHash,
    accountLinkEmailSettings, queueAccountLinkEmail, validStaffId, staffFormValues, validStaffDetails,
};
