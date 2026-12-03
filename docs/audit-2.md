# INTEX audit 2

**Review date:** December 2, 2026  
**Repository revision:** `92b9416` — `wired inquiry form, and added AI integration`  
**Scope:** Current repository source and documentation, the Fall 2026 INTEX project brief, and the supplied MoSCoW board image.

## Executive summary

The application foundation is now substantial. The public site and PWA routes exist; the field workflow stores encrypted offline drafts, syncs idempotently, and sends entries to staff review; and inquiry intake now persists to PostgreSQL with a staff CRM, AI-assisted review, and queued email. MFA, role checks, staff account management, and a versioned business-description editor are also present.

The board’s Must Have column is **partly met, but not ready to call complete**. The main blockers are that many public pages still contain illustrative or unapproved client content; impact figures on the home page are static; the CMS covers business descriptions only; consent is not recorded at the per-person/date/guardian level with withdrawal; field conflict resolution and photo upload do not meet the full acceptance brief; and the repository does not establish a daily database backup and tested restore. The university application and business directory are explicitly samples.

This is a source and documentation review. I did not run the test suite or re-verify the deployed environment, database contents, DNS, email domain, or account settings. Items that need that evidence are labeled accordingly.

## MoSCoW status

### Must Have

| Board item | Status | Evidence and remaining work |
| --- | --- | --- |
| Branding & UX | **Partial** | The repo has color/typography styling and two PNG logo assets in `public/brand/`. It does not include the full deliverable set in the brief: editable source, black/white variants, SVG/PDF exports, photo guidance, or an ownership handoff. WCAG 2.2 AA and low-cost Android checks have no current evidence in this review. |
| Public website | **Partial** | The requested public route families are implemented in `index.js`. Several pages remain concept content: pillar text and photos are samples, contact names are placeholders, business profiles are illustrative, and accountability figures/documents are explicitly unapproved. Replace these before presenting the site as SRCA’s factual public presence. |
| Auth and security | **Partial / strong foundation** | TOTP MFA, recovery codes, role-gated routes, CSRF checks, password reset, and account administration are implemented. The project brief names `admin`, `editor`, and `viewer`; the app also uses `staff` and field roles. The audit log currently records business-description publishing; coverage for other changes and exports is not established. The privacy policy still says `[Date of approval]`. |
| Inquiry management | **Partial / substantial progress** | `/contact` and `/getinvolved` POST submissions are validated and saved with consent, selected pillars/support, source page, and an initial CRM record. Staff can assign owners, set the five statuses, add notes, and see overdue inquiries. AI suggestions are individually reviewable and replies require separate staff approval. Gaps: no repeat-submitter deduplication, additional contacts, CRM filters, or admin-only CSV export were found. Email and AI depend on migrations and live credentials/configuration; inbound email handling is absent. |
| Offline field reporting | **Partial / strong foundation** | The PWA supports visits/business reports, encrypted local drafts, photo compression, reconnect/manual sync, idempotent receipts, private media, and staff approval/rejection. The field form uses one “consent was recorded” checkbox; it does not capture each person, consent date, or guardian consent. GPS fields are optional/manual. Sync occurs when the app is unlocked, connected, and visible; photos upload with the entry rather than as resumable background uploads. A conflict can be compared and resolved by accepting the server version; the local version cannot be selected or merged. No 10-entry airplane-mode device acceptance evidence was established here. |
| Content management | **Partial** | Staff can save drafts, publish, version, and audit business descriptions. The editor does not cover general public pages, results, stories, or consent withdrawal, and there is no UI in this workflow for removing a previously published field photo/story after consent is withdrawn. |
| Infrastructure / handoff | **Partial** | CDK, deployment workflow, security configuration, and operations/runbook documentation are present. The operations guide explicitly says no RDS is provisioned and database connectivity has not been tested. Consequently, daily backups and a tested database restore are not demonstrated. The final IS 404 handoff PDF, DB role/grant evidence, and user-without-developer handoff walkthrough are not in the reviewed source inventory. Several docs still describe November 30 activation as upcoming and need a current-state update. |
| Impact reporting | **Partial** | The Impact Map query uses approved field entries with recorded consent and valid coordinates; photos additionally require approved consent and published status. However, the homepage’s four impact figures are hard-coded illustrative samples (`views/public/index.ejs`), pillar results/as-of dates are absent, and no broader calculated impact dashboard was found. |

### Should Have

