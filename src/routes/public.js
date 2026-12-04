const { rateLimit } = require('express-rate-limit');
const { attemptWindow, inquiryPages, pillarImpactScopes, impactMetricDefinitions, aboutContentKey,
    businessContentKey } = require('../const');
const { documents, formatPublicationDate, renderDocument } = require('../content-documents');
const { pillars: presentationPillars, photos: presentationPhotos, profileImage: catalogPhotoUrl, profileDate,
    presentationProfiles, presentationPoint } = require('../presentation-catalog');
const { homeOutcomeLabels } = require('../home-outcomes');
const { publishedIntroduction } = require('../page-introductions');
const { publishedStory } = require('../success-stories');
const { availableProfilePhotos } = require('../profile-photo-consent');
const { publicFieldEntries } = require('../database');
const { addCuratedDetailPhoto, publicFieldPhotos } = require('../field-photos');
const { csrfToken, requireCsrf } = require('../middleware/auth');
const { inquiryCountries, inquiryRegions } = require('../../lib/inquiry-countries');
const { inquiryTypes, supportTypes, givingRanges, fundingTypes, organizationTypes, newStatus, limits, validBigintId, inquiryForm, inquiryErrors } = require('../../lib/inquiries');
const { localDate } = require('../../lib/inquiry-workflow');

// Fictional examples for the INTEX walkthrough. Coordinates are illustrative.
const demoLocations = [
    { id: 'school-supplies', name: 'School supplies drive', pillar: 'Education', community: 'Guadalcanal', latitude: -9.53, longitude: 160.19 },
    { id: 'water-tank', name: 'Community water tank', pillar: 'Basic human needs', community: 'Malaita', latitude: -8.94, longitude: 160.79 },
    { id: 'workshop', name: 'Skills training workshop', pillar: 'Job creation', community: 'Western Province', latitude: -8.10, longitude: 156.84 },
].map(location => ({
    ...location,
    key: `project-demo-${location.id}`,
    category: location.pillar,
    detailUrl: `/project/demo-${location.id}?demo=1`,
}));

// Turn a database result for one scope into the metrics and dates the page displays.
function impactReport(results, scope) {
    const row = results?.get(scope);
    const definitions = scope === pillarImpactScopes['job-creation']
        ? impactMetricDefinitions : impactMetricDefinitions.slice(0, 1);
    return {
        available: results !== null,
        empty: results !== null && (!row || (!Number(row.projects) && !Number(row.businesses))),
        isPillar: true,
        asOf: [row?.project_date, row?.business_date].filter(Boolean).sort().at(-1),
        metrics: definitions.map(({ key, dateKey, label, empty, emptyValue }) => ({
            label, empty, value: results ? (row?.[key] ?? emptyValue) : null, date: row?.[dateKey],
        })),
    };
}

// Accept old bookmarked walkthrough URLs while generating readable catalog links.
const wantsProfiles = query => query.view === 'profiles' || query.demo === '1';

// Existing placeholder records stay available to staff without appearing in public listings.
const placeholderName = /^(?:\[(?:demo|sample)\]|(?:demo|sample)\b)/i;
const placeholderLocation = /\bsample location\b/i;
const isPlaceholder = (name, community) => placeholderName.test(name?.trim() || '')
    || placeholderLocation.test(community || '');


