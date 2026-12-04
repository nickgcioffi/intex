// Only these fields can reach the entry INSERT. Identity, timestamps, review and
// media permissions are assigned by the server. Keep bigint references as strings.
const { createHash } = require('node:crypto');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const common = ['entry_type', 'date', 'note', 'consent_recorded'];
const visit = ['project_id', 'location', 'people_served', 'latitude', 'longitude'];
const report = ['business_id', 'employee_count', 'hours_worked', 'monthly_revenue'];
const photoConsentLabels = Object.freeze({
    adult: 'Adult consent', guardian: 'Guardian approval required', pending: 'Consent pending',
});

// Attach an HTTP status that the field API's error handler can read.
function problem(status, message) {
    return Object.assign(new Error(message), { fieldStatus: status });
}

// Stop validation at the first invalid value and send a readable field error.
function check(condition, message) {
    if (!condition) throw problem(422, message);
}

// Accept a plain request shape with only the allowed keys.
function onlyKeys(value, keys) {
    check(value && typeof value === 'object' && !Array.isArray(value) &&
        Object.keys(value).every(key => keys.includes(key)), 'Unexpected submission fields.');
}

// Treat missing or blank optional text as null after checking the submitted value.
function optionalText(value, limit, label) {
    if (value == null) return null;
    check(typeof value === 'string' && value.length <= limit && !value.includes('\0'), 'Invalid ' + label + '.');
    return value.trim() || null;
}

// Convert a form value to a number after checking its format, range, and optional integer rule.
function decimal(value, min, max, label, integer = false) {
    if (value == null) return null;
    check(['string', 'number'].includes(typeof value) && String(value).length <= 32 &&
        /^-?\d+(\.\d+)?$/.test(String(value)), 'Invalid ' + label + '.');
    const number = Number(value);
    check(Number.isFinite(number) && number >= min && number <= max &&
        (!integer || Number.isInteger(number)), 'Invalid ' + label + '.');
    return number;
}

// Browser JPEG encoders can add their own metadata. Keep the compressed image
// data and color headers, and remove other application segments and comments.
function fieldJpeg(bytes) {
    const end = bytes.length - 2;
    if (bytes.length < 12 || bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(end) !== 0xffd9) return null;
    let frame = false;
    let scan = false;
    const parts = [];
    let keptFrom = 0;
    for (let at = 2; at < end;) {
        const start = at;
        if (bytes[at++] !== 0xff) return null;
        while (at < end && bytes[at] === 0xff) at++;
        if (at === end) return null;
        const marker = bytes[at++];
        if (at + 2 > end) return null;
        const length = bytes.readUInt16BE(at);
        if (length < 2 || at + length > end) return null;
        if (marker === 0xc0 || marker === 0xc2) {
            if (length < 11 || frame) return null;
            const height = bytes.readUInt16BE(at + 3);
            const width = bytes.readUInt16BE(at + 5);
            frame = height > 0 && width > 0 && Math.max(height, width) <= 1600;
            if (!frame) return null;
        } else if (marker === 0xda) {
            if (!frame || length < 8) return null;
            scan = true;
            at += length;
            const scanStart = at;
            // Stuffed bytes and restart markers are part of the entropy stream.
            while (at < end) {
                if (bytes[at] !== 0xff) { at++; continue; }
                if (bytes[at + 1] === 0 || (bytes[at + 1] >= 0xd0 && bytes[at + 1] <= 0xd7)) at += 2;
                else break;
            }
            if (at === scanStart) return null;
            continue;
        } else if (![0xe0, 0xe2, 0xdb, 0xc4, 0xdd].includes(marker)) {
            const adobeColorHeader = marker === 0xee && length === 14 && bytes.toString('latin1', at + 2, at + 7) === 'Adobe';
            if (!adobeColorHeader) {
                if ((marker < 0xe0 || marker > 0xef) && marker !== 0xfe) return null;
                parts.push(bytes.subarray(keptFrom, start));
                keptFrom = at + length;
            }
        }
        at += length;
    }
    if (!frame || !scan) return null;
    // Keep byte-identical payloads for JPEGs already accepted by older releases.
    return parts.length ? Buffer.concat([...parts, bytes.subarray(keptFrom)]) : bytes;
}