| Board item | Status | Evidence and remaining work |
| --- | --- | --- |
| Direct donor contribution (NTH 2) | **Open** | Donors can submit an inquiry. No donation link, checkout, or payment path was found. |
| Team options for conflict management (NTH 4) | **Partial** | The local/server versions are displayed, and staff can acknowledge the saved server version to clear the sync conflict while retaining the local copy for comparison. There is no flow to promote the local version or merge the two. |
| Impact map | **Implemented, subject to real data** | Map points come from approved, consented entries with valid coordinates, and public photos have a separate publication/consent gate. The map will remain sparse until approved records exist. |
| Business collaborators page and profiles | **Partial** | A businesses directory and partnership inquiry path exist, but the directory content is explicitly illustrative. Current approved collaborator/business records and named contacts are not evidenced. |
| Email notifications | **Partial** | The workflow queues acknowledgments, assignment notices, and overdue reminders through Resend. Delivery requires production configuration and a verified sending domain; actual deliverability/SPF/DKIM/DMARC was not verified. |
| Direct SQL with role sign-in | **Implemented in the application** | Express sessions and role-gated app routes use Knex/PostgreSQL. This provides authenticated application access, not general staff CRUD over every database table. |
| Drafts, editor/admin publishing, version history | **Partial** | Implemented for business descriptions only; other public content types remain outside the editor. |

### Could Have

| Board item | Status | Evidence and remaining work |
| --- | --- | --- |
| IT-specific site-management features (NTH 1) | **Partial** | Business-description editing exists; a staff member cannot yet manage all public page, story, and results content without a developer. |
| Previous-business database and rough GPS coordinates (NTH 3) | **Partial** | The app uses existing project/business references and supports coordinates. Field GPS is optional/manual, and the audit did not verify the real reference dataset or its coordinate quality. |
| Get involved, including university project board | **Partial** | The Get Involved route and university board are present. The board and application label themselves as samples; application submissions do not reach staff review, rubric scoring, decisions, milestones, or funding release. The board’s Won’t Have note says to combine the university board with Get Involved; current standalone page is still a prototype. |
| AI-drafted inquiry replies for staff review/edit/send | **Implemented with operational limits** | The staff workflow supports AI drafts, edit/review, and separate consent-checked approval before queueing a reply. It depends on configured OpenAI/Resend services. The 30-message fictional evaluation reports only 7/30 (23.3%) all-five-label matches on the revised run and 8/30 (26.7%) opportunity-value agreement; the docs identify unresolved label ambiguity. Treat value as advisory and manually verify; improve and re-evaluate before relying on it. |
| Donor updates from approved field data | **Open** | No source-linked donor summary/newsletter drafting workflow was found. |
| People’s experience/comments about involvement | **Open** | No participant feedback or comment workflow was found. |
| Five-business-day follow-up flags | **Implemented in code** | CRM detail/list can show overdue inquiries and the worker queues reminders. Documentation notes that public holidays count as weekdays; real email operation still depends on delivery configuration. |
| Automatic email drafts; sending and receiving | **Partial** | Outbound acknowledgment, notification, and reviewed reply flows exist. Inbound reply capture/association is not present. |
| Different donation payment methods | **Open** | No donation/payment integration was found. |

### Won’t Have

| Board item | Status | Finding |
| --- | --- | --- |
| Standalone university project board | **Deferred as a separate workflow** | The board says it may be combined with Get Involved. The current separate board/application is clearly labeled illustrative and does not accept applications. Keep it out of delivery claims unless the team chooses to finish the complete review and milestone workflow. |
| AI receiving photos | **Not implemented** | No photo-to-AI intake workflow was found. This matches the board’s Won’t Have scope. |

## Findings to resolve first

1. **Replace or remove unapproved sample claims.** Homepage metrics, pillar stories/photos, business profiles, accountability allocations, named contacts, and university challenges should not be mistaken for verified SRCA facts. Confirm the client-approved copy, imagery, reports, legal status, and partner roster.
2. **Close Must Have consent and publishing gaps.** Define a consent record that captures who consented, when, guardian authorization where needed, and withdrawal behavior that removes published media/story content. Expand editorial controls beyond business descriptions or explicitly document the agreed narrower scope.
3. **Prove field acceptance on target devices.** The code’s sync protections are meaningful, but the brief’s 10-entry airplane-mode acceptance test, low-cost Android usability, GPS behavior, conflict choices, and interrupted photo-upload expectations remain evidence gaps or known limitations.
4. **Make reporting data-derived.** Replace static homepage values with calculated approved-entry metrics and as-of dates; define data rules for each metric and expose corresponding pillar results. Keep the map’s approval and media consent gates.
5. **Complete operational handoff.** Decide and document the actual production database and its daily backup/restore procedure; run and record a restore before launch. Update the November 30 activation/dormancy documentation to describe the current environment and provide final handoff artifacts and an SRCA staff walkthrough.
6. **Constrain and improve AI use.** Privacy controls and human review are described in `docs/inquiry-triage.md`, but value classification accuracy is weak in the recorded fictional evaluation. Keep it advisory, review the labels/rubric, then report a fresh evaluation and observed staff overrides. Do not treat the historical test numbers as production accuracy.

## Notes on the previous audit

`docs/audit-1.md` predates the current inquiry implementation and should not be used as a current status report. In particular, its statements that inquiry forms do not persist, the staff inbox is missing, and the dashboard has no meaningful metric no longer match this checkout. The current code has submission persistence, staff triage/review, queued outbound email, and dashboard counts for pending field entries, inquiries, and password resets. The AI evaluation report also documents the current classification results. This audit supersedes those older findings for repository status; earlier live-environment observations were not independently repeated.
