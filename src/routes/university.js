const { createHash, createHmac, randomUUID } = require('node:crypto');
const { rateLimit } = require('express-rate-limit');
const { isEmail } = require('../../lib/inquiry-workflow');
const { validBigintId } = require('../../lib/inquiries');
const { canPublishContent, csrfToken, requireCsrf } = require('../middleware/auth');

const applicationFields = {
    student_applicant: 120, university_name: 160, contact_email: 254, proposal: 2000,
};
const positiveInteger = value => typeof value === 'string' && /^[1-9][0-9]{0,8}$/.test(value);
const amountInCents = value => typeof value === 'string' && /^\d{1,9}(\.\d{1,2})?$/.test(value)
    ? Math.round(Number(value) * 100) : null;
const hash = value => createHash('sha256').update(value).digest('hex');

const submissionIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const statusPrefix = '/university-progress/';

function registerUniversityRoutes(app, database, requireLogin, sessionSecret, inquiryWorkflow) {
    const apply = '/university-application';
    const review = '/admin/university-review';
    const applications = (db, id) => db('university_project_applications')
        .where('university_project_id', id).whereNull('archived_at');
    const projects = (db, id) => db('university_projects').where('university_project_id', id);
    const rubric = (db, id) => db('university_project_rubric').where('university_project_id', id).orderBy('criterion_number');
    const milestones = (db, id) => db('university_project_milestones').where('university_project_id', id).orderBy('milestone_number');
    const reports = (db, id) => db('university_project_progress_reports').where('university_project_id', id);
    const limit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 15 });

    function privatePage(_req, res, next) {
        res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex' });
        if (!database) return res.sendStatus(503);
        next();
    }

    function requireReviewer(_req, res, next) {
        if (!canPublishContent(res.locals.user)) return res.sendStatus(403);
        next();
    }

    const publicProject = id => projects(database, id).where('public_listing', true).first('project_title');

    // Derive a consistent credential for this form and session without storing it in plaintext.
    const statusToken = (sessionId, projectId, submissionId) => createHmac('sha256', sessionSecret)
        .update(JSON.stringify(['university application', sessionId, projectId, submissionId])).digest('hex');

    // Show the application form for a listed project and identify whether it has already been awarded.
    app.get(apply, privatePage, async (req, res) => {
        const id = req.query.project;
        if (!validBigintId(id)) return res.redirect('/university-projects');
        const project = await publicProject(id);
        if (!project) return res.sendStatus(404);
        const awarded = await applications(database, id).where('application_status', 'approved').first('application_number');
        res.render('public/university-application', { id, project, awarded, submissionId: randomUUID(), values: {}, error: null, csrfToken: csrfToken(req) });
    });

    // Save one application and queue its receipt in the same transaction, even when a submission is retried.
    app.post(apply, privatePage, requireCsrf, limit, async (req, res) => {
        const id = req.body.project;
        if (!validBigintId(id)) return res.sendStatus(400);
        const project = await publicProject(id);
        if (!project) return res.sendStatus(404);
        const values = Object.fromEntries(Object.keys(applicationFields).map(key =>
            [key, typeof req.body[key] === 'string' ? req.body[key].trim() : '']));
        const submissionId = req.body.submission_id;
        if (typeof submissionId !== 'string' || !submissionIdPattern.test(submissionId)) {
            return res.status(400).render('public/university-application', {
                id, project, awarded: false, submissionId: randomUUID(), values,
                error: 'Please review your application and submit it again.', csrfToken: csrfToken(req),
            });
        }
        const valid = Object.entries(applicationFields).every(([key, max]) => values[key].length && values[key].length <= max)
            && isEmail(values.contact_email);
        if (!valid) return res.status(400).render('public/university-application', {
            id, project, awarded: false, submissionId, values, error: 'Enter all fields and a valid email address.', csrfToken: csrfToken(req),
        });

        const token = statusToken(req.sessionID, id, submissionId);
        const trackingHash = hash(token);
        const saved = await database.transaction(async trx => {
            const listing = await projects(trx, id).where('public_listing', true).forUpdate().first('project_title');
            if (!listing) return false;
            const existing = await trx('university_project_applications').where('tracking_hash', trackingHash).first('archived_at');
            if (existing) return existing.archived_at ? false : listing.project_title;
            if (await applications(trx, id).where('application_status', 'approved').first('application_number')) return false;
            const { last } = await trx('university_project_applications').where('university_project_id', id)
                .max('application_number as last').first();
            await applications(trx, id).insert({
                ...values, university_project_id: id, application_number: Number(last || 0) + 1,
                application_status: 'submitted', application_date: trx.raw('CURRENT_DATE'), tracking_hash: trackingHash,
            });
            await inquiryWorkflow.enqueueUniversityReceipt(trx, {
                email: values.contact_email, title: listing.project_title, statusPath: statusPrefix + token, trackingHash,
            });
            return listing.project_title;
        });
        if (!saved) return res.status(409).send('This application is closed.');
        req.session.universityReceipt = { title: saved, projectId: id, submissionId };
        res.redirect(303, apply + '/received');
    });

    // Show the confirmation and private status link to the session that submitted the application.
    app.get(apply + '/received', privatePage, (req, res) => {
        const receipt = req.session.universityReceipt;
        if (!receipt) return res.redirect('/university-projects');
        const token = receipt.token || statusToken(req.sessionID, receipt.projectId, receipt.submissionId);
        res.render('public/university-progress', {
            receipt: { title: receipt.title, statusPath: statusPrefix + token }, application: null,
        });
    });

    const statusPath = statusPrefix + ':token';
    async function findTeam(req, res, next) {
        if (!/^[a-f0-9]{64}$/.test(req.params.token)) return res.sendStatus(404);
        const application = await database('university_project_applications')
            .join('university_projects', 'university_projects.university_project_id', 'university_project_applications.university_project_id')
            .where('tracking_hash', hash(req.params.token)).whereNull('archived_at')
            .first('university_project_applications.*', 'university_projects.project_title');
        if (!application) return res.sendStatus(404);
        res.locals.application = application;
        next();
    }

    // Show the team its application status and, after approval, its milestone reports.
    app.get(statusPath, privatePage, findTeam, async (req, res) => {
        const { university_project_id: id, application_status: status } = res.locals.application;
        const [steps, progress] = status === 'approved'
            ? await Promise.all([milestones(database, id), reports(database, id).select('report_number', 'report_text')])
            : [[], []];
        res.render('public/university-progress', { receipt: null, steps, progress, csrfToken: csrfToken(req) });
    });

    // Accept one progress report per eligible milestone for the approved team.
    app.post(statusPath, privatePage, requireCsrf, limit, findTeam, async (req, res) => {
        const { university_project_id: id, application_status: status } = res.locals.application;
        if (status !== 'approved') return res.sendStatus(403);
        const number = req.body.milestone;
        const body = typeof req.body.report === 'string' ? req.body.report.trim() : '';
        if (!positiveInteger(number) || !body || body.length > 3000) return res.status(400).send('Enter a progress report of up to 3000 characters.');
        const saved = await database.transaction(async trx => {
            const step = await milestones(trx, id).where('milestone_number', number).forUpdate().first();
            if (!step || step.released_at) return false;
            const report = await reports(trx, id).where('report_number', number).first();
            if (report) return false;
            await reports(trx, id).insert({ university_project_id: id, report_number: number, report_text: body });
            return true;
        });
        if (!saved) return res.status(409).send('That milestone is unavailable or already has a report.');
        res.redirect(303, req.path);
    });

    // List active applications that an administrator or editor can review.
    app.get(review, requireLogin, requireReviewer, async (req, res) => {
        const rows = await database('university_project_applications as application')
            .join('university_projects as project', 'project.university_project_id', 'application.university_project_id')
            .whereNull('application.archived_at')
            .select('application.university_project_id', 'application.application_number', 'application.student_applicant',
                'application.application_status', 'application.application_date', 'application.university_name', 'project.project_title')
            .orderBy('application.application_date', 'desc').orderBy('application.application_number', 'desc');
        res.render('admin/university-review', { rows, application: null, csrfToken: csrfToken(req) });
    });

    const detail = review + '/:id/:number';
    async function loadApplication(req, res, next) {
        const { id, number } = req.params;
        if (!validBigintId(id) || !positiveInteger(number)) return res.sendStatus(404);
        const application = await applications(database, id).where('application_number', number).first();
        if (!application) return res.sendStatus(404);
        res.locals.application = application;
        next();
    }

    // Load an application with its rubric, receipt status, and milestone records for review.
    app.get(detail, requireLogin, requireReviewer, loadApplication, async (req, res) => {
        const { id, number } = req.params;
        const [project, criteria, scores, steps, progress, emailStatus] = await Promise.all([
            projects(database, id).first('project_title'), rubric(database, id),
            database('university_application_scores').where({ university_project_id: id, application_number: number }),
            milestones(database, id), reports(database, id).select('report_number', 'report_text'),
            inquiryWorkflow.universityReceiptStatus(res.locals.application.tracking_hash).catch(error => {
                console.error('University confirmation email status:', error.name, error.code);
                return 'Receipt status unavailable';
            }),
        ]);
        res.render('admin/university-review', { project, criteria, scores, steps, progress, emailStatus, csrfToken: csrfToken(req) });
    });

    // Save rubric scores and the staff decision, including the approved budget when applicable.
    app.post(detail, requireLogin, requireReviewer, requireCsrf, loadApplication, async (req, res) => {
        const { id, number } = req.params;
        const decision = req.body.decision;
        const budget = amountInCents(req.body.budget);
        if (!['approved', 'declined'].includes(decision) || (decision === 'approved' && budget === null)) {
            return res.status(400).send('Choose a decision and enter a valid funding budget for approvals.');
        }

        const result = await database.transaction(async trx => {
            await projects(trx, id).forUpdate().first('university_project_id');
            const current = applications(trx, id).where('application_number', number);
            if ((await current.clone().first('application_status'))?.application_status !== 'submitted') return 409;
            if (decision === 'approved' && await applications(trx, id).where('application_status', 'approved').first()) return 409;
            const criteria = await rubric(trx, id);
            const scores = criteria.map(criterion => req.body['score_' + criterion.criterion_number]);
            if (!scores.length || scores.some(score => typeof score !== 'string' || !/^[1-5]$/.test(score))) return 400;
            await trx('university_application_scores').insert(criteria.map((criterion, i) => ({
                university_project_id: id, application_number: number,
                criterion_number: criterion.criterion_number, rubric_score: Number(scores[i]),
            }))).onConflict(['university_project_id', 'application_number', 'criterion_number']).merge(['rubric_score']);
            await current.update({ application_status: decision, reviewer: res.locals.user.username,
                reviewed_at: trx.fn.now(), funding_budget: decision === 'approved' ? (budget / 100).toFixed(2) : null });
            return 303;
        });
        if (result === 400) return res.status(400).send('Enter a score from 1 to 5 for every rubric criterion.');
        if (result === 409) return res.status(409).send('This application already has a decision or the project has an approved team.');
        res.redirect(303, req.path);
    });

    // Archive an eligible application and record which reviewer performed the action.
    app.post(detail + '/archive', requireLogin, requireReviewer, requireCsrf, loadApplication, async (req, res) => {
        const { id, number } = req.params;
        const archived = await database.transaction(async trx => {
            await projects(trx, id).forUpdate().first('university_project_id');
            return applications(trx, id).where('application_number', number)
                .whereIn('application_status', ['submitted', 'declined'])
                .update({ archived_at: trx.fn.now(), archived_by: res.locals.user.username });
        });
        if (!archived) return res.status(409).send('Only submitted or declined applications can be archived.');
        res.redirect(303, review);
    });

    // Record a payment made outside the site after the report and budget checks pass.
    app.post(detail + '/release', requireLogin, requireReviewer, requireCsrf, loadApplication, async (req, res) => {
        const { id, number } = req.params;
        const stepNumber = req.body.milestone;
        const amount = amountInCents(req.body.amount);
        if (!positiveInteger(stepNumber) || amount === null || amount <= 0) return res.status(400).send('Enter a positive release amount.');
        const saved = await database.transaction(async trx => {
            await projects(trx, id).forUpdate().first('university_project_id');
            const team = await applications(trx, id).where({ application_number: number, application_status: 'approved' }).first('funding_budget');
            const step = milestones(trx, id).where('milestone_number', stepNumber);
            const milestone = await step.clone().forUpdate().first();
            if (!team || !milestone || milestone.released_at) return false;
            const report = await reports(trx, id).where('report_number', stepNumber).first('report_number');
            if (!report) return false;
            const { released } = await milestones(trx, id).clearOrder().sum('funding_released as released').first();
            if (amount + (amountInCents(released) ?? 0) > (amountInCents(team.funding_budget) ?? 0)) return false;
            await step.update({ funding_released: (amount / 100).toFixed(2), released_at: trx.fn.now(), released_by: res.locals.user.username });
            return true;
        });
        if (!saved) return res.status(409).send('Release could not be recorded. Check the progress report, previous releases, and approved budget.');
        res.redirect(303, review + '/' + id + '/' + number);
    });
}

module.exports = { registerUniversityRoutes };