// Validate and normalize the entry and attachments before the route writes them.
function submission(body) {
    onlyKeys(body, ['entry', 'photos']);
    const input = body.entry;
    const isVisit = input?.entry_type === 'field_visit';
    check(isVisit || input?.entry_type === 'business_report', 'Choose a field visit or business report.');
    onlyKeys(input, [...common, ...(isVisit ? visit : report)]);
    // The entry type determines whether the shared fields are paired with a project or a business.
    const idField = isVisit ? 'project_id' : 'business_id';
    const id = input[idField];
    check(typeof id === 'string' && /^[1-9]\d{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n,
        'Select a valid ' + (isVisit ? 'project' : 'business') + ' before syncing.');
    const date = input.date;
    check(typeof date === 'string' && /^[1-9]\d{3}-\d{2}-\d{2}$/.test(date) &&
        Number.isFinite(Date.parse(date)) && new Date(date).toISOString().startsWith(date + 'T'), 'Enter a valid entry date.');
    check(typeof input.consent_recorded === 'boolean', 'Invalid field entry consent.');
    const entry = { entry_type: input.entry_type, [idField]: id, date, note: optionalText(input.note, 1500, 'notes'),
        consent_recorded: input.consent_recorded };
    if (isVisit) {
        entry.location = optionalText(input.location, 120, 'location');
        entry.people_served = decimal(input.people_served, 0, 2147483647, 'people served', true);
        entry.latitude = decimal(input.latitude, -90, 90, 'latitude');
        entry.longitude = decimal(input.longitude, -180, 180, 'longitude');
        check((entry.latitude == null) === (entry.longitude == null), 'Supply both coordinates or leave both blank.');
    } else {
        entry.employee_count = decimal(input.employee_count, 0, 2147483647, 'employee count', true);
        entry.hours_worked = decimal(input.hours_worked, 0, 1e9, 'hours worked');
        entry.monthly_revenue = decimal(input.monthly_revenue, 0, 1e12, 'monthly revenue');
        check(input.monthly_revenue == null || /^\d+(\.\d{1,2})?$/.test(String(input.monthly_revenue)), 'Use at most two decimal places for revenue.');
    }

    check(Array.isArray(body.photos) && body.photos.length <= 3, 'Attach up to three photographs.');
    // Older clients sent entry-level consent only. Preserve their private uploads and retry fingerprints.
    const legacyConsent = entry.consent_recorded && body.photos.every(photo => photo?.consent_at_upload === undefined);
    // Decode each photo from base64 and keep only valid JPEG data.
    const photos = body.photos.map(photo => {
        onlyKeys(photo, ['id', 'data', 'consent_at_upload']);
        const consent = photo.consent_at_upload;
        check(legacyConsent || (typeof consent === 'string' && Object.hasOwn(photoConsentLabels, consent)),
            'Choose a consent status for each photograph.');
        check(typeof photo.id === 'string' && uuid.test(photo.id), 'Invalid photo identifier.');
        check(typeof photo.data === 'string' && photo.data.length <= 262144, 'Photo exceeds 192 KiB.');
        const bytes = Buffer.from(photo.data, 'base64');
        check(bytes.length <= 196608, 'Photo exceeds 192 KiB.');
        const jpeg = bytes.toString('base64') === photo.data && fieldJpeg(bytes);
        check(jpeg, 'Reattach the photograph as a valid compressed JPEG.');
        return { id: photo.id, bytes: jpeg, consent_at_upload: consent ?? null };
    });
    check(new Set(photos.map(photo => photo.id)).size === photos.length, 'Remove duplicate photographs.');
    // Fingerprint the normalized fields and photo bytes so the server can recognize an identical retry.
    const hash = createHash('sha256').update(JSON.stringify(entry));
    for (const photo of photos) {
        hash.update(photo.id).update(createHash('sha256').update(photo.bytes).digest());
        if (photo.consent_at_upload) hash.update('\0' + photo.consent_at_upload);
    }
    return { entry, photos, hash: hash.digest('hex') };
}

module.exports = { submission, problem, uuid, photoConsentLabels };
