// Presentation profiles use the existing versioned CMS and stay outside live field reporting.
const section = 'presentation_profile';
const pillars = {
    education: 'Education',
    'basic-needs': 'Basic human needs',
    'job-creation': 'Job creation',
};

// Each selectable image comes from SR&C's supplied collection. Alt text describes the photo itself.
const photos = {
    'srca-education': { label: 'Classroom gathering', alt: 'Students and adults gathered in a classroom' },
    'srca-students': { label: 'Students outside a school', alt: 'Students gathered outside a school building' },
    'srca-sanitation': { label: 'Completed washing sink', alt: 'A concrete washing sink installed next to a home' },
    'srca-home-repair': { label: 'Completed home repair', alt: 'A repaired blue home on raised foundations' },
    'srca-water-tank': { label: 'Water installation team', alt: 'A group standing beside a water tank during an installation' },
    'srca-job-creation-masonry': { label: 'Construction crew', alt: 'Crew members working together on a concrete block wall' },
    'srca-construction': { label: 'House frame under construction', alt: 'A person working alongside a timber house frame' },
    'srca-business-training': { label: 'Small-business class', alt: 'Participants working together around tables in a business class' },
    'srca-detail-enterprise-garden': { label: 'Local garden', alt: 'A person looking over plants in a garden' },
};

function profileKey(slug) {
    return { page_url: '/presentation/' + slug, content_section: section };
}

function profileImage(profile) {
    return Object.hasOwn(photos, profile.photo) ? '/images/' + profile.photo + '.webp' : null;
}

// The live site can run without the presentation seed. Only explicitly selected demo pages query it.
async function presentationProfiles(database) {
    if (!database) return [];
    const rows = await database('public_content').distinctOn('page_url')
        .where({ content_section: section, publication_status: 'published' })
        .orderBy('page_url').orderBy('content_version', 'desc')
        .select('page_url', 'content_body');
    return rows.map(row => ({
        ...JSON.parse(row.content_body), slug: row.page_url.slice('/presentation/'.length),
    }));
}

// Turn the same published record into a project card, detail link, and map pin.
function presentationPoint(profile) {
    return {
        key: 'presentation-' + profile.slug,
        profile: true,
        name: profile.name,
        community: profile.community,
        latitude: profile.latitude,
        longitude: profile.longitude,
        pillar: pillars[profile.pillar],
        category: profile.kind === 'business' ? 'Business' : pillars[profile.pillar],
        summary: profile.summary,
        photoUrl: profileImage(profile),
        detailUrl: '/presentation/' + profile.slug,
    };
}

function profileDate(date) {
    return new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(date));
}

// Validate cover choices, dates, and map coordinates server-side before creating a draft.
function presentationDraft(body, published) {
    const fields = { name: 120, community: 100, summary: 240, description: 2000, nextStep: 500 };
    const draft = { ...published };
    for (const [field, limit] of Object.entries(fields)) {
        const value = typeof body[field] === 'string' ? body[field].trim() : '';
        if (!value || value.length > limit) return null;
        draft[field] = value;
    }

    for (const [field, min, max] of [['latitude', -90, 90], ['longitude', -180, 180], ['result', 0, 1000000]]) {
        const raw = body[field];
        const value = Number(raw);
        if (typeof raw !== 'string' || !raw.trim() || !Number.isFinite(value) || value < min || value > max) return null;
        if (field === 'result' && !Number.isInteger(value)) return null;
        draft[field] = value;
    }
    for (const field of ['startDate', 'resultDate']) {
        const value = body[field];
        if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
        const date = new Date(value);
        if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) return null;
        draft[field] = value;
    }
    if (draft.resultDate < draft.startDate || typeof body.photo !== 'string' || !Object.hasOwn(photos, body.photo)) return null;
    draft.photo = body.photo;
    return draft;
}

module.exports = { pillars, photos, profileKey, profileImage, presentationProfiles, presentationPoint, profileDate, presentationDraft };
