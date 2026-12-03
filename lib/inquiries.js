// Share inquiry form options, validation, and display labels between the public form and staff inbox.
const inquiryTypes = {
    donor: 'Individual donor',
    funder: 'Institutional funder',
    university: 'University team',
    business: 'Business or organization',
    'volunteer/mentor': 'Volunteer or mentor',
    other: 'Other',
};
const supportTypes = ['Funding', 'Student projects', 'Mentoring', 'Expertise', 'In-kind support', 'Partnership idea'];
const inquiryStatuses = ['New', 'Contacted', 'In conversation', 'Partner/Donor', 'Closed'];
const newStatus = inquiryStatuses[0];
const limits = {
    first_name: 50, last_name: 50, email: 255, phone: 50, organization: 100, role: 100,
    country: 100, state: 100, message: 4000,
};
const labels = {
    first_name: 'first name', last_name: 'last name', email: 'email address', phone: 'phone number',
    organization: 'organization', role: 'role', country: 'country', state: 'state or province', message: 'message',
};

function formText(value, limit) {
    // Bound echoed values as well as the values accepted for storage.
    return typeof value === 'string' ? value.trim().slice(0, limit + 1) : '';
}

// Keep large database IDs as strings and use BigInt only for the range check.
function validBigintId(value) {
    return typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value) &&
        BigInt(value) <= 9223372036854775807n;
}

// Normalize text, multiple pillar choices, and browser checkbox values into a single form object.
function inquiryForm(body = {}) {
    const form = Object.fromEntries(Object.entries(limits).map(([key, limit]) => [key, formText(body[key], limit)]));
    const pillars = Array.isArray(body.pillars) ? body.pillars : [body.pillars];
    return {
        ...form,
        inquiryType: formText(body.inquiryType, 30),
        support: formText(body.support, 40),
        pillars: [...new Set(pillars.map(value => validBigintId(value) ? value : ''))],
        contactConsent: body.contactConsent === 'on',
        newsletter: body.newsletter === 'on',
    };
}

// Collect all validation messages so the form can show them together.
function inquiryErrors(form, validPillars) {
    const errors = [];
    if (!Object.hasOwn(inquiryTypes, form.inquiryType)) errors.push('Choose a topic.');
    for (const key of ['first_name', 'last_name', 'email', 'country', 'message']) {
        if (!form[key]) errors.push(`Enter your ${labels[key]}.`);
    }
    for (const [key, limit] of Object.entries(limits)) {
        if (form[key].length > limit) errors.push(`Keep the ${labels[key]} to ${limit} characters or fewer.`);
        const controls = key === 'message' ? form[key].replace(/[\r\n\t]/g, '') : form[key];
        if (/\p{Cc}/u.test(controls)) errors.push(`Remove control characters from the ${labels[key]}.`);
    }
    if (form.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(form.email)) errors.push('Enter a valid email address.');
    if (!supportTypes.includes(form.support)) errors.push('Choose a type of support.');
    if (!form.pillars.length || form.pillars.some(id => !validPillars.has(id))) errors.push('Select at least one listed pillar.');
    if (!form.contactConsent) errors.push('Agree to be contacted about this inquiry.');
    return errors;
}

// Match known status labels without regard to case and display legacy Pending as New.
function inquiryStatus(value) {
    const status = value?.trim();
    return inquiryStatuses.find(option => option.toLowerCase() === status?.toLowerCase())
        || (status && status.toLowerCase() !== 'pending' ? status : newStatus);
}

module.exports = { inquiryTypes, supportTypes, inquiryStatuses, newStatus, limits, formText, validBigintId,
    inquiryForm, inquiryErrors, inquiryStatus };
