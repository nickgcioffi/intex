# SRCA website and staff tools

SRCA staff use the site to publish updates, review field reports and manage inquiries.

- **Staff** — Start with the [admin guide](docs/SRCA-admin.md).
- **Task instructions and troubleshooting** — Follow the [staff runbook](docs/SRCA-runbook.md).
- **Handoff owner** — Complete the [independent staff sign-off](docs/SRCA-runbook.md#independent-staff-sign-off) before accepting the system.

## Technical README

Use Node.js 26 (the CI version) and npm. From a fresh checkout, run the following commands. Skip the copy if you already have local settings.

```sh
npm ci
cp .env.example .env
npm run check
npm test
npm start
```

Open [the local site](http://localhost:3000/) and check [release JSON](http://localhost:3000/health). Adjust the port if configured. A health response alone does not verify the staff workflows.

For staff testing, obtain a provisioned development PostgreSQL database with the SRCA schema, an active admin account and sample records from the maintainer. Configure the local connection as described under [application routes and authentication](#application-routes-and-authentication) and restart. Keep local settings out of Git. Use a separate test environment for practice.

| Change | Start here |
| --- | --- |
| Server startup and database connections | [Application entry](src/index.js), [server](src/server.js), [database](src/database.js) |
| Publishing, review and CRM behavior | [Content](src/routes/content.js), [field](src/routes/field.js), [inquiries](src/routes/inquiries.js) |
| Staff screens and browser behavior | [EJS templates](views/admin), [browser scripts](public), [styles](css) |
| Schema changes and verification | [SQL files](sql), [tests](test), [operations runbook](docs/OPERATIONS.md) |

Before release, run the syntax checks and tests above. Review any schema prerequisites for the changed feature, then exercise the affected staff task in the test environment. Record the release tested and any failures separately from staff acceptance.

## AWS Infrastructure

Our INTEX application is hosted on Amazon Web Services (AWS). The following services support application hosting, database management, security, and monitoring.

| AWS Service | Purpose | Priority |
|---|---|---|
| **AWS Elastic Beanstalk** | Deploys and manages the Node.js/Express application. | Required |
| **Amazon EC2** | Provides the compute resources used by Elastic Beanstalk. | Required |
| **Amazon RDS (PostgreSQL)** | Hosts the application's relational PostgreSQL database. | Required |
| **AWS Identity and Access Management (IAM)** | Manages team member accounts, roles, and permissions. | Required |
| **Amazon VPC** | Provides networking and security groups for the application and database. | Required |
| **Amazon CloudWatch** | Monitors application performance, logs, and infrastructure health. | Recommended |
| **AWS Budgets** | Tracks spending and sends alerts to help manage AWS credits. | Recommended |
| **AWS Certificate Manager (ACM)** | Manages SSL/TLS certificates for HTTPS with supported AWS integrations. | Optional |
| **Amazon Route 53** | Manages DNS records for a custom domain. | Optional |
| **AWS Secrets Manager** | Securely stores database passwords, API keys, and other secrets. | Optional |
| **Amazon S3** | Stores uploaded files, images, and other application assets. | Optional |

### Deployment Architecture

```text
Users
  |
  v
AWS Elastic Beanstalk
  |
  +-- Amazon EC2
  |     |
  |     +-- Node.js / Express Application
  |     |
  |     +-- Amazon RDS (PostgreSQL)
  |
  +-- Amazon CloudWatch

Supporting Services:
- IAM: Team access and permissions
- VPC: Networking and security groups
- AWS Budgets: Cost monitoring
- GitHub: Source control and collaboration
```

### Deployment Workflow

1. Develop and test the application locally.
2. Push code changes to GitHub.
3. Package the application for Elastic Beanstalk.
4. Deploy the new application version to AWS.
5. Verify connectivity to PostgreSQL.
6. Monitor application health and logs through AWS.

### Cost Management

The project uses AWS promotional credits to offset eligible infrastructure expenses. Resources should be sized appropriately, monitored through AWS Budgets, and terminated when no longer needed.

## CI/CD implementation

The app can deploy with public routes and a health endpoint while PostgreSQL is
being set up. Deployment verification checks the HTTP response and release version.

- Node.js 26 / Express: `npm ci`, `npm test`, `npm start` (port 5000).
- `GET /health` returns `{"status":"ok","version":"local"}` locally and the release
  identifier when deployed. `GET /` renders the public home template.
- Pull requests run application tests, dependency audits, CDK checks, infrastructure
  assertions, synthesis and deployment packaging without AWS credentials.
- Pushes to `main` repeat checks, obtain a short-lived AWS role through GitHub OIDC,
  upload a versioned bundle, deploy to `intex-dev` in `ap-southeast-2` (Sydney), and verify both
  Beanstalk health and the exact release served by `/health`.
- Deployment is intentionally inactive until the owner approves infrastructure,
  provisions the stack and sets `DEPLOY_ENABLED=true` in GitHub repository variables.
- The Sydney environment uses a dedicated Application Load Balancer with
  HTTPS for `solomonrc.org`, HTTP-to-HTTPS redirection and 1–2 `t3.micro` instances.
  See [the ALB conversion review](docs/ALB-CONVERSION.md) for the approval-gated rollout.
  Application deployments retain `AllAtOnce` and can cause brief downtime.

See [the operations runbook](docs/OPERATIONS.md) for AWS setup, GitHub configuration,
team onboarding, testing, rollback, PostgreSQL preparation, costs and teardown.
See [validation evidence](docs/VALIDATION.md) for what has actually been verified.

## Before INTEX starts: November 30, 2026

The deployment foundation is already implemented and has passed a real GitHub OIDC
deployment. It can remain dormant before the project starts: PR checks continue,
while the application environment and its running-server costs are removed through
an explicit `EnvironmentEnabled=false` infrastructure change. IAM/OIDC, networking,
artifacts, application versions, the confirmed SNS subscription and budget remain.

See [dormancy and November 30 activation](docs/DORMANCY.md). Deactivation requires
approval before resource removal; activation requires approval before paid resources
are recreated. No automatic November 30 provisioning is scheduled.

## Deployment region: Sydney

The group selected `ap-southeast-2` on November 30. Infrastructure synthesis and
deployment default to Sydney, with GitHub's `AWS_REGION` repository variable selecting
the deployment region. IAM permissions and the regional budget follow the stack's
region. A separate regional stack is provisioned; Ohio resources are not moved or
deleted automatically. Historical Ohio validation evidence remains documented.

## Application routes and authentication

`npm start` runs `src/index.js`. See [refactor.md](docs/refactor.md) for the locations
of server setup, routes, and authentication. Copy `.env.example` to `.env` for
local configuration, then run `npm start`.
The home route now renders `views/public/index.ejs`; `/health` retains its release JSON.

Public GET routes: `/`, `/about`, `/ourwork`, `/pillar/:id`, `/impact-map`,
`/accountability`, `/getinvolved`, `/contact`, `/businesses`, `/business`, `/business/:id`,
`/university-projects`, and `/university-application`. CSS is served at `/css`;
files in an optional `public/` folder are served from the site root.
The inquiry forms on `/contact` and `/getinvolved` save submissions to PostgreSQL.
Staff can open the inquiry inbox at `/admin/inquiries` from the dashboard to read
submissions, assign an owner, and update follow-up status and notes.
See [inquiry triage and email](docs/inquiry-triage.md) for the migration,
environment configuration, evaluation, and staff approval workflow.
Apply the [university board migration](sql/intex_university_board.sql) to a
database with `public.university_projects` and `public.pillars` to enable the
public project board. The board displays projects marked `public_listing`.

Authentication follows the Simple project's session + bcrypt pattern:

- GET/POST `/login` signs in an existing active user. The staff dashboard is
  available at `/dashboard`.
- Staff tools enforce role and permission checks by route. Field pages allow
  `admin`, `staff`, `field staff`, `field_staff`, and `field_rep`. The shared
  role lists live in `src/const.js`.
- POST `/logout` destroys the session. Protected templates receive `user` and
  `csrfToken`; include `views/partials/logout.ejs` for the logout form.
- Login and logout require a hidden `_csrf` form field. Use the same CSRF middleware
  for future state-changing routes. Login is limited to 10 attempts per IP per
  15 minutes per process.
- No public signup route is provided for staff accounts. Provision users in
  `public.users` with a bcrypt `password_hash` and an assigned role. Generate a hash
  locally with `await bcrypt.hash(password, 12)`; do not store plaintext passwords.

To enable login, configure `DATABASE_URL` (and `DB_SSL_CA_FILE` for a remote DB),
then apply `sql/intex_auth_schema.sql` and `sql/intex_session_schema.sql` once to an
empty database. Provision roles and users separately. Sessions use PostgreSQL's
`public.session` table whenever a pool is configured; startup never creates tables.
Without a database, development can serve public pages and the login form, but
login returns 503. Local sessions otherwise use memory and reset on restart.

Production serves public pages and `/health` before authentication is configured.
To enable production login, configure `SESSION_SECRET`, PostgreSQL, and HTTPS for
secure session cookies. Set `TRUST_PROXY_HOPS` to the trusted proxy count when HTTPS
terminates upstream. CI starts the unpacked deployment bundle and checks that
`/health` reports its release version.
Session configuration follows the [Express session documentation](https://expressjs.com/en/resources/middleware/session/).
