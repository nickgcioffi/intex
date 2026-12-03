const { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } = require('node:crypto');
const { sendEmail } = require('../lib/resend');

function encryptSecret(secret, key, userID) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    // Bind the ciphertext to the account so it cannot be moved to another user.
    cipher.setAAD(Buffer.from(String(userID)));
    const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    return [iv, cipher.getAuthTag(), ciphertext].map(part => part.toString('base64')).join('.');
}

function decryptSecret(value, key, userID) {
    const [iv, tag, ciphertext] = value.split('.').map(part => Buffer.from(part, 'base64'));
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    decipher.setAAD(Buffer.from(String(userID)));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

function recoveryHash(code) {
    return createHash('sha256').update(code.toLowerCase()).digest('hex');
}

function mfaEnrollmentId(encryptedSecret) {
    return encryptedSecret ? createHash('sha256').update(encryptedSecret).digest('hex') : null;
}

function passwordVersion(passwordHash) {
    return createHash('sha256').update(passwordHash).digest('hex');
}

function passwordResetSignature(secret, payload, account) {
    return createHmac('sha256', secret)
        .update(JSON.stringify(['password-reset', payload, account.email, account.password_hash]))
        .digest('base64url');
}

function validStaffId(value) {
    return typeof value === 'string' && /^[1-9][0-9]{0,9}$/.test(value) && Number(value) <= 2147483647;
}

function staffFormValues(body, fields) {
    const form = {};
    for (const key of fields) form[key] = typeof body[key] === 'string' ? body[key].trim() : '';
    form.email = form.email.toLowerCase();
    return form;
}

function validStaffDetails({ first_name, last_name, email, role_id }) {
    return first_name && last_name && first_name.length <= 50 && last_name.length <= 50 &&
        !/\p{Cc}/u.test(first_name + last_name) && email.length <= 255 &&
        /^[^\s@\p{Cc}]+@[^\s@\p{Cc}]+\.[^\s@\p{Cc}]+$/u.test(email) && validStaffId(role_id);
}

async function sendAccountEmail(emailFetch, apiKey, message) {
    const receipt = await sendEmail(emailFetch, apiKey, message);
    if (!receipt.id) console.error('Resend did not confirm account email:', receipt.error);
    return Boolean(receipt.id);
}

module.exports = {
    encryptSecret, decryptSecret, recoveryHash, mfaEnrollmentId, passwordVersion, passwordResetSignature,
    validStaffId, staffFormValues, validStaffDetails, sendAccountEmail,
};
