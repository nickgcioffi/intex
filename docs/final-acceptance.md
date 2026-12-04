# INTEX final acceptance

December 3, 2026 · Mountain Standard Time

## Release decision

**Technically ready for pull-request review and approval.** The candidate is based on GitHub `main` at `01201b21bae722d8fe2027b547bb88705bf031e7` and is prepared on `codex/intex-final-release`. GitHub requires a pull request for `main`. The repository's `DEPLOY_ENABLED` value is `true`, so an approved merge to `main` starts the production deployment workflow. Client acceptance and changes to public data publication remain owner decisions. [Reviewed main](https://github.com/nickgcioffi/intex/tree/01201b21bae722d8fe2027b547bb88705bf031e7) · [Deployment workflow](https://github.com/nickgcioffi/intex/blob/01201b21bae722d8fe2027b547bb88705bf031e7/.github/workflows/deploy.yml)

## Integration and security disposition

| Area | Final candidate |
| --- | --- |
| Teammate contributions | The branch includes PRs #78–#83 through `main`. Their field navigation and design, inquiry country selection, dashboard controls and MFA autofocus are preserved. Git reported no textual integration conflicts. GitHub listed zero open pull requests at intake. |
| Field browser blocker | Chromium exposed a duplicated template expression in the landed field module. Removed the duplicate, advanced the static service-worker cache from `v8` to `v9`, and aligned the browser assertions with the redesigned controls, asset allowlist and account menu. The existing locked draft storage is separate from the static cache. |
| S1 · Public business copy | The map, map details, directory and business profile use published CMS copy. Eligible, consented fixtures remained private when run with `PUBLIC_FIELD_RESULTS=false`. The fictional demo remained available. |
| S2 · Account credentials | Staff setup uses expiring, single-use, hashed invitations. MFA gates access. Password recovery uses hashed, rotating reset links and retains enrolled MFA. Legacy signed reset links require a fresh request after rollout. |
| S3 · Administrative and CRM audit | Staff, CMS permissions and CRM changes write attributable audit events in the same database transaction. The administrator CSV export commits its count event before download and fails closed on an audit error. The production-shaped fixtures use `audit_event_id`. |
| S4 · University authority | The current administrator/editor authorization stays in place pending a product-owner decision. Editors can read applicant details, score, approve or decline applications, set awards, archive eligible applications and record payments made outside the site. The owner must approve the current role matrix or authorize a separate permission change. |
| S5 · Browser regression evidence | The updated Chromium suite exercised live Express routes and finished through consent rollback. The tests cover refreshed static assets as well as offline draft persistence, retry, account isolation and publication controls. |

## Completed manual evidence

The release owner reported the following successful checks. Automated verification for this candidate used disposable local databases, local Chromium and simulated providers.

| Check | Owner-confirmed outcome |
| --- | --- |
| Production database preparation | The account-password-link migration and append-only audit permissions are already applied to RDS. Production runtime database privileges were verified. The SQL stays in the repository as deployment history and fixture input. **Skip both SQL scripts during this release.** |
| Production email configuration | Production `APP_URL` was verified. Actual mailbox delivery passed for inquiry acknowledgment, assignment notification and a staff-approved reply. |
| Live account security | Account onboarding and password recovery were manually exercised successfully. |
| Backup and recovery | An actual RDS automated snapshot was restored, validated and cleaned up. The snapshot identifier, elapsed time and recovery-point measurements were outside the supplied evidence. |

## Final regression results

Node 26.10.0, PostgreSQL 18.6 and local Chromium were used. Schema and ACL fixtures ran only inside disposable PostgreSQL clusters. The regression run sent no real email and performed no production SQL or AWS changes.

| Check | Result |
| --- | --- |
| Clean installs and application | Both locked `npm ci` installs succeeded. Server and changed browser assets passed syntax checks. Application tests passed **31/31**. |
| Application, security, CMS and university integration | **10/10** Node test entries passed. These include the focused account-link suite, independent security suite with a restricted runtime role, public publication and CSV acceptance, CMS versioning and permissions, and the university workflow including opening a receipt link in signed-out Chromium. |
| Field Chromium suite | **23/23** reported groups passed. Browser checks included replacing the previous static cache, invitation/MFA/reset, simulated email, offline sync and recovery, account separation and photo consent withdrawal. |
| Infrastructure | Type checking, **9/9** CDK stack tests, local synthesis without lookups and CloudFormation lint passed. App and infrastructure dependency audits each reported zero vulnerabilities. |
| Deployment bundle | Shell syntax checks and ZIP verification passed. The unpacked application returned the expected candidate version at `/health` on loopback. |

## Release prerequisites and open owner decisions

- **Repository and release owners.** Approve the release branch and pull request before merging. Merging to `main` schedules production deployment. Confirm the GitHub validation and deployment runs, then compare production `/health` with the merged revision.
- **SRCA content and data owners.** Preserve `PUBLIC_FIELD_RESULTS` as disabled in production. Client approval of the specific records, their consent and intended public presentation is required before enabling the flag. The prior acceptance record also leaves the CRM export's data scope and retention for owner confirmation.
- **University program and finance owners.** Decide who should see identified applicant data, approve awards, archive records and attest to offline funding releases. A separately approved change would be needed to split these permissions.
- **Privacy owner.** Record formal approval of the privacy policy and its effective date. Public policy copy is outside this release delta.
- **Client staff acceptance.** An authorized SRCA staff participant still needs to complete the real handoff workflows unaided and record acceptance. Successful owner checks and automated workflows provide separate evidence.
