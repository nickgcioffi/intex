// Share inquiry form options, validation, and display labels between the public form and staff inbox.
const { inquiryCountries } = require('./inquiry-countries');

const givingRanges = ['Under USD 100', 'USD 100–499', 'USD 500–999', 'USD 1,000–4,999', 'USD 5,000 or more', 'Prefer to discuss'];
const fundingTypes = ['donor', 'funder'];
const organizationTypes = ['funder', 'university', 'business'];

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
    country: 100, state: 100, giving_range: 40, university: 160, university_program: 160, message: 4000,
};
const labels = {
    first_name: 'first name', last_name: 'last name', email: 'email address', phone: 'phone number',
    organization: 'organization', role: 'role', country: 'country', state: 'state or province', giving_range: 'giving range',
    university: 'university', university_program: 'university program', message: 'message',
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
    const pillars = [body.pillars].flat().filter(value => value !== undefined);
    const inquiryType = formText(body.inquiryType, 30);
    // Ignore category-specific fields that do not belong to the selected topic.
    if (!fundingTypes.includes(inquiryType)) form.giving_range = '';
    if (inquiryType !== 'university') form.university = form.university_program = '';
    return {
        ...form,
        inquiryType,
        representsOrganization: organizationTypes.includes(inquiryType) || body.representsOrganization === 'on' ||
            Boolean(form.organization || form.role),
        support: [...new Set([body.support].flat().filter(value => value !== undefined)
            .map(value => formText(value, 40)))],
        pillars: [...new Set(pillars.map(value => validBigintId(value) ? value : ''))],
        contactConsent: body.contactConsent === 'on',
        newsletter: body.newsletter === 'on',
    };
}

// Collect all validation messages so the form can show them together.
function inquiryErrors(form, validPillars) {
    const errors = [];
    if (!Object.hasOwn(inquiryTypes, form.inquiryType)) errors.push('Choose a topic.');
    const required = ['first_name', 'last_name', 'email', 'state', 'message'];
    if (form.representsOrganization) required.push('organization', 'role');
    if (form.inquiryType === 'university') required.push('university', 'university_program');
    for (const key of required) {
        if (!form[key]) errors.push(`Enter your ${labels[key]}.`);
    }
    for (const [key, limit] of Object.entries(limits)) {
        if (form[key].length > limit) errors.push(`Keep the ${labels[key]} to ${limit} characters or fewer.`);
        const controls = key === 'message' ? form[key].replace(/[\r\n\t]/g, '') : form[key];
        if (/\p{Cc}/u.test(controls)) errors.push(`Remove control characters from the ${labels[key]}.`);
    }
    if (form.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(form.email)) errors.push('Enter a valid email address.');
    if (!inquiryCountries.includes(form.country)) errors.push('Choose a country.');
    if (fundingTypes.includes(form.inquiryType) && !givingRanges.includes(form.giving_range)) errors.push('Choose a giving range.');
    if (!form.support.length || form.support.some(value => !supportTypes.includes(value))) errors.push('Choose at least one listed type of support.');
    if (!form.pillars.length) errors.push('Choose at least one pillar of interest.');
    if (form.pillars.some(id => !validPillars.has(id))) errors.push('Choose only listed pillars.');
    if (!form.contactConsent) errors.push('Agree to be contacted about this inquiry.');
    return errors;
}

// Match known status labels without regard to case and display legacy Pending as New.
function inquiryStatus(value) {
    const status = value?.trim();
    return inquiryStatuses.find(option => option.toLowerCase() === status?.toLowerCase())
        || (status && status.toLowerCase() !== 'pending' ? status : newStatus);
}

module.exports = { inquiryTypes, supportTypes, givingRanges, fundingTypes, organizationTypes, inquiryStatuses, newStatus, limits, formText, validBigintId,
    inquiryForm, inquiryErrors, inquiryStatus };