// Register pages and forms that visitors can use without signing in.
function registerPublicRoutes(app, database, inquiryWorkflow, publishFieldResults) {
    app.locals.fieldResultsEmpty = 'No approved field results have been published yet.';

    // Use the same clearance check for profile photos and reused editorial images.
    async function photoAvailability() {
        const available = await availableProfilePhotos(database);
        return key => !Object.hasOwn(presentationPhotos, key) || Object.hasOwn(available, key);
    }

    async function profileImageFor(profiles) {
        const canShowPhoto = profiles.length ? await photoAvailability() : () => false;
        return profile => canShowPhoto(profile.photo) ? catalogPhotoUrl(profile) : null;
    }

    // Summarize approved field activity by program pillar.
    async function loadImpactMetrics() {
        if (!publishFieldResults) return new Map();
        if (!database) return null;

        const reportedEntries = publicFieldEntries(database)
            .select('entry.field_entry_id', 'entry.entry_type', 'entry.date', 'entry.project_id', 'entry.business_id', 'entry.employee_count');

        // Use each project's current pillar. Business reports belong to Job Creation.
        reportedEntries.leftJoin('projects as project', 'project.project_id', 'entry.project_id')
            .leftJoin('pillars as pillar', 'pillar.pillar_id', 'project.pillar_id')
            .select(database.raw(`
                case when entry.entry_type = ? then ? else lower(btrim(pillar.name)) end as scope
            `, ['business_report', pillarImpactScopes['job-creation']]));
        const scopes = Object.values(pillarImpactScopes);
        // Count distinct projects and businesses so repeat reports do not inflate the totals.
        const activity = database('reported_entries').whereIn('scope', scopes).groupBy('scope').select('scope', database.raw(`
            count(distinct project_id) filter (where entry_type = ?) as projects,
            to_char(max(date) filter (where entry_type = ? and project_id is not null), 'YYYY-MM-DD') as project_date,
            count(distinct business_id) filter (where entry_type = ?) as businesses,
            to_char(max(date) filter (where entry_type = ? and business_id is not null), 'YYYY-MM-DD') as business_date
        `, ['field_visit', 'field_visit', 'business_report', 'business_report']));

        // A report without a headcount does not replace the latest recorded count.
        // Use the entry ID to break ties between reports dated the same day.
        const latestHeadcounts = database('reported_entries')
            .distinctOn('business_id')
            .select('scope', 'employee_count', 'date')
            .where({ entry_type: 'business_report' })
            .whereNotNull('business_id').whereNotNull('date').where('employee_count', '>=', 0)
            .orderBy('business_id').orderBy('date', 'desc').orderBy('field_entry_id', 'desc');
        const employment = database('latest_headcounts').groupBy('scope').select('scope', database.raw(`
            sum(employee_count) as employees,
            count(*) as businesses_with_headcounts,
            to_char(max(date), 'YYYY-MM-DD') as employment_date
        `));

        try {
            const rows = await database.with('reported_entries', reportedEntries)
                .with('latest_headcounts', latestHeadcounts)
                .from(activity.as('activity')).leftJoin(employment.as('employment'), 'employment.scope', 'activity.scope')
                .select('activity.*', 'employment.employees', 'employment.businesses_with_headcounts', 'employment.employment_date');
            return new Map(rows.map(row => [row.scope, row]));
        } catch (error) {
            console.error('Public impact metrics unavailable:', error.name, error.code);
            return null;
        }
    }

    // Display the latest approved program total per metric, independently of activity counts.
    app.get('/', async (_req, res) => {
        let outcomes = [];
        try {
            if (database && publishFieldResults) {
                const rows = await database('program_outcome_reports')
                    .distinctOn('metric')
                    .select('metric', 'reported_count', 'source',
                        database.raw("to_char(report_month, 'YYYY-MM') as month"))
                    .where({ approved: true })
                    .whereIn('metric', Object.keys(homeOutcomeLabels))
                    .orderBy('metric').orderBy('report_month', 'desc');
                const byMetric = new Map(rows.map(row => [row.metric, row]));
                outcomes = Object.entries(homeOutcomeLabels).flatMap(([metric, label]) =>
                    byMetric.has(metric) ? [{ ...byMetric.get(metric), label }] : []);
            }
        } catch (error) {
            // Allow the homepage to render during a rolling deploy or reporting outage.
            if (error.code !== '42P01') console.error('Public program outcomes unavailable:', error.name, error.code);
        }
        res.render('public/index', { outcomes, canShowPhoto: await photoAvailability(),
            story: await publishedStory(database, 'home'), introduction: await publishedIntroduction(database, 'home'), presentationPhotos });
    });

    // Load the published About copy. The template supplies defaults when no version is published.
    app.get('/about', async (_req, res) => {
        const published = database ? await database('public_content')
            .where(aboutContentKey)
            .where('publication_status', 'published')
            .first('content_body') : null;
        const copy = published ? JSON.parse(published.content_body) : {};
        res.render('public/about', { copy });
    });

    // Show the public accountability page.
    app.get('/accountability', (req, res) => {
        res.render('public/accountability', {
        });
    });

    for (const document of documents) {
        // Render the published document or its original copy when no version has been published.
        app.get(document.key.page_url, async (_req, res) => {
            const published = database ? await database('public_content')
                .where({ ...document.key, publication_status: 'published' })
                .orderBy('content_version', 'desc')
                .first('content_body', database.raw("to_char(published_date, 'YYYY-MM-DD') AS published_date")) : null;
            res.render('public/document-page', {
                document, bodyHtml: renderDocument(published?.content_body ?? document.defaultBody),
                publishedDate: published?.published_date, formatPublicationDate,
            });
        });
    }

    // Show the governance overview page.
    app.get('/governance-overview', (_req, res) => {
        res.render('public/governance-overview');
    });

    // Reuse the public field-entry rules for queries that only need business reports.
    function publicBusinessReports() {
        return publicFieldEntries(database).where('entry.entry_type', 'business_report');
    }

    function publishedBusinessDescription() {
        const contentKey = businessContentKey('');
        return database('public_content')
            .where({ content_section: contentKey.content_section, publication_status: 'published' })
            .whereRaw('page_url = ? || business.business_id::text', [contentKey.page_url])
            .orderBy('content_version', 'desc', 'last').limit(1).select('content_body');
    }

    // A business needs an approved, consented report to appear and a published version to show a description.
    function publicBusinesses() {
        return database('business')
            .whereExists(publicBusinessReports().whereColumn('entry.business_id', 'business.business_id'))
            .select('business.business_id', 'business.name', 'business.community', publishedBusinessDescription().as('description'));
    }

    // Send the older singular directory URL to the current business listing.
    app.get('/business', (_req, res) => res.redirect('/businesses'));

    // Build one business profile from public reports, published copy, and an eligible photo.
    app.get('/business/:id', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const renderProfile = (status, business = null) => res.status(status)
            .render('public/business', { business, unavailable: status === 503 });
        if (!publishFieldResults) return res.redirect('/businesses');
        const id = req.params.id;
        if (!validBigintId(id)) return renderProfile(404);
        if (!database) return renderProfile(503);

        try {
            // Use the newest dated report with a headcount and check whether the profile can link to the map.
            const reports = () => publicBusinessReports().where('entry.business_id', id);
            const latestHeadcount = reports().whereNotNull('entry.date').where('entry.employee_count', '>=', 0)
                .orderBy('entry.date', 'desc').orderBy('entry.field_entry_id', 'desc').limit(1)
                .select('entry.business_id', 'entry.employee_count',
                    database.raw("to_char(entry.date, 'YYYY-MM-DD') as employment_date"));
            const reportDate = reports().select(database.raw("to_char(max(entry.date), 'YYYY-MM-DD')"));
            const mapLocation = reports().whereBetween('entry.latitude', [-90, 90])
                .whereBetween('entry.longitude', [-180, 180]).select(database.raw('true')).limit(1);

            const business = await publicBusinesses().where('business.business_id', id)
                .leftJoin(latestHeadcount.as('headcount'), 'headcount.business_id', 'business.business_id')
                .first('headcount.employee_count', 'headcount.employment_date', reportDate.as('report_date'),
                    mapLocation.as('has_map_location'));
            if (!business || isPlaceholder(business.name, business.community)) return renderProfile(404);
            try {
                const photo = await publicFieldPhotos(database)
                    .where({ 'entry.business_id': id, 'entry.entry_type': 'business_report' })
                    .orderByRaw('entry.date DESC NULLS LAST')
                    .orderBy('entry.field_entry_id', 'desc').orderBy('media.media_id')
                    .first('publication.public_id', 'media.caption');
                if (photo) {
                    business.photoUrl = '/impact-map/photos/' + photo.public_id;
                    business.photoCaption = photo.caption;
                }
            } catch (error) {
                if (error.code !== '42P01') console.error('Business photo unavailable:', error.name, error.code);
            }
            addCuratedDetailPhoto(business, 'business-' + id);
            return renderProfile(200, business);
        } catch (error) {
            console.error('Public business profile unavailable:', error.name, error.code);
            return renderProfile(503);
        }
    });

    const inquiryPage = req => req.path.replace(/\/$/, '').toLowerCase();
    const inquiryPillars = () => database('pillars').select('pillar_id', 'name').orderBy('name');
    const inquiryLimiter = rateLimit({ windowMs: attemptWindow, limit: 10,
        message: 'Too many inquiry attempts. Wait 15 minutes and try again.' });

    // Use the same rendering helper for a fresh inquiry form, validation errors, or a confirmation.
    function renderInquiryForm(req, res, { status = 200, form = inquiryForm(), pillars = [], errors = [], sent = false } = {}) {
        const page = inquiryPage(req);
        res.set('Cache-Control', 'no-store');
        return res.status(status).render('public/getinvolved', {
            page, form, pillars, errors, sent, inquiryTypes, inquiryCountries, supportTypes, givingRanges, fundingTypes, organizationTypes, limits,
            csrfToken: req.session && pillars.length ? csrfToken(req) : null,
        });
    }

    // Load only the chosen country's subdivisions to keep the first form load small.
    app.get('/inquiry/regions', (req, res) => {
        res.set('Cache-Control', 'public, max-age=86400').json(inquiryRegions(req.query.country));
    });

    // Keep bookmarked contact links pointing to the shared form.
    app.get('/contact', (req, res) => {
        const type = req.query.type;
        const query = typeof type === 'string' && Object.hasOwn(inquiryTypes, type)
            ? '?type=' + encodeURIComponent(type) : '';
        return res.redirect('/getinvolved' + query + '#inquiry');
    });

    // Show the inquiry form with its selected topic, pillar options, and any submission confirmation.
    app.get('/getinvolved', async (req, res) => {
        const form = inquiryForm({ inquiryType: req.query.type });
        const sent = inquiryPages.includes(req.session?.inquiryReceipt);
        if (sent) delete req.session.inquiryReceipt;
        let pillars = [];
        if (req.session) {
            try {
                pillars = await inquiryPillars();
            } catch (error) {
                console.error('Inquiry form options unavailable:', error.name, error.code);
            }
        }
        return renderInquiryForm(req, res, { form, pillars, sent });
    });

    // Validate the inquiry and save its related records in one transaction.
    app.post(inquiryPages, requireCsrf, inquiryLimiter, async (req, res) => {
        const form = inquiryForm(req.body);
        let pillars = [];
        try {
            pillars = await inquiryPillars();
            const errors = inquiryErrors(form, new Set(pillars.map(pillar => String(pillar.pillar_id))));
            if (errors.length) return renderInquiryForm(req, res, { status: 400, form, pillars, errors });

            await database.transaction(async trx => {
                const values = Object.fromEntries(Object.keys(limits).map(key => [key, form[key] || null]));
                const [{ inquiry_id }] = await trx('inquiries').insert({
                    ...values, email: form.email.toLowerCase(), inquiry_type: form.inquiryType,
                    consent_to_be_contacted: form.contactConsent, newsletter_opt_in: form.newsletter,
                    source_page: inquiryPage(req), submission_date: trx.raw(localDate),
                }).returning('inquiry_id');
                if (form.pillars.length) {
                    await trx('inquiry_pillars').insert(form.pillars.map(pillar_id => ({ inquiry_id, pillar_id })));
                }
                // Store each selected support type separately so staff can see all choices.
                await trx('inquiry_support_types').insert(form.support.map(support_type => ({ inquiry_id, support_type })));
                await trx('crm').insert({ inquiry_id, status: newStatus });
                // Queue follow-up work in the same transaction so it exists only if the inquiry is saved.
                await inquiryWorkflow.enqueueSubmission(trx, inquiry_id, form.email.toLowerCase());
            });
        } catch (error) {
            console.error('Inquiry submission failed:', error.name, error.code);
            return renderInquiryForm(req, res, { status: 503, form, pillars,
                errors: ['We could not send your inquiry. Please try again.'] });
        }
        req.session.inquiryReceipt = inquiryPage(req);
        return res.redirect(303, `${inquiryPage(req)}#inquiry`);
    });

    // Keep the presentation catalog opt-in and available independently of live publishing.
    app.get('/presentation', async (_req, res) => {
        const profiles = await presentationProfiles(database);
        res.set('X-Robots-Tag', 'noindex').render('public/presentation-catalog', {
            profiles, presentationPillars, profileImage: await profileImageFor(profiles), presentationPhotos, profileDate,
        });
    });

    // Open a project or business profile using the same publication shown on the map.
    app.get('/presentation/:slug', async (req, res) => {
        const profiles = await presentationProfiles(database);
        const profile = profiles.find(item => item.slug === req.params.slug);
        if (!profile) return res.sendStatus(404);
        res.set('X-Robots-Tag', 'noindex').render('public/presentation-profile', {
            profile, presentationPillars, profileImage: await profileImageFor([profile]), presentationPhotos, profileDate,
        });
    });

    // Keep approved reporting locations distinct from the profile catalog.
    app.get(['/impactmap', '/impact-map', '/project/:id', '/impact-map/business/:id'], async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const demo = wantsProfiles(req.query);
        let catalog = demo && req.params.id === undefined ? await presentationProfiles(database) : [];
        const points = demo ? (catalog.length ? catalog.map(presentationPoint) : [...demoLocations]) : [];
        if (demo) res.set('X-Robots-Tag', 'noindex');
        const pointsByEntry = new Map();
        let mapUnavailable = false;
        if (!demo && publishFieldResults && database) {
            try {
                const entries = await publicFieldEntries(database)
                    .leftJoin('projects as project', 'project.project_id', 'entry.project_id')
                    .leftJoin('business', 'business.business_id', 'entry.business_id')
                    .leftJoin('pillars as pillar', 'pillar.pillar_id', 'entry.pillar_id')
                    .whereBetween('entry.latitude', [-90, 90])
                    .whereBetween('entry.longitude', [-180, 180])
                    .orderByRaw('entry.date DESC NULLS LAST')
                    .orderBy('entry.field_entry_id', 'desc')
                    .select('entry.field_entry_id', 'entry.project_id', 'entry.business_id', 'entry.latitude', 'entry.longitude',
                        'project.project_name', 'project.community as project_community',
                        publishedBusinessDescription().as('business_description'), 'business.name as business_name', 'business.community as business_community',
                        'pillar.name as pillar_name');

                // The first qualifying entry for each project or business is its latest map location.
                const seen = new Set();
                for (const entry of entries) {
                    const isProject = entry.project_id != null;
                    const name = isProject ? entry.project_name : entry.business_name;
                    const community = isProject ? entry.project_community : entry.business_community;
                    if (isPlaceholder(name, community)) continue;
                    const key = isProject ? `project-${entry.project_id}` : `business-${entry.business_id}`;
                    if (seen.has(key)) continue;
                    seen.add(key);
                    const point = {
                        key,
                        name: (isProject ? entry.project_name : entry.business_name) || (isProject ? 'Project' : 'Local business'),
                        category: entry.pillar_name || (isProject ? 'Project' : 'Local business'),
                        pillar: entry.pillar_name,
                        summary: isProject ? null : entry.business_description,
                        detailUrl: isProject
                            ? `/project/${encodeURIComponent(entry.project_id)}`
                            : `/impact-map/business/${encodeURIComponent(entry.business_id)}`,
                        community: (isProject ? entry.project_community : entry.business_community) || 'Solomon Islands',
                        latitude: Number(Number(entry.latitude).toFixed(2)),
                        longitude: Number(Number(entry.longitude).toFixed(2)),
                    };
                    points.push(point);
                    if (entry.field_entry_id != null) pointsByEntry.set(entry.field_entry_id, point);
                }

                if (req.params.id !== undefined && pointsByEntry.size) {
                    try {
                        // Detail pages can include a photo from the field entry that supplied the map location.
                        const photos = await publicFieldPhotos(database).whereIn('photo.field_entry_id', [...pointsByEntry.keys()])
                            .orderBy('media.media_id')
                            .select('photo.field_entry_id', 'publication.public_id', 'media.caption');
                        for (const photo of photos) {
                            const point = pointsByEntry.get(photo.field_entry_id);
                            if (point.photoUrl) continue;
                            point.photoUrl = '/impact-map/photos/' + photo.public_id;
                            point.photoCaption = photo.caption;
                        }
                    } catch (error) {
                        // Keep locations available while the consent schema is being installed.
                        if (error.code !== '42P01') console.error('Map photos unavailable:', error.name, error.code);
                    }
                }
            } catch (error) {
                console.error('Impact map unavailable:', error.name, error.code);
                mapUnavailable = true;
            }
        }

        if (req.params.id !== undefined) {
            const kind = /^\/project\//i.test(req.path) ? 'project' : 'business';
            // A URL with an ID requests a detail page. Look up the matching project or business.
            const point = points.find(item => item.key === `${kind}-${req.params.id}`);
            addCuratedDetailPhoto(point, point?.key);
            const libraryPhoto = point?.photoUrl?.match(/^\/images\/([a-z0-9-]+)\.webp$/)?.[1];
            if (libraryPhoto && !(await photoAvailability())(libraryPhoto)) delete point.photoUrl;
            return res.status(mapUnavailable ? 503 : point ? 200 : 404)
                .render('public/impact-detail', { point, mapUnavailable, demo });
        }

        // Include the profile catalog alongside eligible report-backed locations.
        if (!demo && !mapUnavailable) {
            catalog = await presentationProfiles(database);
            const liveNames = new Set(points.map(point => point.name.trim().toLowerCase()));
            points.push(...catalog.filter(profile => !liveNames.has(profile.name.toLowerCase())).map(presentationPoint));
        }

        const pillars = [...new Set(points.map(point => point.pillar).filter(Boolean))].sort();
        const requestedPillar = req.query.pillar;
        // Apply the requested pillar only if it is in the available filter list.
        const selectedPillar = pillars.includes(requestedPillar) ? requestedPillar : '';
        const filteredPoints = selectedPillar
            ? points.filter(point => point.pillar === selectedPillar)
            : points;

        const pageSize = 3;
        const lastPage = Math.max(1, Math.ceil(filteredPoints.length / pageSize));
        const requestedPage = typeof req.query.page === 'string' ? Number(req.query.page) : 1;
        // Clamp the page number to the available range before slicing out the cards.
        const page = Number.isSafeInteger(requestedPage)
            ? Math.min(lastPage, Math.max(1, requestedPage))
            : 1;
        const pageNumbers = lastPage <= 5
            ? Array.from({ length: lastPage }, (_, index) => index + 1)
            : [...new Set([1, page - 1, page, page + 1, lastPage])]
                .filter(number => number >= 1 && number <= lastPage)
                .sort((a, b) => a - b);

        res.status(mapUnavailable ? 503 : 200).render('public/impact-map', {
            points: filteredPoints,
            cards: filteredPoints.slice((page - 1) * pageSize, page * pageSize),
            page, lastPage, pageNumbers, mapUnavailable, pillars, selectedPillar, demo, presentation: Boolean(catalog.length), profileView: req.query.view === 'profiles',
        });
    });

    // Introduce the three pillars without loading report totals for the overview.
    app.get('/ourwork', async (_req, res) => {
        res.render('public/ourwork', { canShowPhoto: await photoAvailability() });
    });

    // Select a recognized pillar or fall back to Education.
    app.get('/pillar/:id', async (req, res) => {
        const pillarId = Object.hasOwn(pillarImpactScopes, req.params.id) ? req.params.id : 'education';
        const demo = wantsProfiles(req.query);
        // Show project cards and keep business profiles in the dedicated directory.
        const profiles = (await presentationProfiles(database)).filter(profile => profile.kind === 'project' && profile.pillar === pillarId);
        const report = demo ? null : impactReport(await loadImpactMetrics(), pillarImpactScopes[pillarId]);
        if (demo) res.set('X-Robots-Tag', 'noindex');
        const canShowPhoto = await photoAvailability();
        const profileImage = profile => canShowPhoto(profile.photo) ? catalogPhotoUrl(profile) : null;
        res.render('public/pillar', { pillarId, report, profiles, demo, profileImage, presentationPhotos, profileDate, canShowPhoto,
            story: await publishedStory(database, pillarId), pillar: await publishedIntroduction(database, pillarId) });
    });

    // List only university projects marked for public display.
    app.get('/university-projects', async (_req, res) => {
        let projects = null;
        if (database) {
            try {
                projects = await database('university_projects as project')
                    .leftJoin('pillars as pillar', 'pillar.pillar_id', 'project.pillar_id')
                    .where('project.public_listing', true)
                    .orderBy('project.university_project_id')
                    .select('project.university_project_id', 'project.project_title', 'project.description', 'pillar.name as pillar_name',
                        database.raw(`exists (
                            select 1 from university_project_applications as application
                            where application.university_project_id = project.university_project_id
                              and application.application_status = 'approved'
                              and application.archived_at is null
                        ) as awarded`));
            } catch (error) {
                console.error('University project board unavailable:', error.name, error.code);
            }
        }
        res.status(projects === null ? 503 : 200).render('public/university-projects', { projects });
    });

    // Use approved businesses when available, with the profile catalog as an independent fallback.
    app.get('/businesses', async (req, res) => {
        const profileView = wantsProfiles(req.query);
        let businesses = [];
        if (!profileView && publishFieldResults) {
            businesses = null;
            if (database) {
                try {
                    businesses = await publicBusinesses().orderBy('business.name').orderBy('business.business_id');
                } catch (error) {
                    console.error('Public business directory unavailable:', error.name, error.code);
                }
            }
        }
        // Keep eligible businesses and add catalog profiles that do not already have a live listing.
        const visibleBusinesses = businesses?.filter(business => !isPlaceholder(business.name, business.community)) ?? null;
        const names = new Set((visibleBusinesses || []).map(business => business.name?.trim().toLowerCase()));
        const profiles = (await presentationProfiles(database)).filter(profile =>
            profile.kind === 'business' && !names.has(profile.name.toLowerCase()));
        if (profileView) res.set('X-Robots-Tag', 'noindex');
        res.status(visibleBusinesses === null ? 503 : 200).render('public/businesses', {
            businesses: visibleBusinesses, profiles, profileImage: await profileImageFor(profiles), presentationPhotos, profileDate,
        });
    });
}

module.exports = { registerPublicRoutes };
