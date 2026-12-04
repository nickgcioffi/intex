// Keep the original public copy as defaults until staff publish a version.
const pillarPages = {
    education: {
        name: 'Education',
        eyebrow: 'Learn',
        title: 'Helping students stay in school',
        summary: 'Solomon Rise & Care Association helps children and young people in the Solomon Islands access education from nursery through Form 7.',
        approach: 'The association provides tuition assistance and helps families in need with school essentials. Student mentoring supports academic and personal growth.',
        focus: ['Tuition assistance from nursery through Form 7', 'Uniforms, books, and school essentials for families in need', 'Student mentoring and access to further education and vocational training where possible'],
    },
    'basic-needs': {
        name: 'Basic human needs',
        eyebrow: 'Care',
        title: 'The essentials make everything else possible.',
        summary: 'SR&C supports clean water, sanitation, housing repairs, and emergency assistance for families in the Solomon Islands.',
        approach: 'Local leaders help identify urgent needs. The association supplies tanks and washing sinks, supports hygiene, and helps families improve the safety of their homes.',
        focus: ['Clean water access', 'Safe shelter and practical support', 'Community-led priorities'],
    },
    'job-creation': {
        name: 'Job creation',
        eyebrow: 'Earn',
        title: 'A first job can be the start of something bigger.',
        summary: 'SR&C’s enterprise model starts small businesses and hires community members, helping people build work experience before running a business of their own.',
        focus: ['Local businesses with a community purpose', 'Paid work and practical experience', 'Progress toward self-sustaining enterprises'],
    },
};

const pageIntroductions = {
    home: {
        name: 'Homepage',
        path: '/',
        title: 'Opportunity grows close to home.',
        summary: 'We work alongside communities in the Solomon Islands to help people learn, meet essential needs, and build livelihoods.',
    },
    ...Object.fromEntries(Object.entries(pillarPages).map(([slug, page]) => [slug, {
        ...page, path: '/pillar/' + slug,
        approach: page.approach ?? 'The work begins with the needs and ideas people identify for their community. SR&C can bring together local knowledge, practical support, and partners who are ready to contribute over time.',
    }])),
};

const introductionKey = page => ({ page_url: page.path, content_section: 'page_introduction' });

// Validate the exact fields the public template can display.
function introductionDraft(body, page) {
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const summary = typeof body.summary === 'string' ? body.summary.trim() : '';
    if (!title || title.length > 120 || !summary || summary.length > 700) return null;
    if (!page.focus) return JSON.stringify({ title, summary });

    const approach = typeof body.approach === 'string' ? body.approach.trim() : '';
    const focus = typeof body.focus === 'string' ? body.focus.split(/\r?\n/).map(line => line.trim()).filter(Boolean) : [];
    if (!approach || approach.length > 1200 || !focus.length || focus.length > 6
        || focus.some(line => line.length > 180)) return null;
    return JSON.stringify({ title, summary, approach, focus });
}

// Read published copy only and keep structural labels and routes supplied by the app.
async function publishedIntroduction(database, slug) {
    const page = pageIntroductions[slug];
    const row = database ? await database('public_content').where(introductionKey(page))
        .where('publication_status', 'published').orderBy('content_version', 'desc').first('content_body') : null;
    const copy = row ? JSON.parse(row.content_body) : page;
    return { ...page, title: copy.title, summary: copy.summary, approach: copy.approach, focus: copy.focus };
}

module.exports = { pageIntroductions, introductionKey, introductionDraft, publishedIntroduction };
