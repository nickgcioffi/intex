// The existing public story placements share the same versioned CMS as other pages.
const storySlots = {
    home: {
        label: 'Homepage', page: '/', title: 'Clean water and sanitation', photo: 'srca-water-tank',
        summary: 'SR&C supplies water tanks and washing sinks and supports sanitation improvements in rural communities.',
    },
    education: {
        label: 'Education', page: '/pillar/education', title: 'Educational sponsorships', photo: 'srca-education',
        summary: 'SR&C’s company profile lists educational sponsorships for children and youth among its achievements and ongoing work. Tuition assistance is provided in part through its role as an authorized provider of Church P-13 funds.',
    },
    'basic-needs': {
        label: 'Basic human needs', page: '/pillar/basic-needs', title: 'A completed washing sink', photo: 'srca-sanitation',
        summary: 'The completed washing sink shown here is part of SR&C’s clean water and sanitation work. Its company profile also documents water tank distribution and housing repairs for vulnerable families.',
    },
    'job-creation': {
        label: 'Job creation', page: '/pillar/job-creation', title: 'Small-business training', photo: 'srca-business-training',
        summary: 'Participants gather for a small-business class. The session is part of the work to build practical skills people can use in local enterprises.',
    },
};

const storyKey = slot => ({ page_url: slot.page, content_section: 'success_story' });
const textField = value => typeof value === 'string' ? value.trim() : '';

// A draft may be written before all consent details are available.
function readStoryDraft(body) {
    const title = textField(body.title);
    const summary = textField(body.summary);
    const photo = textField(body.photo);
    const consentGivers = textField(body.consentGivers);
    const consentDate = textField(body.consentDate);
    const guardianNames = textField(body.guardianNames);
    const subjectType = textField(body.subjectType);
    if (!title || title.length > 120 || !summary || summary.length > 4000 || photo.length > 80
        || consentGivers.length > 500 || guardianNames.length > 500
        || (consentDate && !validStoryConsentDate(consentDate)) || !['', 'adult', 'child', 'none'].includes(subjectType)) return null;
    return JSON.stringify({ title, summary, photo, consentGivers, consentDate, guardianNames, subjectType });
}

// Keep the reference date in the project's local timezone and reject impossible dates.
function validStoryConsentDate(value) {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Guadalcanal' }).format(new Date());
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value < '0001-01-01' || value > today) return false;
    const date = new Date(value + 'T00:00:00Z');
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function hasStoryConsent(story) {
    return story.subjectType === 'none' || (Boolean(story.consentGivers) && validStoryConsentDate(story.consentDate)
        && (story.subjectType === 'adult' || (story.subjectType === 'child' && Boolean(story.guardianNames))));
}

// A published withdrawal suppresses the original story as well as its replacement.
async function publishedStory(database, slug) {
    const slot = storySlots[slug];
    const row = database ? await database('public_content').where(storyKey(slot))
        .where('publication_status', 'published').orderBy('content_version', 'desc').first('content_body') : null;
    const { title, summary, photo, withdrawn } = row ? JSON.parse(row.content_body) : slot;
    return withdrawn ? null : { title, summary, photo };
}

module.exports = { storySlots, storyKey, readStoryDraft, hasStoryConsent, publishedStory };
